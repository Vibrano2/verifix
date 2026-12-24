/** Ported from Artiva backend services/translation.js @ f0a7130 (logic preserved). */
import { fb, DocData } from '../db';
import { ApiError } from '../errors';
import { Logger } from '../logger';
import { toIso } from '../helpers';
import { SUPPORTED_LANGUAGES, normalizeLanguage, getLanguage } from './language';

/**
 * Chat text translation (en/ha/yo/ig/pcm) via a pluggable provider.
 *
 * Honest scope: there is NO built-in/dictionary machine translation. When
 * no provider is configured every translate call fails 503
 * TRANSLATION_UNAVAILABLE and the UI disables the feature with an
 * explanation. Voice notes are never transcribed or translated.
 *
 * Configuration (server-side only; the key is never sent to clients and
 * never logged — provider errors log provider name + HTTP status only):
 *   TRANSLATION_PROVIDER=google|azure|deepl|libretranslate
 *   TRANSLATION_API_KEY=...            (google/azure/deepl; libre optional)
 *   TRANSLATION_API_URL=...            (libretranslate required; deepl
 *                                       optional free/pro endpoint override)
 *   TRANSLATION_REGION=...             (azure only)
 *   TRANSLATION_SUPPORTED_LANGUAGES=    comma list overriding the provider
 *                                       default below, after the owner
 *                                       verifies the provider's current
 *                                       language list (docs/CHAT_VOICE_TRANSLATION.md)
 *   TRANSLATION_RATE_LIMIT_PER_HOUR=60 per user, uncached provider calls
 *
 * Default supported sets are deliberately conservative: of Artiva's five
 * languages, mainstream MT providers generally cover en/ha/yo/ig but NOT
 * Nigerian Pidgin (pcm). A target the provider does not declare fails 503
 * TRANSLATION_LANGUAGE_UNSUPPORTED instead of returning fake output.
 *
 * Storage:
 * - jobs/{jobId}/messages/{id}.translations[target] =
 *   {text, provider, sourceLanguage, detectedSourceLanguage, translatedAt}
 *   The original content/text is never modified.
 * - chatPreferences/{jobId}_{uid} = {jobId, uid, autoTranslate,
 *   targetLanguage, updatedAt} — per user per chat.
 */

export const PROVIDER_DEFAULT_LANGUAGES: Record<string, string[]> = {
  google: ['en', 'ha', 'yo', 'ig'],
  azure: ['en', 'ha', 'yo', 'ig'],
  deepl: ['en'],
  libretranslate: ['en'],
};
export const AUTO_TRANSLATE_MAX_PER_LIST = 20;

// Test seam: an injected adapter {name, supportedLanguages, translate}.
// Production code never sets this.
export interface TranslationAdapter {
  name?: string;
  supportedLanguages?: string[];
  translate: (input: {
    text: string;
    sourceLanguage: string | null;
    targetLanguage: string;
  }) => Promise<{ text: string; detectedSourceLanguage?: string | null }>;
}

let injectedProvider: TranslationAdapter | null = null;
export function _setProviderForTests(adapter: TranslationAdapter | null): void {
  injectedProvider = adapter || null;
}

// Per-user fixed-window counter of uncached provider calls. In-process:
// with multiple backend instances the effective limit is per instance
// (documented); the cache still bounds repeat cost.
const rateWindows = new Map<string, { windowStart: number; count: number }>(); // uid -> window
export function _resetForTests(): void { injectedProvider = null; rateWindows.clear(); }

function rateLimitPerHour(): number {
  const n = Number(process.env.TRANSLATION_RATE_LIMIT_PER_HOUR);
  return Number.isInteger(n) && n > 0 ? n : 60;
}

function assertWithinRateLimit(uid: string, nowMs: number = Date.now()): void {
  const limit = rateLimitPerHour();
  const windowMs = 60 * 60 * 1000;
  let entry = rateWindows.get(uid);
  if (!entry || nowMs - entry.windowStart >= windowMs) {
    entry = { windowStart: nowMs, count: 0 };
    rateWindows.set(uid, entry);
  }
  if (entry.count >= limit) {
    throw new ApiError(
      429,
      'Translation limit reached for this hour. The original message is still shown.',
      'TRANSLATION_RATE_LIMITED',
    );
  }
  entry.count += 1;
}

function configuredSupportedLanguages(providerName: string): string[] {
  const override = String(process.env.TRANSLATION_SUPPORTED_LANGUAGES || '')
    .split(',').map((s) => normalizeLanguage(s)).filter((s): s is string => Boolean(s));
  if (override.length) return [...new Set(override)];
  return PROVIDER_DEFAULT_LANGUAGES[providerName] || [];
}

/** Provider name from env, or null when unset/unknown/incompletely set. */
function resolveProviderName(): string | null {
  if (injectedProvider) return injectedProvider.name || 'injected';
  const name = String(process.env.TRANSLATION_PROVIDER || '').trim().toLowerCase();
  if (!PROVIDER_DEFAULT_LANGUAGES[name]) return null;
  const key = String(process.env.TRANSLATION_API_KEY || '').trim();
  const url = String(process.env.TRANSLATION_API_URL || '').trim();
  if (name === 'libretranslate') return url ? name : null;
  return key ? name : null;
}

export function translationStatus(): DocData {
  const provider = resolveProviderName();
  return {
    configured: Boolean(provider),
    provider: provider || null,
    supported_languages: provider
      ? (injectedProvider?.supportedLanguages || configuredSupportedLanguages(provider))
      : [],
    languages: SUPPORTED_LANGUAGES,
    note: provider
      ? 'Translations are machine translations from the configured provider; the original message is always available.'
      : 'Translation is unavailable: no translation provider is configured on the server.',
  };
}

async function providerFetch(providerName: string, url: string, options: DocData): Promise<any> {
  let res: any;
  try {
    res = await (globalThis as any).fetch(url, {
      ...options,
      signal: (globalThis as any).AbortSignal.timeout(15000),
    });
  } catch {
    Logger.warn(`[translation] provider ${providerName} request failed (network/timeout)`);
    throw new ApiError(502, 'Translation provider could not be reached. The original message is still shown.', 'TRANSLATION_PROVIDER_ERROR');
  }
  if (!res.ok) {
    // Status only — never the URL (may carry a key), body, or message text.
    Logger.warn(`[translation] provider ${providerName} responded HTTP ${res.status}`);
    throw new ApiError(502, 'Translation provider returned an error. The original message is still shown.', 'TRANSLATION_PROVIDER_ERROR');
  }
  return res.json().catch(() => {
    throw new ApiError(502, 'Translation provider returned an unreadable response.', 'TRANSLATION_PROVIDER_ERROR');
  });
}

const PROVIDER_CODE: Record<string, string> = { en: 'en', ha: 'ha', yo: 'yo', ig: 'ig', pcm: 'pcm' };

const ADAPTERS: Record<string, TranslationAdapter['translate']> = {
  async google({ text, sourceLanguage, targetLanguage }) {
    const key = String(process.env.TRANSLATION_API_KEY || '').trim();
    const body: DocData = { q: text, target: PROVIDER_CODE[targetLanguage], format: 'text' };
    if (sourceLanguage) body.source = PROVIDER_CODE[sourceLanguage];
    const json = await providerFetch('google',
      `https://translation.googleapis.com/language/translate/v2?key=${encodeURIComponent(key)}`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const first = json?.data?.translations?.[0];
    if (!first?.translatedText) {
      throw new ApiError(502, 'Translation provider returned no translation.', 'TRANSLATION_PROVIDER_ERROR');
    }
    return {
      text: first.translatedText,
      detectedSourceLanguage: normalizeLanguage(first.detectedSourceLanguage),
    };
  },

  async azure({ text, sourceLanguage, targetLanguage }) {
    const key = String(process.env.TRANSLATION_API_KEY || '').trim();
    const region = String(process.env.TRANSLATION_REGION || '').trim();
    const params = new URLSearchParams({
      'api-version': '3.0', to: PROVIDER_CODE[targetLanguage],
    });
    if (sourceLanguage) params.set('from', PROVIDER_CODE[sourceLanguage]);
    const json = await providerFetch('azure',
      `https://api.cognitive.microsofttranslator.com/translate?${params}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Ocp-Apim-Subscription-Key': key,
          ...(region ? { 'Ocp-Apim-Subscription-Region': region } : {}),
        },
        body: JSON.stringify([{ Text: text }]),
      });
    const first = Array.isArray(json) ? json[0] : null;
    const translated = first?.translations?.[0]?.text;
    if (!translated) {
      throw new ApiError(502, 'Translation provider returned no translation.', 'TRANSLATION_PROVIDER_ERROR');
    }
    return {
      text: translated,
      detectedSourceLanguage: normalizeLanguage(first.detectedLanguage?.language),
    };
  },

  async deepl({ text, sourceLanguage, targetLanguage }) {
    const key = String(process.env.TRANSLATION_API_KEY || '').trim();
    const base = String(process.env.TRANSLATION_API_URL || 'https://api-free.deepl.com')
      .trim().replace(/\/$/, '');
    const target = targetLanguage === 'en' ? 'EN-US' : targetLanguage.toUpperCase();
    const body: DocData = { text: [text], target_lang: target };
    if (sourceLanguage) body.source_lang = sourceLanguage.toUpperCase();
    const json = await providerFetch('deepl', `${base}/v2/translate`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `DeepL-Auth-Key ${key}`,
      },
      body: JSON.stringify(body),
    });
    const first = json?.translations?.[0];
    if (!first?.text) {
      throw new ApiError(502, 'Translation provider returned no translation.', 'TRANSLATION_PROVIDER_ERROR');
    }
    return {
      text: first.text,
      detectedSourceLanguage: normalizeLanguage(
        String(first.detected_source_language || '').toLowerCase(),
      ),
    };
  },

  async libretranslate({ text, sourceLanguage, targetLanguage }) {
    const base = String(process.env.TRANSLATION_API_URL || '').trim().replace(/\/$/, '');
    const key = String(process.env.TRANSLATION_API_KEY || '').trim();
    const body = {
      q: text,
      source: sourceLanguage ? PROVIDER_CODE[sourceLanguage] : 'auto',
      target: PROVIDER_CODE[targetLanguage],
      format: 'text',
      ...(key ? { api_key: key } : {}),
    };
    const json = await providerFetch('libretranslate', `${base}/translate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!json?.translatedText) {
      throw new ApiError(502, 'Translation provider returned no translation.', 'TRANSLATION_PROVIDER_ERROR');
    }
    const detected = typeof json.detectedLanguage === 'object'
      ? json.detectedLanguage?.language : json.detectedLanguage;
    return { text: json.translatedText, detectedSourceLanguage: normalizeLanguage(detected) };
  },
};

function cachedView(entry: DocData, targetLanguage: string): DocData {
  return {
    target_language: targetLanguage,
    text: entry.text,
    provider: entry.provider || null,
    source_language: entry.sourceLanguage || null,
    detected_source_language: entry.detectedSourceLanguage || null,
    translated_at: toIso(entry.translatedAt),
    cached: true,
    same_language: false,
  };
}

/**
 * Translate one stored text message into targetLanguage, using/updating
 * the per-message cache. Caller (chat route) has already verified the
 * requester is a job participant. Throws honest 503/429/502 errors; never
 * fabricates output and never modifies the original text.
 */
export async function translateMessage({ jobId, messageId, message, uid, targetLanguage }: {
  jobId: string;
  messageId: string;
  message: DocData;
  uid: string;
  targetLanguage: unknown;
}): Promise<DocData> {
  const target = normalizeLanguage(targetLanguage);
  if (!target) {
    throw new ApiError(400, `target_language must be one of: ${SUPPORTED_LANGUAGES.join(', ')}`, 'INVALID_LANGUAGE');
  }
  if ((message.type || 'text') !== 'text') {
    throw new ApiError(400, 'Only text messages can be translated. Voice notes are not transcribed.', 'TRANSLATION_TEXT_ONLY');
  }
  if (message.deletedAt || message.deleted) {
    throw new ApiError(400, 'This message was deleted and cannot be translated.', 'MESSAGE_DELETED');
  }
  const original = String(message.content || message.text || '');
  if (!original.trim()) throw new ApiError(400, 'Message has no text to translate.', 'MESSAGE_EMPTY');

  const cached = message.translations?.[target];
  if (cached?.text) return { ...cachedView(cached, target), original_text: original };

  // Sender-declared language wins; only when absent does the provider
  // detect. No detection is claimed when no provider is configured.
  const declaredSource = normalizeLanguage(message.language);
  if (declaredSource && declaredSource === target) {
    return {
      target_language: target,
      text: original,
      original_text: original,
      provider: null,
      source_language: declaredSource,
      detected_source_language: null,
      translated_at: null,
      cached: false,
      same_language: true,
    };
  }

  const provider = resolveProviderName();
  if (!provider) {
    throw new ApiError(
      503,
      'Translation is unavailable: no translation provider is configured on the server.',
      'TRANSLATION_UNAVAILABLE',
    );
  }
  const supported = injectedProvider?.supportedLanguages
    || configuredSupportedLanguages(provider);
  if (!supported.includes(target)) {
    throw new ApiError(
      503,
      `Translation into ${target} is unavailable from the configured provider.`,
      'TRANSLATION_LANGUAGE_UNSUPPORTED',
    );
  }

  assertWithinRateLimit(uid);
  const adapter = injectedProvider?.translate || ADAPTERS[provider];
  const result = await adapter({
    text: original, sourceLanguage: declaredSource, targetLanguage: target,
  });
  const translatedText = String(result?.text || '').trim();
  if (!translatedText) {
    throw new ApiError(502, 'Translation provider returned no translation.', 'TRANSLATION_PROVIDER_ERROR');
  }
  const entry = {
    text: translatedText,
    provider,
    sourceLanguage: declaredSource,
    detectedSourceLanguage: declaredSource
      ? null : normalizeLanguage(result.detectedSourceLanguage),
    translatedAt: new Date().toISOString(),
  };
  const ref = fb.db.collection('jobs').doc(jobId).collection('messages').doc(messageId);
  // Fresh read + merge-set of the nested map (original text untouched).
  const snap = await ref.get();
  const current = snap.exists ? (snap.data().translations || {}) : {};
  await ref.set({ translations: { ...current, [target]: entry } }, { merge: true });
  return { ...cachedView(entry, target), cached: false, original_text: original };
}

/* ---------------- Per-user per-chat auto-translate preference ---------------- */

const preferenceIdFor = (jobId: string, uid: string): string => `${jobId}_${uid}`;

export async function getChatPreference(jobId: string, uid: string): Promise<DocData> {
  const snap = await fb.db.collection('chatPreferences').doc(preferenceIdFor(jobId, uid)).get();
  const pref = snap.exists ? snap.data() : {};
  const target = normalizeLanguage(pref.targetLanguage) || await getLanguage(uid);
  return {
    auto_translate_enabled: pref.autoTranslate === true,
    target_language: target,
    translation: translationStatus(),
  };
}

export async function setChatPreference(jobId: string, uid: string, body: DocData = {}): Promise<DocData> {
  const ref = fb.db.collection('chatPreferences').doc(preferenceIdFor(jobId, uid));
  const snap = await ref.get();
  const existing = snap.exists ? snap.data() : {};
  let autoTranslate = existing.autoTranslate === true;
  if (body.auto_translate_enabled !== undefined || body.autoTranslate !== undefined) {
    const value = body.auto_translate_enabled ?? body.autoTranslate;
    if (typeof value !== 'boolean') {
      throw new ApiError(400, 'auto_translate_enabled must be true or false.', 'INVALID_PREFERENCE');
    }
    autoTranslate = value;
  }
  let targetLanguage = normalizeLanguage(existing.targetLanguage);
  const rawTarget = body.target_language ?? body.targetLanguage;
  if (rawTarget !== undefined) {
    targetLanguage = normalizeLanguage(rawTarget);
    if (!targetLanguage) {
      throw new ApiError(400, `target_language must be one of: ${SUPPORTED_LANGUAGES.join(', ')}`, 'INVALID_LANGUAGE');
    }
  }
  if (!targetLanguage) targetLanguage = await getLanguage(uid);
  await ref.set({
    jobId, uid, autoTranslate, targetLanguage,
    createdAt: existing.createdAt || fb.FieldValue.serverTimestamp(),
    updatedAt: fb.FieldValue.serverTimestamp(),
  }, { merge: true });
  return {
    auto_translate_enabled: autoTranslate,
    target_language: targetLanguage,
    translation: translationStatus(),
  };
}

/**
 * Best-effort auto-translation for a message list: incoming text messages
 * only, newest first, capped per list so a long history cannot burst the
 * provider (the cache makes later polls free). Failures (unconfigured,
 * rate limit, provider error) leave the original untouched and silent —
 * the manual endpoint surfaces those errors honestly.
 * Mutates the in-memory message objects so the view includes translations.
 */
export async function autoTranslateMessages({ jobId, uid, messages }: {
  jobId: string;
  uid: string;
  messages: Array<{ id: string; data: DocData }>;
}): Promise<DocData> {
  const pref = await getChatPreference(jobId, uid);
  if (!pref.auto_translate_enabled || !pref.translation.configured) return pref;
  const target = pref.target_language;
  if (!pref.translation.supported_languages.includes(target)) return pref;
  const candidates = messages
    .filter((m) => (m.data.type || 'text') === 'text'
      && !m.data.deletedAt && !m.data.deleted
      && m.data.senderUid !== uid
      && String(m.data.content || m.data.text || '').trim()
      && !m.data.translations?.[target]?.text
      && normalizeLanguage(m.data.language) !== target)
    .slice(-AUTO_TRANSLATE_MAX_PER_LIST);
  for (const candidate of candidates) {
    try {
      const result = await translateMessage({
        jobId, messageId: candidate.id, message: candidate.data, uid, targetLanguage: target,
      });
      candidate.data.translations = {
        ...(candidate.data.translations || {}),
        [target]: {
          text: result.text, provider: result.provider,
          sourceLanguage: result.source_language,
          detectedSourceLanguage: result.detected_source_language,
          translatedAt: result.translated_at,
        },
      };
    } catch { /* original stays; manual translate reports the error */ }
  }
  return pref;
}

