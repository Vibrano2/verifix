/** Ported from Artiva backend routes/promos.js (contract preserved). */
import express from 'express';
const router = express.Router();
import { requireAuth } from '../auth';
import { EscrowService } from '../services/escrow';
import { ApiError, asyncHandler } from '../errors';

/**
 * Validate a promo code for checkout preview. Claims nothing; redemption is
 * claimed transactionally when payment confirms.
 * Body: { job_id|match_id, promo_code, wallet_amount_kobo?, use_wallet? }
 */
router.post('/validate', requireAuth, asyncHandler(async (req, res) => {
  const matchId = req.body.match_id || req.body.matchId;
  const jobId = req.body.job_id || req.body.jobId;
  const promoCode = req.body.promo_code || req.body.promoCode || req.body.code;
  if (!matchId && !jobId) throw new ApiError(400, 'job_id or match_id is required');
  if (!promoCode) throw new ApiError(400, 'promo_code is required');
  const preview = await EscrowService.previewCheckout({
    matchId,
    jobId,
    clientUid: req.user.uid,
    promoCode,
    walletAmountKobo: req.body.wallet_amount_kobo ?? req.body.walletAmountKobo ?? null,
    useWallet: Boolean(req.body.use_wallet ?? req.body.useWallet),
  });
  return res.json({
    success: true,
    data: {
      valid: true,
      promo: preview.promo,
      breakdown: preview.breakdown,
      wallet: preview.wallet,
      cash_due_kobo: preview.cash_due_kobo,
      cash_due_naira: preview.cash_due_naira,
    },
  });
}));

export default router;
