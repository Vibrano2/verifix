/**
 * Chat voice notes + text translation + message delete, ported from the
 * round-3 Artiva backend routes/chat.js (contract preserved; see
 * docs/CHAT_VOICE_TRANSLATION.md).
 *
 * Why a separate router: routes/chat.ts is owned by central integration,
 * so the round-3 chat surface lives here instead of editing it.
 *
 * MOUNT (central): app.use('/api/chat', chatVoiceRouter) BEFORE
 * app.use('/api/chat', artivaChatRoutes).
 * - Mounted before chat.ts, this router's enhanced list/send handlers
 *   (message type/language/translations/voice/deleted in the view,
 *   auto-translate on list, sender language on send) win, and chat.ts's
 *   list/send become unreachable duplicates central can delete when
 *   merging. Voice/translate/preferences/delete/status have no
 *   counterpart in chat.ts.
 * - Mounted after chat.ts it still works for voice/translate/
 *   preferences/delete/status (no path collisions), but list/send fall
 *   back to the old view: voice messages would list without a voice
 *   object and auto-translate would not run. Before is required for the
 *   full contract.
 * - The mount path must be exactly /api/chat: signed voice-playback
 *   links are HMACs over /api/chat/job/:jobId/messages/:id/voice
 *   (fileLinks.verifyFileLink checks baseUrl + path).
 *
 * Uploads/serving are self-contained here because the shared
 * artiva/upload.ts + utils/fileUpload.ts only accept image/PDF (MIME
 * allowlist + signature check + serveUpload extension regex). Voice
 * objects live in Firebase Storage at uploads/chat-voice/<random>.<ext>,
 * private, served only by the participant/signed route below. Central
 * may later fold AUDIO_TYPES/baseMime/audioContainerMatches into
 * upload.ts (uploadVoice + audio extensions in serveUpload) and merge
 * this router into chat.ts; the exported helpers are shaped for that.
 *
 * Honest scope: voice notes are never transcribed or translated;
 * translation is provider-backed only and fails closed 503 when
 * unconfigured (services/translation.ts). Contact-detail rules are
 * unchanged: quotes block contact details, chat after matching does not.
 */
import express, { Response } from 'express';
const router = express.Router();
import * as crypto from 'crypto';
import Busboy from 'busboy';
import { getStorage } from 'firebase-admin/storage';
import { fb, DocData } from '../db';
import { requireAuth } from '../auth';
import { ApiError, asyncHandler } from '../errors';
import { Logger } from '../logger';
import { isAdminUser, notify, toIso } from '../helpers';
import { signFilePath, verifyFileLink } from '../fileLinks';
import { removeUpload } from '../upload';
import { normalizeLanguage } from '../services/language';
import * as Safety from '../services/safety';
import * as Translation from '../services/translation';

// Chat voice notes: browser MediaRecorder containers only. audio/mp4 and
// audio/x-m4a (Safari / file picker) are stored as .m4a.
export const AUDIO_TYPES: Record<string, string> = {
  'audio/webm': '.webm', 'audio/ogg': '.ogg',
  'audio/mp4': '.m4a', 'audio/x-m4a': '.m4a',
};
export const VOICE_MAX_BYTES = 5 * 1024 * 1024;
export const VOICE_MAX_DURATION_SECONDS = 120;

// Browsers may send codec parameters (audio/webm;codecs=opus).
export const baseMime = (mimetype: unknown): string =>
  String(mimetype || '').split(';')[0].trim().toLowerCase();

/**
 * Container sniff for voice uploads: the declared MIME type must match
 * the actual bytes (EBML=webm, OggS=ogg, ftyp box=mp4/m4a). Container
 * only — duration is client-declared metadata validated by the route;
 * no transcription is performed anywhere. (Source read the head from
 * disk; here the buffer is still in memory, before anything is stored.)
 */
export function audioContainerMatches(buffer: Buffer, mimetype: string): boolean {
  const head = buffer.subarray(0, 16);
  const mime = baseMime(mimetype);
  if (mime === 'audio/webm') {
    return head.length >= 4 && head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3;
  }
  if (mime === 'audio/ogg') return head.subarray(0, 4).toString('latin1') === 'OggS';
  if (mime === 'audio/mp4' || mime === 'audio/x-m4a') {
    return head.length >= 8 && head.subarray(4, 8).toString('latin1') === 'ftyp';
  }
  return false;
}

const now = (): any => fb.FieldValue.serverTimestamp();

export async function loadParticipantJob(jobId: string, user: any): Promise<{ ref: any; job: DocData }> {
  const ref = fb.db.collection('jobs').doc(jobId);
  const snap = await ref.get();
  if (!snap.exists) throw new ApiError(404, 'Job not found', 'JOB_NOT_FOUND');
  const job = snap.data();
  if (job.clientId !== user.uid && job.artisanId !== user.uid && !isAdminUser(user)) {
    throw new ApiError(403, 'You are not a participant in this job.', 'PERMISSION_DENIED');
  }
  return { ref, job };
}

async function loadMessage(jobId: string, messageId: string): Promise<{ ref: any; message: DocData }> {
  const ref = fb.db.collection('jobs').doc(jobId).collection('messages').doc(messageId);
  const snap = await ref.get();
  if (!snap.exists) throw new ApiError(404, 'Message not found', 'MESSAGE_NOT_FOUND');
  return { ref, message: snap.data() };
}

const isDeleted = (m: DocData): boolean => Boolean(m.deletedAt || m.deleted);

export function translationsView(m: DocData): DocData {
  const out: DocData = {};
  for (const [target, entry] of Object.entries(m.translations || {})) {
    const e = entry as DocData;
    if (!e?.text) continue;
    out[target] = {
      text: e.text,
      provider: e.provider || null,
      source_language: e.sourceLanguage || null,
      detected_source_language: e.detectedSourceLanguage || null,
      translated_at: toIso(e.translatedAt),
    };
  }
  return out;
}

export function messageView(id: string, m: DocData, jobIdFallback?: string): DocData {
  const deleted = isDeleted(m);
  const type = m.type === 'voice' ? 'voice' : 'text';
  const jobId = m.jobId || jobIdFallback;
  return {
    id, job_id: jobId,
    type,
    sender_uid: m.senderUid, senderUid: m.senderUid,
    sender_role: m.senderRole,
    // Original text is always returned verbatim; translations sit beside
    // it, never replace it. Deleted messages show neither text nor audio.
    content: deleted ? '' : (m.content || m.text || ''),
    text: deleted ? '' : (m.text || m.content || ''),
    language: normalizeLanguage(m.language),
    translations: deleted ? {} : translationsView(m),
    voice: type === 'voice' && m.voice ? {
      duration_seconds: m.voice.durationSeconds ?? null,
      mime_type: m.voice.mimeType || null,
      size_bytes: m.voice.sizeBytes ?? null,
      // Short-lived signed URL for the <audio> element (no auth header);
      // the route also accepts participant auth. Null once deleted.
      url: !deleted && m.voice.path
        ? signFilePath(`/api/chat/job/${jobId}/messages/${id}/voice`)
        : null,
    } : null,
    deleted,
    deleted_at: toIso(m.deletedAt),
    read: Boolean(m.read),
    created_at: toIso(m.createdAt || m.sentAt), sentAt: toIso(m.sentAt || m.createdAt),
  };
}

/** Blocking prevents starting a NEW conversation; existing chat unaffected. */
async function assertCanSend(ref: any, job: DocData, user: any): Promise<boolean> {
  const isClient = job.clientId === user.uid;
  const counterpartyId = isClient ? job.artisanId : job.clientId;
  if (counterpartyId && await Safety.isBlockedPair(user.uid, counterpartyId)) {
    const existingSnap = await ref.collection('messages').limit(1).get();
    if (existingSnap.empty) {
      throw new ApiError(403, 'You cannot start a chat with this user because one of you has blocked the other.', 'BLOCKED');
    }
  }
  return isClient;
}

async function afterSend(
  ref: any, job: DocData, jobId: string, isClient: boolean,
  docRef: any, notificationText: string,
): Promise<void> {
  // Artisan's first message fulfils "contact" and clears the 4-hour deadline.
  if (!isClient && job.noResponseDeadline) {
    await ref.update({ noResponseDeadline: fb.FieldValue.delete(), artisanFirstContactAt: now(), updatedAt: now() });
    Logger.info(`Artisan first contact on job ${jobId}; no-response deadline cleared.`);
  }
  const recipientId = isClient ? job.artisanId : job.clientId;
  if (recipientId) {
    await notify(recipientId, {
      type: 'chat_message',
      message: notificationText,
      jobId, dedupeState: docRef.id,
    }).catch(() => {});
  }
}

async function listMessages(req: any, res: Response, jobId: string): Promise<any> {
  await loadParticipantJob(jobId, req.user);
  const snap = await fb.db.collection('jobs').doc(jobId).collection('messages').orderBy('sentAt', 'asc').get();
  const rows = snap.docs.map((d: any) => ({ id: d.id, data: d.data() }));
  // Best-effort auto-translation into the viewer's preferred language when
  // enabled + a provider is configured (cached per message; capped).
  const preference = await Translation.autoTranslateMessages({
    jobId, uid: req.user.uid, messages: rows,
  }).catch(() => null);
  const messages = rows.map((row: any) => messageView(row.id, row.data, jobId));
  return res.json({
    success: true, count: messages.length,
    data: { messages, ...(preference ? { preference } : {}) },
  });
}

async function sendMessage(req: any, res: Response, jobId: string): Promise<any> {
  const { ref, job } = await loadParticipantJob(jobId, req.user);
  const content = String(req.body?.content || req.body?.text || '').trim();
  if (!content) throw new ApiError(400, 'Message content is required');
  if (content.length > 4000) throw new ApiError(400, 'Message is too long');
  const isClient = await assertCanSend(ref, job, req.user);
  const messageData = {
    jobId, senderUid: req.user.uid,
    senderRole: isClient ? 'client' : 'artisan',
    type: 'text',
    content, text: content, read: false,
    // Sender-declared language (client sends its UI language); absent =
    // unknown, translation then relies on provider detection.
    language: normalizeLanguage(req.body?.language),
    sentAt: now(), createdAt: now(),
  };
  const docRef = await ref.collection('messages').add(messageData);
  await afterSend(ref, job, jobId, isClient, docRef,
    `New message on your job: "${content.slice(0, 50)}${content.length > 50 ? '...' : ''}"`);
  const view = messageView(docRef.id, messageData, jobId);
  return res.status(201).json({ success: true, data: { message: view, ...view } });
}

interface VoiceUpload {
  fields: Record<string, string>;
  buffer: Buffer;
  mimeType: string;
}

/**
 * Parse one voice-note multipart body in memory (5MB cap): audio MIME
 * allowlist, single file, form fields duration_seconds/language.
 * Nothing is stored until every validation has passed, so a rejected
 * message never leaves an orphaned private file. (The cPanel source
 * stored first via multer and deleted on rejection; same outcome.)
 */
function parseVoiceUpload(req: any): Promise<VoiceUpload> {
  if (!String(req.headers['content-type'] || '').includes('multipart/form-data')) {
    return Promise.reject(new ApiError(400, 'A file is required (form field "file")', 'FILE_REQUIRED'));
  }
  return new Promise((resolve, reject) => {
    const busboy = Busboy({
      headers: req.headers,
      limits: { files: 1, fileSize: VOICE_MAX_BYTES, fields: 10, parts: 11 },
    });
    const fields: Record<string, string> = {};
    const chunks: Buffer[] = [];
    let mimeType = '';
    let fileSeen = false;
    let failed = false;
    const fail = (err: ApiError): void => {
      if (failed) return;
      failed = true;
      reject(err);
    };

    busboy.on('field', (name: string, value: string) => { fields[name] = value; });
    busboy.on('file', (_fieldname: string, stream: any, info: any) => {
      if (fileSeen) {
        stream.resume();
        fail(new ApiError(400, 'Only one file may be uploaded', 'UPLOAD_FAILED'));
        return;
      }
      fileSeen = true;
      mimeType = baseMime(info.mimeType);
      if (!AUDIO_TYPES[mimeType]) {
        stream.resume();
        fail(new ApiError(400, `Unsupported file type: ${mimeType}`, 'INVALID_FILE_TYPE'));
        return;
      }
      stream.on('data', (data: Buffer) => chunks.push(data));
      stream.on('limit', () => fail(new ApiError(
        413, `File exceeds ${Math.round(VOICE_MAX_BYTES / 1024 / 1024)}MB limit`, 'FILE_TOO_LARGE',
      )));
      stream.on('error', () => fail(new ApiError(400, 'Upload failed', 'UPLOAD_FAILED')));
    });
    busboy.on('filesLimit', () => fail(new ApiError(400, 'Only one file may be uploaded', 'UPLOAD_FAILED')));
    busboy.on('partsLimit', () => fail(new ApiError(400, 'Too many multipart fields', 'UPLOAD_FAILED')));
    busboy.on('error', () => fail(new ApiError(400, 'Upload failed', 'UPLOAD_FAILED')));
    busboy.on('finish', () => {
      if (failed) return;
      const buffer = Buffer.concat(chunks);
      if (!fileSeen || buffer.length === 0) {
        return fail(new ApiError(400, 'A file is required (form field "file")', 'FILE_REQUIRED'));
      }
      if (buffer.length > VOICE_MAX_BYTES) {
        return fail(new ApiError(
          413, `File exceeds ${Math.round(VOICE_MAX_BYTES / 1024 / 1024)}MB limit`, 'FILE_TOO_LARGE',
        ));
      }
      resolve({ fields, buffer, mimeType });
    });

    const rawBody = req.rawBody;
    if (Buffer.isBuffer(rawBody)) busboy.end(rawBody);
    else req.pipe(busboy);
  });
}

/**
 * Voice note upload (multipart: file + duration_seconds + language?).
 * Private upload validation: audio MIME allowlist (webm/ogg/mp4/m4a),
 * 5MB cap, container sniff, declared duration 1..120s. The object is
 * stored under uploads/chat-voice/ in Firebase Storage and only ever
 * served participant-only/signed.
 */
async function sendVoiceMessage(req: any, res: Response, jobId: string): Promise<any> {
  const { ref, job } = await loadParticipantJob(jobId, req.user);
  const { fields, buffer, mimeType } = await parseVoiceUpload(req);
  const duration = Number(fields.duration_seconds ?? fields.durationSeconds);
  if (!Number.isFinite(duration) || duration <= 0 || duration > VOICE_MAX_DURATION_SECONDS) {
    throw new ApiError(
      400,
      `duration_seconds must be between 1 and ${VOICE_MAX_DURATION_SECONDS}.`,
      'INVALID_DURATION',
    );
  }
  if (!audioContainerMatches(buffer, mimeType)) {
    throw new ApiError(400, 'The uploaded file is not a valid audio recording of the declared type.', 'INVALID_AUDIO');
  }
  const isClient = await assertCanSend(ref, job, req.user);

  const uploadPath = `uploads/chat-voice/${crypto.randomBytes(16).toString('hex')}${AUDIO_TYPES[mimeType]}`;
  try {
    await getStorage().bucket().file(uploadPath).save(buffer, {
      resumable: false,
      validation: 'crc32c',
      metadata: {
        contentType: mimeType,
        cacheControl: 'private,no-store',
        // No original filename: voice notes stay as anonymous as possible.
        metadata: { access: 'chat-voice' },
      },
    });
    const messageData = {
      jobId, senderUid: req.user.uid,
      senderRole: isClient ? 'client' : 'artisan',
      type: 'voice',
      content: '', text: '', read: false,
      language: normalizeLanguage(fields.language),
      voice: {
        path: uploadPath,
        mimeType,
        sizeBytes: buffer.length,
        durationSeconds: Math.round(duration * 10) / 10,
      },
      sentAt: now(), createdAt: now(),
    };
    const docRef = await ref.collection('messages').add(messageData);
    await afterSend(ref, job, jobId, isClient, docRef,
      'New voice note on your job. Open Artiva to listen.');
    const view = messageView(docRef.id, messageData, jobId);
    return res.status(201).json({ success: true, data: { message: view, ...view } });
  } catch (err) {
    // Never leave an orphaned private file behind a rejected message.
    removeUpload(uploadPath);
    throw err;
  }
}

const VOICE_CONTENT_TYPES: Record<string, string> = {
  '.webm': 'audio/webm', '.ogg': 'audio/ogg', '.m4a': 'audio/mp4', '.mp4': 'audio/mp4',
};

/**
 * Stream one stored voice object. The path must match
 * uploads/chat-voice/<random>.<audio ext> exactly — no traversal, no
 * arbitrary objects. Single-range requests are honoured so browser
 * audio seeking works (the cPanel source got this from sendFile).
 */
async function serveVoiceFile(req: any, res: Response, relPath: string): Promise<void> {
  const match = /^uploads\/chat-voice\/([A-Za-z0-9_-]+)(\.(?:webm|ogg|m4a|mp4))$/.exec(String(relPath || ''));
  if (!match) throw new ApiError(404, 'Voice note not found', 'VOICE_NOT_FOUND');
  const file = getStorage().bucket().file(relPath);
  const [exists] = await file.exists();
  if (!exists) throw new ApiError(404, 'Voice note not found', 'VOICE_NOT_FOUND');

  res.setHeader('Content-Type', VOICE_CONTENT_TYPES[match[2]] || 'application/octet-stream');
  res.setHeader('Content-Disposition', 'inline');
  res.setHeader('Cache-Control', 'private, max-age=300');
  res.setHeader('Accept-Ranges', 'bytes');

  let start: number | undefined;
  let end: number | undefined;
  const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || '').trim());
  if (range && (range[1] || range[2])) {
    const [metadata] = await file.getMetadata();
    const size = Number(metadata.size);
    if (Number.isFinite(size) && size > 0) {
      if (!range[1]) { // suffix range: last N bytes
        start = Math.max(0, size - Number(range[2]));
        end = size - 1;
      } else {
        start = Number(range[1]);
        end = range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
      }
      if (start > end || start >= size) {
        res.setHeader('Content-Range', `bytes */${size}`);
        res.status(416).end();
        return;
      }
      res.status(206);
      res.setHeader('Content-Range', `bytes ${start}-${end}/${size}`);
      res.setHeader('Content-Length', String(end - start + 1));
    }
  }

  await new Promise<void>((resolve, reject) => {
    const stream = file.createReadStream(
      start === undefined ? undefined : { start, end },
    );
    stream.on('error', reject);
    stream.on('end', resolve);
    stream.pipe(res);
  });
}

/** Serve a voice note: signed link (audio element) or participant auth. */
async function serveVoice(req: any, res: Response, jobId: string, messageId: string): Promise<any> {
  const { message } = await loadMessage(jobId, messageId);
  if (message.type !== 'voice' || isDeleted(message) || !message.voice?.path) {
    throw new ApiError(404, 'Voice note not found', 'VOICE_NOT_FOUND');
  }
  if (!verifyFileLink(req)) {
    // No/invalid signature: fall back to participant authentication.
    await new Promise<void>((resolve, reject) => {
      void requireAuth(req, res, (err?: any) => (err ? reject(err) : resolve()));
    });
    await loadParticipantJob(jobId, req.user); // stranger -> 403
  }
  return serveVoiceFile(req, res, message.voice.path);
}

/**
 * Delete own message (text or voice). Tombstone: content/translations are
 * cleared and the audio file is removed; type/sender/time + voice metadata
 * (duration/mime/size, no path) remain so report evidence stays meaningful.
 * Only the sender may delete; idempotent for the sender.
 */
async function deleteMessage(req: any, res: Response, jobId: string, messageId: string): Promise<any> {
  await loadParticipantJob(jobId, req.user);
  const { ref, message } = await loadMessage(jobId, messageId);
  if (message.senderUid !== req.user.uid) {
    throw new ApiError(403, 'You can only delete your own messages.', 'PERMISSION_DENIED');
  }
  if (isDeleted(message)) {
    return res.json({
      success: true,
      data: { message: messageView(messageId, message, jobId), already_deleted: true },
    });
  }
  const voicePath = message.voice?.path || null;
  const update: DocData = {
    content: '', text: '', translations: {},
    deleted: true, deletedAt: now(), deletedBy: req.user.uid,
    ...(message.type === 'voice' && message.voice ? {
      voice: {
        mimeType: message.voice.mimeType || null,
        sizeBytes: message.voice.sizeBytes ?? null,
        durationSeconds: message.voice.durationSeconds ?? null,
      },
    } : {}),
  };
  await ref.update(update);
  if (voicePath) removeUpload(voicePath);
  const view = messageView(messageId, { ...message, ...update, deletedAt: new Date() }, jobId);
  return res.json({ success: true, data: { message: view, already_deleted: false } });
}

async function translateMessageHandler(
  req: any, res: Response, jobId: string, messageId: string,
): Promise<any> {
  await loadParticipantJob(jobId, req.user);
  const { message } = await loadMessage(jobId, messageId);
  const result = await Translation.translateMessage({
    jobId, messageId, message, uid: req.user.uid,
    targetLanguage: req.body?.target_language ?? req.body?.targetLanguage,
  });
  return res.json({ success: true, data: { translation: result, message_id: messageId } });
}

/** Frontend contract: /api/chat/job/:jobId with { content }. */
router.get('/job/:jobId', requireAuth, asyncHandler((req, res) => listMessages(req, res, req.params.jobId)));
router.post('/job/:jobId', requireAuth, asyncHandler((req, res) => sendMessage(req, res, req.params.jobId)));
router.post('/job/:jobId/voice', requireAuth,
  asyncHandler((req, res) => sendVoiceMessage(req, res, req.params.jobId)));
router.get('/job/:jobId/messages/:messageId/voice',
  asyncHandler((req, res) => serveVoice(req, res, req.params.jobId, req.params.messageId)));
router.delete('/job/:jobId/messages/:messageId', requireAuth,
  asyncHandler((req, res) => deleteMessage(req, res, req.params.jobId, req.params.messageId)));
router.post('/job/:jobId/messages/:messageId/translate', requireAuth,
  asyncHandler((req, res) => translateMessageHandler(req, res, req.params.jobId, req.params.messageId)));
router.get('/job/:jobId/preferences', requireAuth, asyncHandler(async (req: any, res) => {
  await loadParticipantJob(req.params.jobId, req.user);
  const preference = await Translation.getChatPreference(req.params.jobId, req.user.uid);
  return res.json({ success: true, data: { preference } });
}));
router.put('/job/:jobId/preferences', requireAuth, asyncHandler(async (req: any, res) => {
  await loadParticipantJob(req.params.jobId, req.user);
  const preference = await Translation.setChatPreference(
    req.params.jobId, req.user.uid, req.body || {},
  );
  return res.json({ success: true, data: { preference } });
}));
router.get('/translation/status', requireAuth, asyncHandler(async (_req, res) => res.json({
  success: true, data: { translation: Translation.translationStatus() },
})));

/** Legacy paths kept, same participant checks. */
router.get('/:jobId/messages', requireAuth, asyncHandler((req, res) => listMessages(req, res, req.params.jobId)));
router.post('/:jobId/messages', requireAuth, asyncHandler((req, res) => sendMessage(req, res, req.params.jobId)));

export default router;
