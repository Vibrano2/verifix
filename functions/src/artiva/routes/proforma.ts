/** Ported from Artiva backend routes/proforma.js (contract preserved). */
import express from 'express';
const router = express.Router();
import { fb } from '../db';
import { requireAuth } from '../auth';
import { uploadDocument, removeUpload } from '../upload';
import { ProformaService } from '../services/proforma';
import { ApiError, asyncHandler } from '../errors';
import { proformaView, isAdminUser } from '../helpers';

const now = () => fb.FieldValue.serverTimestamp();

/** Invoice upload: assigned artisan only, private storage, random name. */
router.post('/upload/:jobId', requireAuth, uploadDocument('proforma'), asyncHandler(async (req, res) => {
  const { jobId } = req.params;
  try {
    const jobSnap = await fb.db.collection('jobs').doc(jobId).get();
    if (!jobSnap.exists) throw new ApiError(404, 'Job not found', 'JOB_NOT_FOUND');
    const job = jobSnap.data();
    if (job.artisanId !== req.user.uid && !isAdminUser(req.user)) {
      throw new ApiError(403, 'Only the assigned artisan can upload proforma documents for this job.', 'PERMISSION_DENIED');
    }
    await fb.db.collection('uploads').add({
      path: req.uploadPath, uid: req.user.uid, jobId, kind: 'proforma-invoice', createdAt: now(),
    });
    return res.status(201).json({ success: true, data: { path: req.uploadPath } });
  } catch (err: any) {
    removeUpload(req.uploadPath);
    throw err;
  }
}));

router.post('/submit', requireAuth, asyncHandler(async (req, res) => {
  const created = await ProformaService.submit({
    artisanUid: req.user.uid, isAdmin: isAdminUser(req.user), body: req.body || {},
  });
  const view = proformaView(created.id, created);
  return res.status(201).json({
    success: true, message: 'Proforma invoice submitted for admin verification',
    data: { invoice: view, ...view },
  });
}));

/** Participants or admin only — supplier details are not public. */
router.get('/job/:jobId', requireAuth, asyncHandler(async (req, res) => {
  const { jobId } = req.params;
  const jobSnap = await fb.db.collection('jobs').doc(jobId).get();
  if (!jobSnap.exists) throw new ApiError(404, 'Job not found', 'JOB_NOT_FOUND');
  const job = jobSnap.data();
  if (job.clientId !== req.user.uid && job.artisanId !== req.user.uid && !isAdminUser(req.user)) {
    throw new ApiError(403, 'You are not a participant in this job.', 'PERMISSION_DENIED');
  }
  const snap = await fb.db.collection('proformas').where('jobId', '==', jobId).get();
  const invoices = snap.docs.map((d: any) => proformaView(d.id, d.data()));
  return res.json({ success: true, count: invoices.length, data: { invoices } });
}));

export default router;
