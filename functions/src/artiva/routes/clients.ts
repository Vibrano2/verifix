/** Ported from Artiva backend routes/clients.js (contract preserved). */
import express from 'express';
const router = express.Router();
import { requireAuth } from '../auth';
import { EarningsService } from '../services/earnings';
import { asyncHandler } from '../errors';

/** Client's own payment history (newest first, paginated). */
router.get('/me/payments', requireAuth, asyncHandler(async (req, res) => {
  const data = await EarningsService.clientPayments(req.user.uid, req.query);
  return res.json({ success: true, data });
}));

/** Printable receipt payload for one of the client's own jobs. */
router.get('/me/payments/:jobId/receipt', requireAuth, asyncHandler(async (req, res) => {
  const receipt = await EarningsService.clientReceipt(req.user.uid, req.params.jobId);
  return res.json({ success: true, data: { receipt } });
}));

export default router;
