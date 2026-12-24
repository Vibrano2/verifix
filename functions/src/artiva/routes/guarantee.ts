/** Ported from Artiva backend routes/guarantee.js (contract preserved). */
import express from 'express';
const router = express.Router();
import { fb } from '../db';
import { requireAuth, requireAdmin } from '../auth';
import { uploadImage, removeUpload, serveUpload } from '../upload';
import { GuaranteeService } from '../services/guarantee';
import { ApiError, asyncHandler } from '../errors';
import { isAdminUser } from '../helpers';
import { verifyFileLink } from '../fileLinks';

const now = (): any => fb.FieldValue.serverTimestamp();

/**
 * Guarantee fund (docs/GUARANTEE.md). Mount at /api/guarantee (index.ts hook).
 * - GET  /api/guarantee/public                 public state (honest on/off)
 * - GET  /api/guarantee/eligibility/:jobId     client claim eligibility
 * - POST /api/guarantee/evidence/:jobId        private evidence upload
 * - POST /api/guarantee/claims                 open a claim (client)
 * - GET  /api/guarantee/claims                 my claims (client/artisan)
 * - GET  /api/guarantee/claims/job/:jobId      claims on a job (participants)
 * - GET  /api/guarantee/claims/:id             one claim (participants/admin)
 * - GET  /api/guarantee/claims/:id/evidence/:i evidence file (private)
 * - POST /api/guarantee/claims/:id/respond     respond with evidence
 * - POST /api/guarantee/claims/:id/withdraw    client withdraws
 * - GET  /api/guarantee/admin/dashboard        fund dashboard + queue + ledger
 * - POST /api/guarantee/admin/claims/:id/review|decide|payout
 * - POST /api/guarantee/admin/adjust           fund adjustment (reason required)
 */

router.get('/public', asyncHandler(async (_req, res) => {
  return res.json({ success: true, data: { guarantee: GuaranteeService.publicState() } });
}));

router.get('/eligibility/:jobId', requireAuth, asyncHandler(async (req, res) => {
  const eligibility = await GuaranteeService.eligibility(req.params.jobId, req.user.uid);
  return res.json({ success: true, data: { eligibility } });
}));

/** Evidence upload: job participants only, private storage, images only. */
router.post('/evidence/:jobId', requireAuth, uploadImage('guarantee-evidence'), asyncHandler(async (req, res) => {
  const { jobId } = req.params;
  try {
    const jobSnap = await fb.db.collection('jobs').doc(jobId).get();
    if (!jobSnap.exists) throw new ApiError(404, 'Job not found', 'JOB_NOT_FOUND');
    const job = jobSnap.data();
    if (job.clientId !== req.user.uid && job.artisanId !== req.user.uid && !isAdminUser(req.user)) {
      throw new ApiError(403, 'Only job participants can upload guarantee evidence.', 'PERMISSION_DENIED');
    }
    await fb.db.collection('uploads').add({
      path: req.uploadPath, uid: req.user.uid, jobId, kind: 'guarantee-evidence', createdAt: now(),
    });
    return res.status(201).json({ success: true, data: { path: req.uploadPath } });
  } catch (err: any) {
    removeUpload(req.uploadPath);
    throw err;
  }
}));

router.post('/claims', requireAuth, asyncHandler(async (req, res) => {
  const jobId = req.body.job_id || req.body.jobId;
  if (!jobId) throw new ApiError(400, 'job_id is required');
  const claim = await GuaranteeService.createClaim({
    jobId, uid: req.user.uid, isAdmin: isAdminUser(req.user), body: req.body || {},
  });
  return res.status(201).json({
    success: true,
    message: 'Guarantee claim opened. Artiva will review it with the artisan’s response.',
    data: { claim },
  });
}));

router.get('/claims', requireAuth, asyncHandler(async (req, res) => {
  const claims = await GuaranteeService.listMine(req.user);
  return res.json({ success: true, count: claims.length, data: { claims } });
}));

router.get('/claims/job/:jobId', requireAuth, asyncHandler(async (req, res) => {
  const claims = await GuaranteeService.forJob(req.params.jobId, req.user, isAdminUser(req.user));
  return res.json({ success: true, count: claims.length, data: { claims } });
}));

/** Evidence file: participant/admin Bearer, or short-lived signed link. */
router.get('/claims/:id/evidence/:index', asyncHandler(async (req, res, next) => {
  const signed = verifyFileLink(req);
  const serve = async (): Promise<void> => {
    const path = await GuaranteeService.evidencePath(
      req.params.id, req.params.index, req.user || {}, isAdminUser(req.user), signed,
    );
    return serveUpload(res, path, ['guarantee-evidence']);
  };
  if (signed) return serve();
  return requireAuth(req, res, (err?: any) => (err ? next(err) : serve().catch(next)));
}));

router.get('/claims/:id', requireAuth, asyncHandler(async (req, res) => {
  const claim = await GuaranteeService.getClaim(req.params.id, req.user, isAdminUser(req.user));
  return res.json({ success: true, data: { claim } });
}));

router.post('/claims/:id/respond', requireAuth, asyncHandler(async (req, res) => {
  const claim = await GuaranteeService.respond(req.params.id, req.user, isAdminUser(req.user), req.body || {});
  return res.json({ success: true, message: 'Response recorded', data: { claim } });
}));

router.post('/claims/:id/withdraw', requireAuth, asyncHandler(async (req, res) => {
  const claim = await GuaranteeService.withdraw(req.params.id, req.user);
  return res.json({ success: true, message: 'Claim withdrawn', data: { claim } });
}));

/* Admin */
router.get('/admin/dashboard', requireAdmin, asyncHandler(async (req, res) => {
  const dashboard = await GuaranteeService.adminDashboard({
    ledgerLimit: Number.parseInt(req.query.ledger_limit as string, 10) || 100,
  });
  return res.json({ success: true, data: { dashboard, ...dashboard } });
}));

router.post('/admin/claims/:id/review', requireAdmin, asyncHandler(async (req, res) => {
  const claim = await GuaranteeService.review(req.params.id, req.user.uid);
  return res.json({ success: true, message: 'Claim under review', data: { claim } });
}));

router.post('/admin/claims/:id/decide', requireAdmin, asyncHandler(async (req, res) => {
  const claim = await GuaranteeService.decide(req.params.id, req.user.uid, req.body || {});
  return res.json({ success: true, message: 'Claim decision recorded', data: { claim } });
}));

router.post('/admin/claims/:id/payout', requireAdmin, asyncHandler(async (req, res) => {
  const claim = await GuaranteeService.recordPayout(req.params.id, req.user.uid, req.body || {});
  return res.json({ success: true, message: 'Claim payout recorded', data: { claim } });
}));

router.post('/admin/adjust', requireAdmin, asyncHandler(async (req, res) => {
  const result = await GuaranteeService.adjustFund(req.user.uid, req.body || {});
  return res.json({ success: true, message: 'Fund adjustment recorded', data: result });
}));

export default router;
