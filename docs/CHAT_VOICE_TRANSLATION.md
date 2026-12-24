# Chat voice notes + translation

Job chat (`/api/chat`) supports text, **voice notes**, and optional
**provider-backed text translation** between Artiva's languages
(`en`, `ha`, `yo`, `ig`, `pcm`).

Honest scope, up front:

- Voice notes are **never transcribed** and never translated.
- There is **no built-in/dictionary machine translation**. With no
  provider configured, translation returns `503 TRANSLATION_UNAVAILABLE`
  and the app disables the translate/auto-translate controls with an
  explanation. Nothing is faked.
- Machine translation quality for Hausa/Yoruba/Igbo varies by provider;
  the original message is always one tap away and is never overwritten.

## Voice notes

- Record in the browser (`MediaRecorder`, explicit mic permission;
  denial/unsupported devices get an honest error) or pick an audio file
  as a fallback. Recording auto-stops and sends at **2 minutes**.
- Upload: `POST /api/chat/job/:jobId/voice` (multipart `file`,
  `duration_seconds`, optional `language`). Reuses the private-upload
  pipeline: audio MIME allowlist **`audio/webm`, `audio/ogg`,
  `audio/mp4`, `audio/x-m4a`** only, **5 MB** cap, random filename under
  `backend/uploads/chat-voice/` (never served statically), plus a
  container sniff (EBML/OggS/ftyp) so declared type must match bytes.
  Declared duration must be 1–120 s. Note: duration is client-measured
  metadata validated server-side; the server does not decode audio
  (no ffprobe on cPanel), so the hard server-side caps are size + type.
- Message: `{type: 'voice', voice: {duration_seconds, mime_type,
  size_bytes, url}}`. Playback uses a short-lived (10 min) signed URL so
  the `<audio>` element needs no auth header; the route
  `GET /api/chat/job/:jobId/messages/:messageId/voice` also accepts
  participant auth. Strangers get `403`, anonymous `401`, and a signed
  link dies when the message is deleted. Treat a signed link as a bearer
  link for its 10 minutes (same model as ID-document/invoice links;
  set `FILE_LINK_SECRET` in production).
- Participants only for list/send/serve/translate/preferences, same as
  text. Blocking still only prevents *starting* a new conversation; an
  existing chat (text or voice) is unaffected. An artisan's first voice
  note clears the no-response deadline like a first text.
- **Delete own message** (text or voice):
  `DELETE /api/chat/job/:jobId/messages/:messageId`, sender only,
  idempotent. Tombstone: content/translations cleared, **audio file
  removed**, type/sender/time and voice metadata (duration/mime/size,
  no path) retained so safety evidence stays meaningful. There was no
  pre-existing chat delete rule; this applies the same rule to both
  message types, with no time window.
- Contact-detail rules are unchanged: quotes block phone/email/links,
  chat after matching does not. Voice notes add no new rule (and cannot
  be scanned — no transcription).
- Report/block evidence: reporting or blocking from a job chat attaches
  the recent message ids; the server snapshots **metadata only**
  (type — voice notes flagged `isVoiceNote` — sender, time, deleted
  flag, voice duration/mime/size). Message text and audio paths are
  never copied into `safetyReports`/`userBlocks`. Admins see the flags
  in the safety queue evidence list.

## Translation

Endpoints (participant-only):

- `POST /api/chat/job/:jobId/messages/:messageId/translate`
  `{target_language}` → `{translation: {text, original_text, provider,
  source_language, detected_source_language, translated_at, cached,
  same_language}}`. Text messages only (`400 TRANSLATION_TEXT_ONLY` for
  voice), deleted messages rejected.
- `GET|PUT /api/chat/job/:jobId/preferences` — per-user-per-chat
  auto-translate preference (`chatPreferences/{jobId}_{uid}`):
  `{auto_translate_enabled, target_language, translation: {configured,
  provider, supported_languages}}`. Default target is the user's profile
  language. The preference persists even while no provider is
  configured; it simply does nothing until one is.
- `GET /api/chat/translation/status` — configured/provider/supported
  languages (never the key).

Behaviour:

- **Cache:** `translations[target] = {text, provider, sourceLanguage,
  detectedSourceLanguage, translatedAt}` stored on the message; repeat
  requests and list views serve the cache with no provider call. The
  original `content`/`text` is never modified; the UI toggles
  original/translation and labels machine translation.
- **Source language:** the sender-declared `language` field (the app
  sends the sender's UI language) when present; otherwise the provider
  detects and the detected code is stored. No detection is claimed when
  unconfigured. Same declared/target language returns the original as
  `same_language: true` with no provider call (identity, not MT).
- **Auto-translate:** when enabled and a provider is configured, listing
  messages translates incoming (not own) text messages into the viewer's
  target language, newest 20 uncached per list request; failures leave
  the original silently (the manual endpoint surfaces the error). The
  chat poll therefore fills the cache progressively, then is free.
- **Rate limit:** uncached provider calls capped per user per hour
  (`TRANSLATION_RATE_LIMIT_PER_HOUR`, default 60) → `429
  TRANSLATION_RATE_LIMITED`; cached translations still serve. The
  counter is in-process, so with multiple backend instances the limit is
  per instance.
- Provider errors → `502 TRANSLATION_PROVIDER_ERROR`, nothing cached.
  Logs record provider name + HTTP status only — never the key, request
  URL, or message text.

### Provider setup (owner decision, paid service)

Set on the server only (see `backend/.env.example`); the key is never
sent to the frontend:

| Provider | Env | Notes |
|---|---|---|
| Google Cloud Translation (v2) | `TRANSLATION_PROVIDER=google`, `TRANSLATION_API_KEY=` | Broadest language coverage of the four; billed per character. |
| Azure Translator | `TRANSLATION_PROVIDER=azure`, `TRANSLATION_API_KEY=`, `TRANSLATION_REGION=` | Billed per character; free tier exists at time of writing — verify current terms. |
| DeepL | `TRANSLATION_PROVIDER=deepl`, `TRANSLATION_API_KEY=`, optional `TRANSLATION_API_URL=https://api-free.deepl.com` (free) or `https://api.deepl.com` (pro) | Excellent quality for its languages, but of Artiva's five it generally covers only English. |
| LibreTranslate | `TRANSLATION_PROVIDER=libretranslate`, `TRANSLATION_API_URL=https://your-instance`, optional `TRANSLATION_API_KEY=` | Self-hostable (no per-call fee, but you run the server); language packs depend on the instance. |

**Costs:** Google/Azure/DeepL are paid per-character services (some have
free tiers/allowances). Chat messages are short and cached per
message+language, so volume is bounded by distinct messages translated,
plus the per-user hourly cap — but the owner must still create the
account, set billing limits/alerts with the provider, and enter the key
via secure entry on the server. No provider is configured by default
and none was called while building this.

**Language support defaults are conservative:** `google`/`azure` →
`en,ha,yo,ig`; `deepl`/`libretranslate` → `en`. **Nigerian Pidgin
(`pcm`) is generally not supported by MT providers**, so translating
into Pidgin returns `503 TRANSLATION_LANGUAGE_UNSUPPORTED` rather than
fake output. Before enabling, verify the provider's *current* language
list, then override if needed:
`TRANSLATION_SUPPORTED_LANGUAGES=en,ha,yo,ig`. An unknown provider name
or a missing key/URL fails closed (unconfigured → 503).

Adapter interface (`backend/src/services/translation.js`):
`translate({text, sourceLanguage|null, targetLanguage}) →
{text, detectedSourceLanguage|null}` per provider; adding a provider is
one adapter + a default-language entry.

## Frontend

Chat composer mic button (send button when text is typed), recording
state with timer/cancel, audio-file fallback picker, voice bubble player
(play/pause, progress/seek, duration; signed URL captured so chat
polling never restarts playback), per-message Translate button +
original/translation toggle, auto-translate switch in the chat header
(disabled with explanation when unconfigured/unsupported), delete-own
button. New `chat.*` i18n keys in all five locales (parity-checked by
`npm run test:i18n`; native-speaker review still required, docs/I18N.md).

## Verification / unverified

Backend tests (`backend/test/chatVoiceTranslation.test.js`, 12 tests):
upload validation (mime/container/duration/size, no orphan files),
participant-only access (signed/auth/stranger/anon), delete rules,
blocked-pair rule, unconfigured 503 with no fake output, mocked-provider
translate+cache+rate-limit, detection vs declared language, provider
failure, auto-translate preference persistence + incoming-only + cache,
report/block metadata-only evidence.

Unverified live: real provider calls (no key by design), real-device
`MediaRecorder` formats (esp. iOS Safari `audio/mp4`), and playback
seeking against cPanel/LiteSpeed range handling.
