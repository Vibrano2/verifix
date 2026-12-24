/** Ported from Artiva backend routes/wallet.js (contract preserved). */
import express from 'express';
const router = express.Router();
import { requireAuth } from '../auth';
import { WalletService } from '../services/wallet';
import { EscrowService } from '../services/escrow';
import { ApiError, asyncHandler } from '../errors';

/** Own wallet: derived balance (available/reserved), lots, expiry. */
router.get('/me', requireAuth, asyncHandler(async (req, res) => {
  const wallet = await WalletService.getWallet(req.user.uid);
  return res.json({ success: true, data: wallet });
}));

/** Own wallet ledger history, newest first. */
router.get('/me/history', requireAuth, asyncHandler(async (req, res) => {
  const history = await WalletService.getHistory(req.user.uid, req.query);
  return res.json({ success: true, data: history });
}));

/**
 * Checkout preview: validate a promo code and/or wallet amount against a
 * payable job and return the exact breakdown. Claims nothing — the promo
 * hold and wallet reservation happen at payment initialization.
 * Body: { job_id|match_id, promo_code?, wallet_amount_kobo?, use_wallet? }
 */
router.post('/checkout-preview', requireAuth, asyncHandler(async (req, res) => {
  const matchId = req.body.match_id || req.body.matchId;
  const jobId = req.body.job_id || req.body.jobId;
  if (!matchId && !jobId) throw new ApiError(400, 'job_id or match_id is required');
  const preview = await EscrowService.previewCheckout({
    matchId,
    jobId,
    clientUid: req.user.uid,
    promoCode: req.body.promo_code || req.body.promoCode || null,
    walletAmountKobo: req.body.wallet_amount_kobo ?? req.body.walletAmountKobo ?? null,
    useWallet: Boolean(req.body.use_wallet ?? req.body.useWallet),
  });
  return res.json({ success: true, data: preview });
}));

export default router;
