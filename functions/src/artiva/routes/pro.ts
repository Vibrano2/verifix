/** Ported from Artiva backend routes/pro.js (contract preserved). */
import express from 'express';
const router = express.Router();
import { requireAuth } from '../auth';
import * as ArtivaPro from '../services/artivaPro';
import { PaystackService } from '../services/paystack';
import { asyncHandler } from '../errors';
import { Logger } from '../logger';

/**
 * Artiva Pro (docs/ARTIVA_PRO.md). The state endpoint always answers —
 * including when Pro is not configured yet — so the UI can show honest
 * "not yet available" copy instead of a subscribe button that fails.
 * Mount at /api/pro (index.ts hook).
 */
router.get('/state', requireAuth, asyncHandler(async (req, res) => {
  const data = await ArtivaPro.getState(req.user.uid);
  return res.json({ success: true, data });
}));

router.post('/checkout', requireAuth, asyncHandler(async (req, res) => {
  const result = await ArtivaPro.initializeCheckout(req.user.uid, {
    email: req.body?.email || req.user.email,
  });
  return res.json({
    success: true,
    message: 'Artiva Pro checkout initialized',
    authorization_url: result.authorization_url,
    access_code: result.access_code,
    reference: result.reference,
    data: result,
  });
}));

/** Own-only verify: only the artisan who started the checkout. */
router.get('/verify/:reference', requireAuth, asyncHandler(async (req, res) => {
  const result = await ArtivaPro.verifyCheckout(req.user.uid, req.params.reference);
  return res.json({ success: true, message: 'Artiva Pro payment checked', data: result });
}));

router.post('/cancel', requireAuth, asyncHandler(async (req, res) => {
  const result = await ArtivaPro.cancelSubscription(req.user.uid, {
    reason: req.body?.reason || null,
  });
  return res.json({
    success: true,
    message: result.already_cancelled
      ? 'Artiva Pro is already set to end at the period end.'
      : 'Artiva Pro will end at the period end. Benefits continue until then.',
    data: result,
  });
}));

/** Detailed profile analytics: Pro entitlement, own profile only. */
router.get('/profile-analytics', requireAuth, asyncHandler(async (req, res) => {
  const data = await ArtivaPro.profileAnalytics(req.user.uid, req.query);
  return res.json({ success: true, data });
}));

/**
 * Pro webhook alias. The canonical Paystack webhook is
 * POST /api/payments/webhook, which also routes Pro events here; this
 * alias exists so Pro can be pointed at its own URL if ever needed.
 * Signature is ALWAYS verified (fail closed without the secret).
 */
router.post('/webhook', asyncHandler(async (req, res) => {
  const signature = req.headers['x-paystack-signature'];
  const rawBody = req.rawBody || Buffer.from(JSON.stringify(req.body || {}));
  if (!PaystackService.verifyWebhookSignature(rawBody, signature)) {
    Logger.warn('Invalid Paystack webhook signature rejected (Pro)');
    return res.status(401).json({ success: false, error: 'Invalid signature' });
  }
  try {
    const result = await ArtivaPro.handleWebhookEvent(req.body, rawBody);
    return res.status(200).json({ received: true, processed: result.processed !== false, ...result });
  } catch (err: any) {
    Logger.error(`Pro webhook ${req.body?.event} not applied: ${err.message}`);
    return res.status(200).json({ received: true, processed: false, error: err.code || 'PROCESSING_ERROR' });
  }
}));

export default router;
