/** Ported from Artiva backend routes/safety.js (contract preserved). */
import express from 'express';
const router = express.Router();
import { requireAuth } from '../auth';
import { shareLinkLimiter, sosLimiter } from '../security';
import * as Safety from '../services/safety';
import { asyncHandler } from '../errors';

/**
 * Safety toolkit API. Honest scope: Artiva alerts its admin team and the
 * user's emergency contacts; it is not connected to police/emergency
 * services (112 is shown as static info in the app).
 */

/* Public shared job status (no login; signed, expiring, revocable link). */
router.get('/shared/:token', shareLinkLimiter, asyncHandler(async (req, res) => {
  const data = await Safety.viewSharedJob(req.params.token, {
    ip: req.ip, userAgent: req.headers['user-agent'],
  });
  return res.json({ success: true, data });
}));

/* Emergency contacts (own-only, max 3). */
router.get('/emergency-contacts', requireAuth, asyncHandler(async (req, res) => {
  const contacts = await Safety.listEmergencyContacts(req.user.uid);
  return res.json({ success: true, count: contacts.length, data: { contacts } });
}));
router.post('/emergency-contacts', requireAuth, asyncHandler(async (req, res) => {
  const contact = await Safety.createEmergencyContact(req.user.uid, req.body || {});
  return res.status(201).json({ success: true, data: { contact } });
}));
router.patch('/emergency-contacts/:id', requireAuth, asyncHandler(async (req, res) => {
  const contact = await Safety.updateEmergencyContact(req.user.uid, req.params.id, req.body || {});
  return res.json({ success: true, data: { contact } });
}));
router.delete('/emergency-contacts/:id', requireAuth, asyncHandler(async (req, res) => {
  const result = await Safety.deleteEmergencyContact(req.user.uid, req.params.id);
  return res.json({ success: true, data: result });
}));

/* Safety centre: contacts + blocks + reports + own incidents. */
router.get('/centre', requireAuth, asyncHandler(async (req, res) => {
  const [contacts, blocks, reports, incidents] = await Promise.all([
    Safety.listEmergencyContacts(req.user.uid),
    Safety.listBlocks(req.user.uid),
    Safety.myReports(req.user.uid),
    Safety.myIncidents(req.user.uid),
  ]);
  return res.json({
    success: true,
    data: {
      emergency_contacts: contacts,
      blocked_users: blocks,
      reports,
      incidents,
      emergency_number: '112',
      honest_note: 'Artiva alerts its admin team and your emergency contacts. '
        + 'It is not connected to police or emergency services — in immediate danger call 112.',
    },
  });
}));

/* Report / block. Blocking prevents future matching, quote/catalogue
 * invites, direct hire and new chat initiation between the pair; an
 * existing active job and its conversation are unaffected. */
router.post('/report', requireAuth, asyncHandler(async (req, res) => {
  const result = await Safety.reportUser(req.user.uid, req.body || {});
  return res.status(result.duplicate ? 200 : 201).json({
    success: true,
    message: result.duplicate
      ? 'You already have an open report like this; the admin team is reviewing it.'
      : 'Report sent to the Artiva admin team for review.',
    data: result,
  });
}));
router.get('/reports', requireAuth, asyncHandler(async (req, res) => {
  const reports = await Safety.myReports(req.user.uid);
  return res.json({ success: true, count: reports.length, data: { reports } });
}));
router.post('/block', requireAuth, asyncHandler(async (req, res) => {
  const result = await Safety.blockUser(
    req.user.uid, req.body?.user_id ?? req.body?.blocked_id ?? req.body?.blockedId,
    req.body || {},
  );
  return res.status(result.created ? 201 : 200).json({ success: true, data: result });
}));
router.delete('/block/:userId', requireAuth, asyncHandler(async (req, res) => {
  const result = await Safety.unblockUser(req.user.uid, req.params.userId);
  return res.json({ success: true, data: result });
}));
router.get('/blocks', requireAuth, asyncHandler(async (req, res) => {
  const blocks = await Safety.listBlocks(req.user.uid);
  return res.json({ success: true, count: blocks.length, data: { blocked_users: blocks } });
}));

/* Per-job safety panel + actions (participants only). */
router.get('/jobs/:jobId', requireAuth, asyncHandler(async (req, res) => {
  const data = await Safety.jobSafetyState(req.params.jobId, req.user.uid);
  return res.json({ success: true, data });
}));
router.post('/jobs/:jobId/share-link', requireAuth, asyncHandler(async (req, res) => {
  const result = await Safety.createShareLink(req.params.jobId, req.user.uid, req.body || {});
  return res.status(201).json({ success: true, data: result });
}));
router.delete('/jobs/:jobId/share-link/:linkId', requireAuth, asyncHandler(async (req, res) => {
  const result = await Safety.revokeShareLink(req.params.jobId, req.user.uid, req.params.linkId);
  return res.json({ success: true, data: result });
}));
router.post('/jobs/:jobId/arrival-code/rotate', requireAuth, asyncHandler(async (req, res) => {
  const result = await Safety.rotateArrivalCode(req.params.jobId, req.user.uid);
  return res.json({ success: true, data: result });
}));
router.post('/jobs/:jobId/arrival-code/confirm', requireAuth, asyncHandler(async (req, res) => {
  const result = await Safety.confirmArrival(
    req.params.jobId, req.user.uid, req.body?.code ?? req.body?.arrival_code,
  );
  return res.json({ success: true, message: 'Arrival confirmed.', data: result });
}));
router.post('/jobs/:jobId/sos', requireAuth, sosLimiter, asyncHandler(async (req, res) => {
  const result = await Safety.triggerSos(req.params.jobId, req.user.uid, req.body || {});
  return res.status(result.already_open ? 200 : 201).json({
    success: true,
    message: result.already_open
      ? 'Your SOS is already open; admins and your emergency contacts were alerted.'
      : 'SOS sent to the Artiva admin team and your emergency contacts.',
    data: result,
  });
}));
router.post('/incidents/:incidentId/cancel', requireAuth, asyncHandler(async (req, res) => {
  const result = await Safety.cancelSos(req.params.incidentId, req.user.uid, req.body || {});
  return res.json({ success: true, message: 'SOS cancelled.', data: result });
}));
router.get('/incidents', requireAuth, asyncHandler(async (req, res) => {
  const incidents = await Safety.myIncidents(req.user.uid);
  return res.json({ success: true, count: incidents.length, data: { incidents } });
}));

/* Opt-in live location, job-scoped. */
router.post('/jobs/:jobId/location/sharing', requireAuth, asyncHandler(async (req, res) => {
  const result = await Safety.setLocationSharing(
    req.params.jobId, req.user.uid, req.body?.sharing === true,
  );
  return res.json({ success: true, data: result });
}));
router.post('/jobs/:jobId/location/ping', requireAuth, asyncHandler(async (req, res) => {
  const result = await Safety.pingLocation(req.params.jobId, req.user.uid, req.body || {});
  return res.json({ success: true, data: result });
}));
router.get('/jobs/:jobId/location', requireAuth, asyncHandler(async (req, res) => {
  const data = await Safety.counterpartyLocation(req.params.jobId, req.user.uid);
  return res.json({ success: true, data });
}));

export default router;
