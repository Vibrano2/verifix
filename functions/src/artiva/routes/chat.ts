/** Ported from Artiva backend routes/chat.js (contract preserved). */
import express from 'express';
const router = express.Router();
import { fb } from '../db';
import { requireAuth } from '../auth';
import { ApiError, asyncHandler } from '../errors';
import { Logger } from '../logger';
import { isAdminUser, notify, toIso } from '../helpers';
import * as Safety from '../services/safety';

const now = () => fb.FieldValue.serverTimestamp();

async function loadParticipantJob(jobId: any, user: any) {
  const ref = fb.db.collection('jobs').doc(jobId);
  const snap = await ref.get();
  if (!snap.exists) throw new ApiError(404, 'Job not found', 'JOB_NOT_FOUND');
  const job = snap.data();
  if (job.clientId !== user.uid && job.artisanId !== user.uid && !isAdminUser(user)) {
    throw new ApiError(403, 'You are not a participant in this job.', 'PERMISSION_DENIED');
  }
  return { ref, job };
}

function messageView(id: any, m: any) {
  return {
    id, job_id: m.jobId,
    sender_uid: m.senderUid, senderUid: m.senderUid,
    sender_role: m.senderRole,
    content: m.content || m.text || '', text: m.text || m.content || '',
    read: Boolean(m.read),
    created_at: toIso(m.createdAt || m.sentAt), sentAt: toIso(m.sentAt || m.createdAt),
  };
}

async function listMessages(req: any, res: any, jobId: any) {
  await loadParticipantJob(jobId, req.user);
  const snap = await fb.db.collection('jobs').doc(jobId).collection('messages').orderBy('sentAt', 'asc').get();
  const messages = snap.docs.map((d: any) => messageView(d.id, d.data()));
  return res.json({ success: true, count: messages.length, data: { messages } });
}

async function sendMessage(req: any, res: any, jobId: any) {
  const { ref, job } = await loadParticipantJob(jobId, req.user);
  const content = String(req.body.content || req.body.text || '').trim();
  if (!content) throw new ApiError(400, 'Message content is required');
  if (content.length > 4000) throw new ApiError(400, 'Message is too long');
  const isClient = job.clientId === req.user.uid;
  // Blocking prevents starting a NEW conversation between the pair; an
  // existing conversation on an active job is unaffected.
  const counterpartyId = isClient ? job.artisanId : job.clientId;
  if (counterpartyId && await Safety.isBlockedPair(req.user.uid, counterpartyId)) {
    const existingSnap = await ref.collection('messages').limit(1).get();
    if (existingSnap.empty) {
      throw new ApiError(403, 'You cannot start a chat with this user because one of you has blocked the other.', 'BLOCKED');
    }
  }
  const messageData = {
    jobId, senderUid: req.user.uid,
    senderRole: isClient ? 'client' : 'artisan',
    content, text: content, read: false,
    sentAt: now(), createdAt: now(),
  };
  const docRef = await ref.collection('messages').add(messageData);

  // Artisan's first message fulfils "contact" and clears the 4-hour deadline.
  if (!isClient && job.noResponseDeadline) {
    await ref.update({ noResponseDeadline: fb.FieldValue.delete(), artisanFirstContactAt: now(), updatedAt: now() });
    Logger.info(`Artisan first contact on job ${jobId}; no-response deadline cleared.`);
  }
  const recipientId = isClient ? job.artisanId : job.clientId;
  if (recipientId) {
    await notify(recipientId, {
      type: 'chat_message',
      message: `New message on your job: "${content.slice(0, 50)}${content.length > 50 ? '...' : ''}"`,
      jobId, dedupeState: docRef.id,
    }).catch(() => {});
  }
  const view = messageView(docRef.id, messageData);
  return res.status(201).json({ success: true, data: { message: view, ...view } });
}

/** Frontend contract: /api/chat/job/:jobId with { content }. */
router.get('/job/:jobId', requireAuth, asyncHandler((req, res) => listMessages(req, res, req.params.jobId)));
router.post('/job/:jobId', requireAuth, asyncHandler((req, res) => sendMessage(req, res, req.params.jobId)));

/** Legacy paths kept, same participant checks. */
router.get('/:jobId/messages', requireAuth, asyncHandler((req, res) => listMessages(req, res, req.params.jobId)));
router.post('/:jobId/messages', requireAuth, asyncHandler((req, res) => sendMessage(req, res, req.params.jobId)));

export default router;
