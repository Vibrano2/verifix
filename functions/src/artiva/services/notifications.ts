import * as crypto from 'crypto';
import { fb, DocData } from '../db';
import { Logger } from '../logger';
import * as LanguageService from './language';

/**
 * Transactional notifications: in-app (Firestore `notifications`, the shape the
 * frontend subscribes to) + WhatsApp via the Meta Cloud API when configured.
 *
 * Honesty rules:
 * - Unconfigured WhatsApp (no WHATSAPP_ACCESS_TOKEN / WHATSAPP_PHONE_NUMBER_ID)
 *   means in-app only. Nothing is ever reported as "sent" that wasn't.
 * - A WhatsApp failure NEVER fails or blocks the money/job operation that
 *   triggered it; notifyUser resolves with a result object instead of throwing.
 * - Dedupe: one notificationLog doc per (event + job/entity + recipient +
 *   state), claimed transactionally, so webhook replays, retries and cron
 *   re-runs cannot double-message.
 *
 * Consent: these are service messages about the recipient's own jobs, so
 * whatsappOptIn defaults ON for users with an account. Opt-out is honoured
 * immediately via PATCH /api/notifications/preferences or replying STOP on
 * WhatsApp; START re-enables. Opt-out blocks WhatsApp only, never in-app.
 */

const now = (): any => fb.FieldValue.serverTimestamp();

// event -> template. Env override: WHATSAPP_TEMPLATE_<EVENT_UPPERCASE>.
// Body params are built by templateParams() below; exact template text for
// Meta approval lives in docs/WHATSAPP_TEMPLATES.md — keep the two in sync.
export const TEMPLATES: Record<string, string> = {
  job_matched: 'artiva_job_matched',
  payment_held_client: 'artiva_payment_held',
  payment_held_artisan: 'artiva_payment_held',
  job_accepted: 'artiva_job_accepted',
  artisan_en_route: 'artiva_artisan_en_route',
  artisan_arrived: 'artiva_artisan_arrived',
  job_completed_awaiting_confirmation: 'artiva_job_completed',
  payout_released: 'artiva_payout_released',
  refund_issued: 'artiva_refund_issued',
  proforma_approved: 'artiva_proforma_approved',
  proforma_rejected: 'artiva_proforma_rejected',
  no_response_warning: 'artiva_no_response_warning',
  no_response_flag: 'artiva_no_response_refund',
  verification_approved: 'artiva_verification_approved',
  verification_rejected: 'artiva_verification_rejected',
  dispute_opened: 'artiva_dispute_opened',
  dispute_resolved: 'artiva_dispute_resolved',
  job_reminder: 'artiva_job_reminder',
  quote_invited: 'artiva_quote_invited',
  quote_received: 'artiva_quote_received',
  quote_accepted: 'artiva_quote_accepted',
  safety_alert: 'artiva_safety_alert',
  support_reply: 'artiva_support_reply',
  guarantee_claim_update: 'artiva_guarantee_claim_update',
};

// Legacy notify() type names -> canonical event. Types absent here (e.g.
// chat_message, proforma_submitted) are in-app only by design: high volume /
// internal, not worth a paid WhatsApp template message.
const EVENT_ALIASES: Record<string, string | null> = {
  job_assigned: 'job_matched',
  tracking_update: null, // call sites pass artisan_en_route / artisan_arrived
};

let fetchImpl: (...args: any[]) => Promise<any> = (...args: any[]) => (globalThis as any).fetch(...args);
let loggedUnconfigured = false;

export function whatsappConfig(): DocData {
  return {
    accessToken: process.env.WHATSAPP_ACCESS_TOKEN || '',
    phoneNumberId: process.env.WHATSAPP_PHONE_NUMBER_ID || '',
    verifyToken: process.env.WHATSAPP_VERIFY_TOKEN || '',
    appSecret: process.env.WHATSAPP_APP_SECRET || '',
    apiVersion: process.env.WHATSAPP_API_VERSION || 'v22.0',
    language: process.env.WHATSAPP_TEMPLATE_LANGUAGE || 'en',
  };
}

export function isConfigured(): boolean {
  const c = whatsappConfig();
  return Boolean(c.accessToken && c.phoneNumberId);
}

export function templateNameFor(event: string): string | null {
  const envKey = `WHATSAPP_TEMPLATE_${event.toUpperCase()}`;
  return process.env[envKey] || TEMPLATES[event] || null;
}

/** Normalize a Nigerian number to Meta's `to` format (234XXXXXXXXXX) or null. */
export function normalizePhoneNG(raw: any): string | null {
  if (!raw) return null;
  let digits = String(raw).replace(/[^\d+]/g, '');
  if (digits.startsWith('+')) digits = digits.slice(1);
  if (digits.startsWith('234') && digits.length === 13) {
    // already international
  } else if (digits.startsWith('0') && digits.length === 11) {
    digits = `234${digits.slice(1)}`;
  } else if (/^[789]\d{9}$/.test(digits)) {
    digits = `234${digits}`;
  } else {
    return null;
  }
  return /^234[789]\d{9}$/.test(digits) ? digits : null;
}

export function formatNaira(amount: any): string {
  const n = Number(amount);
  if (!Number.isFinite(n)) return '₦0';
  return `₦${n.toLocaleString('en-NG', { maximumFractionDigits: 2 })}`;
}

function appLink(): string {
  const frontend = (process.env.FRONTEND_URL || '').replace(/\/$/, '');
  return frontend || 'the Artiva app';
}

/** Ordered body parameters per event — must match docs/WHATSAPP_TEMPLATES.md. */
export function templateParams(event: string, ctx: DocData): any[] {
  const name = ctx.name || 'there';
  const trade = ctx.trade || 'your job';
  const amount = formatNaira(ctx.amount);
  const link = appLink();
  switch (event) {
    case 'job_matched': return [name, trade, amount, link];
    case 'payment_held_client':
    case 'payment_held_artisan': return [name, amount, trade, link];
    case 'job_accepted': return [name, trade, link];
    case 'artisan_en_route': return [name, trade, link];
    case 'artisan_arrived': return [name, trade, link];
    case 'job_completed_awaiting_confirmation': return [name, trade, link];
    case 'payout_released': return [name, amount, trade, link];
    case 'refund_issued': return [name, amount, trade, link];
    case 'proforma_approved': return [name, amount, ctx.supplier || 'your supplier', link];
    case 'proforma_rejected': return [name, ctx.supplier || 'your supplier', link];
    case 'no_response_warning': return [name, trade, link];
    case 'no_response_flag': return [name, trade, link];
    case 'verification_approved': return [name, link];
    case 'verification_rejected': return [name, link];
    case 'dispute_opened': return [name, trade, link];
    case 'dispute_resolved': return [name, ctx.outcome || 'resolved', amount, link];
    case 'job_reminder': return [name, trade, ctx.when || 'soon', link];
    case 'quote_invited': return [name, trade, amount, ctx.when || 'soon', link];
    case 'quote_received': return [name, trade, amount, link];
    case 'quote_accepted': return [name, trade, amount, link];
    case 'safety_alert': return [name, ctx.person || 'An Artiva user', trade, ctx.area || 'their job area', link];
    case 'support_reply': return [name, ctx.reference || 'your ticket', link];
    case 'guarantee_claim_update': return [name, ctx.outcome || 'updated', amount, link];
    default: return [name, link];
  }
}

function dedupeKeyFor({ event, uid, jobId, entityId, dedupeState }: DocData): string {
  const entity = jobId || entityId || 'account';
  const state = dedupeState || defaultDedupeState(event);
  return crypto.createHash('sha256').update(`${event}|${entity}|${uid}|${state}`).digest('hex');
}

function defaultDedupeState(event: string): string {
  // One message per terminal state per job, however many code paths fire it
  // (e.g. refund via admin endpoint AND the no-response cron).
  const terminal: Record<string, string> = {
    payment_held_client: 'HELD', payment_held_artisan: 'HELD',
    payout_released: 'RELEASED', refund_issued: 'REFUNDED',
    job_completed_awaiting_confirmation: 'work_done',
  };
  return terminal[event] || 'once';
}

/**
 * Resolve recipient from backend-private data only: users/{uid} and
 * privateArtisans/{uid}. The public artisanProfiles doc is used for display
 * name/trade only — never for phone.
 */
async function resolveRecipient(uid: string): Promise<DocData> {
  const [userSnap, privSnap, profSnap] = await Promise.all([
    fb.db.collection('users').doc(uid).get(),
    fb.db.collection('privateArtisans').doc(uid).get(),
    fb.db.collection('artisanProfiles').doc(uid).get(),
  ]);
  const user = userSnap.exists ? userSnap.data() : {};
  const priv = privSnap.exists ? privSnap.data() : {};
  const prof = profSnap.exists ? profSnap.data() : {};
  const optIn = user.whatsappOptIn !== false && priv.whatsappOptIn !== false;
  const phone = priv.phone || user.phone || user.phone_number || null;
  const normalized = normalizePhoneNG(phone);
  if (normalized && user.whatsappPhone !== normalized) {
    // Index for inbound STOP/START matching; best-effort, never blocks.
    fb.db.collection('users').doc(uid)
      .set({ whatsappPhone: normalized }, { merge: true }).catch(() => {});
  }
  return {
    uid,
    phone,
    name: user.first_name || user.firstName || prof.first_name
      || (prof.name ? String(prof.name).split(' ')[0] : null)
      || (user.name ? String(user.name).split(' ')[0] : null),
    trade: prof.trade || null,
    language: LanguageService.normalizeLanguage(user.language) || 'en',
    whatsappOptIn: optIn,
  };
}

async function sendWhatsAppTemplate({ to, templateName, params, language }: DocData): Promise<any> {
  const c = whatsappConfig();
  const res = await fetchImpl(`https://graph.facebook.com/${c.apiVersion}/${c.phoneNumberId}/messages`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${c.accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to,
      type: 'template',
      template: {
        name: templateName,
        language: { code: language || c.language },
        components: [{
          type: 'body',
          parameters: params.map((text: any) => ({ type: 'text', text: String(text) })),
        }],
      },
    }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const detail = body?.error?.message || `HTTP ${res.status}`;
    throw new Error(`WhatsApp send failed: ${detail}`);
  }
  return body?.messages?.[0]?.id || null;
}

/**
 * Create the in-app notification and, when configured/opted-in, send WhatsApp.
 * Never throws. Returns { status, deduped?, providerMessageId? } where status
 * is sent | failed | skipped-unconfigured | skipped-no-optin |
 * skipped-invalid-phone | in-app-only | deduped | error.
 */
export async function notifyUser({
  uid, event, message, jobId = null, entityId = null, amount = null,
  trade = null, supplier = null, outcome = null, when = null, dedupeState = null, extra = {},
  person = null, area = null, reference = null,
}: DocData): Promise<DocData> {
  try {
    if (!uid || !event) return { status: 'error', error: 'uid and event are required' };
    const dedupeKey = dedupeKeyFor({ event, uid, jobId, entityId, dedupeState });
    const logRef = fb.db.collection('notificationLog').doc(dedupeKey);

    // Claim the dedupe key transactionally; a replay sees the existing log.
    let claimed = false;
    await fb.db.runTransaction(async (tx: any) => {
      const snap = await tx.get(logRef);
      if (snap.exists) return;
      tx.set(logRef, {
        dedupeKey, event, recipientUid: uid, jobId: jobId || null,
        entityId: entityId || null, channel: 'whatsapp',
        status: 'queued', createdAt: now(), updatedAt: now(),
      });
      claimed = true;
    });
    if (!claimed) return { status: 'deduped', deduped: true };

    // Localized in-app message for core events when the recipient chose a
    // non-English language; otherwise the caller's English message stands.
    const recipientLanguage = await LanguageService.getLanguage(uid).catch(() => 'en');
    let messageTrade = trade;
    if (!messageTrade && jobId && LanguageService.MESSAGE_TEMPLATES[event]) {
      const jobSnap = await fb.db.collection('jobs').doc(jobId).get().catch(() => null);
      if (jobSnap?.exists) messageTrade = jobSnap.data().trade || jobSnap.data().trade_needed || null;
    }
    const localized = LanguageService.localizedMessage(event, recipientLanguage, {
      trade: messageTrade,
      amountText: amount === null || amount === undefined ? '' : formatNaira(amount),
      reference,
    });

    // In-app notification (deterministic id = dedupe key, same shape the
    // frontend subscribes to: recipient_uid, type, message, read, created_at).
    await fb.db.collection('notifications').doc(dedupeKey).set({
      ...extra,
      recipient_uid: uid, userId: uid,
      type: event, message: localized || message || '', jobId, job_id: jobId,
      message_language: localized ? recipientLanguage : 'en',
      ...(localized && message ? { message_en: message } : {}),
      read: false,
      created_at: now(), createdAt: now(),
    }, { merge: true });

    const finish = async (status: string, fields: DocData = {}): Promise<DocData> => {
      await logRef.update({ status, updatedAt: now(), ...fields }).catch(() => {});
      return { status, ...fields };
    };

    const templateName = templateNameFor(event);
    if (!templateName) return finish('in-app-only');

    if (!isConfigured()) {
      if (!loggedUnconfigured) {
        loggedUnconfigured = true;
        Logger.info('WhatsApp notifications not configured (WHATSAPP_ACCESS_TOKEN/WHATSAPP_PHONE_NUMBER_ID unset); in-app only.');
      }
      return finish('skipped-unconfigured', { template: templateName });
    }

    const recipient = await resolveRecipient(uid);
    if (!recipient.whatsappOptIn) return finish('skipped-no-optin', { template: templateName });

    const to = normalizePhoneNG(recipient.phone);
    if (!to) return finish('skipped-invalid-phone', { template: templateName });

    // Enrich trade from the job when the call site didn't pass it.
    let jobTrade = trade;
    if (!jobTrade && jobId) {
      const jobSnap = await fb.db.collection('jobs').doc(jobId).get().catch(() => null);
      if (jobSnap?.exists) jobTrade = jobSnap.data().trade || jobSnap.data().trade_needed || null;
    }

    try {
      const templateLanguage = LanguageService.whatsappLanguageFor(recipient.language);
      const providerMessageId = await sendWhatsAppTemplate({
        to,
        templateName,
        language: templateLanguage,
        params: templateParams(event, {
          name: recipient.name, trade: jobTrade || recipient.trade, amount, supplier, outcome, when, person, area, reference,
        }),
      });
      return finish('sent', {
        template: templateName, templateLanguage, providerMessageId,
        phoneLast4: to.slice(-4), sentAt: now(),
      });
    } catch (err: any) {
      Logger.warn(`WhatsApp ${event} to uid ${uid} failed: ${err.message}`);
      return finish('failed', {
        template: templateName, phoneLast4: to.slice(-4),
        error: String(err.message).slice(0, 500),
      });
    }
  } catch (err: any) {
    // Notifications must never break the operation that triggered them.
    Logger.warn(`Notification ${event} for uid ${uid} failed: ${err.message}`);
    return { status: 'error', error: err.message };
  }
}

/** Legacy notify(recipientUid, {type, message, jobId, extra}) adapter. */
export async function notify(recipientUid: string, { type, message, jobId = null, extra = {}, ...rest }: DocData = {}): Promise<DocData> {
  const event = EVENT_ALIASES[type] !== undefined ? EVENT_ALIASES[type] : type;
  if (!event) return { status: 'in-app-only' };
  return notifyUser({
    uid: recipientUid, event, message, jobId,
    entityId: extra.proformaId || null,
    amount: rest.amount ?? extra.amount ?? null,
    trade: rest.trade || null,
    supplier: rest.supplier || extra.supplier || null,
    outcome: rest.outcome || extra.outcome || null,
    reference: rest.reference || extra.reference || null,
    person: rest.person || extra.person || null,
    area: rest.area || extra.area || null,
    when: rest.when || extra.when || null,
    dedupeState: rest.dedupeState || extra.dedupeState || null,
    extra,
  });
}


/**
 * WhatsApp template to a phone that is NOT an Artiva account (an emergency
 * contact). No in-app notification is possible; the result is logged in
 * notificationLog (phone last-4 only) and returned honestly:
 * sent | failed | skipped-unconfigured | skipped-no-optin |
 * skipped-invalid-phone | deduped. Never throws.
 */
export async function notifyExternalPhone({
  phone, event, jobId = null, entityId = null, dedupeState = null,
  name = null, person = null, trade = null, area = null, amount = null, when = null,
  optedOut = false, reference = null, outcome = null, supplier = null,
}: DocData): Promise<DocData> {
  try {
    const to = normalizePhoneNG(phone);
    const phoneKey = to
      ? crypto.createHash('sha256').update(to).digest('hex').slice(0, 16)
      : 'invalid';
    const dedupeKey = dedupeKeyFor({
      event, uid: `ext:${phoneKey}`, jobId, entityId, dedupeState,
    });
    const logRef = fb.db.collection('notificationLog').doc(dedupeKey);
    let claimed = false;
    await fb.db.runTransaction(async (tx: any) => {
      const snap = await tx.get(logRef);
      if (snap.exists) return;
      tx.set(logRef, {
        dedupeKey, event, recipientUid: null, external: true,
        jobId: jobId || null, entityId: entityId || null, channel: 'whatsapp',
        status: 'queued', createdAt: now(), updatedAt: now(),
      });
      claimed = true;
    });
    if (!claimed) return { status: 'deduped', deduped: true };
    const finish = async (status: string, fields: DocData = {}): Promise<DocData> => {
      await logRef.update({ status, updatedAt: now(), ...fields }).catch(() => {});
      return { status, ...fields };
    };
    const templateName = templateNameFor(event);
    if (!templateName) return finish('in-app-only');
    if (!to) return finish('skipped-invalid-phone', { template: templateName });
    if (optedOut) {
      return finish('skipped-no-optin', { template: templateName, phoneLast4: to.slice(-4) });
    }
    if (!isConfigured()) {
      if (!loggedUnconfigured) {
        loggedUnconfigured = true;
        Logger.info('WhatsApp notifications not configured (WHATSAPP_ACCESS_TOKEN/WHATSAPP_PHONE_NUMBER_ID unset); in-app only.');
      }
      return finish('skipped-unconfigured', { template: templateName, phoneLast4: to.slice(-4) });
    }
    try {
      const providerMessageId = await sendWhatsAppTemplate({
        to,
        templateName,
        params: templateParams(event, { name, person, trade, area, amount, when, reference, outcome, supplier }),
      });
      return finish('sent', {
        template: templateName, providerMessageId, phoneLast4: to.slice(-4), sentAt: now(),
      });
    } catch (err: any) {
      Logger.warn(`WhatsApp ${event} to external phone ...${to.slice(-4)} failed: ${err.message}`);
      return finish('failed', {
        template: templateName, phoneLast4: to.slice(-4),
        error: String(err.message).slice(0, 500),
      });
    }
  } catch (err: any) {
    Logger.warn(`External notification ${event} failed: ${err.message}`);
    return { status: 'error', error: err.message };
  }
}

export async function getPreferences(uid: string): Promise<DocData> {
  const recipient = await resolveRecipient(uid);
  return {
    language: recipient.language,
    whatsappOptIn: recipient.whatsappOptIn,
    whatsappConfigured: isConfigured(),
    hasPhone: Boolean(normalizePhoneNG(recipient.phone)),
  };
}

export async function setPreferences(uid: string, whatsappOptIn: any): Promise<DocData> {
  const value = whatsappOptIn === true;
  await fb.db.collection('users').doc(uid).set({
    whatsappOptIn: value,
    whatsappOptInUpdatedAt: now(),
    updatedAt: now(),
  }, { merge: true });
  const privRef = fb.db.collection('privateArtisans').doc(uid);
  if ((await privRef.get()).exists) {
    await privRef.set({ whatsappOptIn: value, updatedAt: now() }, { merge: true });
  }
  return getPreferences(uid);
}

/** Meta webhook signature: x-hub-signature-256 = sha256=<hmac of raw body>. */
export function verifyMetaSignature(rawBody: any, signatureHeader: any): boolean {
  const secret = whatsappConfig().appSecret;
  if (!secret) return true; // not configured: caller decides (documented risk)
  if (!signatureHeader || !String(signatureHeader).startsWith('sha256=')) return false;
  const expected = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  const provided = String(signatureHeader).slice('sha256='.length);
  const a = Buffer.from(expected); const b = Buffer.from(provided);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** Delivery/read/failed callbacks -> notificationLog by provider message id. */
export async function handleStatusCallbacks(statuses: any[] = []): Promise<number> {
  let updated = 0;
  for (const s of statuses) {
    if (!s?.id || !s?.status) continue;
    const snap = await fb.db.collection('notificationLog')
      .where('providerMessageId', '==', s.id).limit(1).get();
    if (snap.empty) continue;
    await snap.docs[0].ref.update({
      deliveryStatus: s.status,
      ...(s.status === 'failed' ? { status: 'failed', error: s.errors?.[0]?.title || 'delivery failed' } : {}),
      updatedAt: now(),
    });
    updated++;
  }
  return updated;
}

const STOP_WORDS = new Set(['STOP', 'UNSUBSCRIBE', 'OPT OUT', 'OPTOUT', 'CANCEL']);
const START_WORDS = new Set(['START', 'SUBSCRIBE', 'OPT IN', 'OPTIN', 'UNSTOP']);

/** Inbound STOP/START texts toggle opt-in for the matching account(s). */
export async function handleInboundMessages(messages: any[] = []): Promise<number> {
  let toggled = 0;
  for (const m of messages) {
    const text = String(m?.text?.body || '').trim().toUpperCase();
    const optIn = START_WORDS.has(text) ? true : (STOP_WORDS.has(text) ? false : null);
    if (optIn === null) continue;
    const normalized = normalizePhoneNG(m.from);
    if (!normalized) continue;
    const variants = [normalized, `+${normalized}`, `0${normalized.slice(3)}`];
    for (const collection of ['users', 'privateArtisans']) {
      const matched = new Map<string, any>();
      for (const field of ['whatsappPhone', 'phone']) {
        for (const variant of variants) {
          const snap = await fb.db.collection(collection).where(field, '==', variant).get();
          snap.docs.forEach((doc: any) => matched.set(doc.id, doc));
        }
      }
      if (matched.size === 0) {
        // Legacy rows may store spaced/formatted numbers; STOP is rare, so a
        // bounded scan with normalization beats silently ignoring an opt-out.
        const snap = await fb.db.collection(collection).limit(5000).get();
        snap.docs.forEach((doc: any) => {
          if (normalizePhoneNG(doc.data().phone) === normalized) matched.set(doc.id, doc);
        });
      }
      for (const doc of matched.values()) {
        await doc.ref.set({
          whatsappOptIn: optIn,
          whatsappPhone: normalized,
          whatsappOptInSource: optIn ? 'whatsapp_start' : 'whatsapp_stop',
          whatsappOptInUpdatedAt: now(), updatedAt: now(),
        }, { merge: true });
        toggled++;
      }
    }
    // Emergency contacts are not account holders, but a STOP reply to a
    // safety alert must still stop future safety-alert WhatsApps to them.
    const contactSnap = await fb.db.collection('emergencyContacts')
      .where('phone', '==', normalized).get().catch(() => null);
    for (const doc of contactSnap?.docs || []) {
      await doc.ref.set({
        whatsappOptOut: !optIn, whatsappOptOutAt: now(), updatedAt: now(),
      }, { merge: true });
      toggled++;
    }
  }
  return toggled;
}

/** Parse a Meta webhook payload into status + inbound handling. */
export async function handleWebhookPayload(payload: any): Promise<DocData> {
  const statuses = [];
  const messages = [];
  for (const entry of payload?.entry || []) {
    for (const change of entry?.changes || []) {
      const value = change?.value || {};
      if (Array.isArray(value.statuses)) statuses.push(...value.statuses);
      if (Array.isArray(value.messages)) messages.push(...value.messages);
    }
  }
  const [statusUpdated, toggled] = await Promise.all([
    handleStatusCallbacks(statuses),
    handleInboundMessages(messages),
  ]);
  return { statusUpdated, toggled };
}

export function _setFetchForTests(fn: (...args: any[]) => Promise<any>): void { fetchImpl = fn; }
export function _resetForTests(): void {
  loggedUnconfigured = false;
  fetchImpl = (...args: any[]) => (globalThis as any).fetch(...args);
}
