/** Ported from Artiva backend routes/payments.js (contract preserved). */
import express from 'express';
const router = express.Router();
import { fb } from '../db';
import { requireAuth, requireAdmin } from '../auth';
import { EscrowService } from '../services/escrow';
import { PaystackService } from '../services/paystack';
import { ApiError, asyncHandler } from '../errors';
import { Logger } from '../logger';
import { isAdminUser } from '../helpers';
import * as ArtivaPro from '../services/artivaPro';
import * as Materials from '../services/materials';

/** Frontend sends { match_id }; response fields are top-level per paymentService. */
router.post('/initialize', requireAuth, asyncHandler(async (req, res) => {
  const matchId = req.body.match_id || req.body.matchId;
  const jobId = req.body.job_id || req.body.jobId;
  if (!matchId && !jobId) throw new ApiError(400, 'match_id is required');
  let email = req.body.email || req.user.email;
  if (!email) {
    const userSnap = await fb.db.collection('users').doc(req.user.uid).get();
    email = userSnap.exists ? userSnap.data().email : null;
  }
  const result = await EscrowService.initializeEscrow({
    matchId, jobId, clientUid: req.user.uid, email,
    promoCode: req.body.promo_code || req.body.promoCode || null,
    walletAmountKobo: req.body.wallet_amount_kobo ?? req.body.walletAmountKobo ?? null,
    useWallet: Boolean(req.body.use_wallet ?? req.body.useWallet),
  });
  return res.json({
    success: true,
    message: result.funded
      ? 'Payment funded from wallet/promo and held in escrow'
      : 'Payment initialized successfully',
    authorization_url: result.authorization_url,
    access_code: result.access_code,
    reference: result.reference,
    transaction_id: result.transaction_id,
    funded: Boolean(result.funded),
    escrow_status: result.escrow_status || null,
    breakdown: result.breakdown,
    data: result,
  });
}));

router.get('/banks', requireAuth, asyncHandler(async (req, res) => {
  const banks = await PaystackService.listBanks();
  return res.json({ success: true, data: { banks } });
}));

router.post('/resolve-account', requireAuth, asyncHandler(async (req, res) => {
  const accountNumber = String(req.body.account_number || req.body.accountNumber || '').trim();
  const bankCode = String(req.body.bank_code || req.body.bankCode || '').trim();
  if (!/^\d{10}$/.test(accountNumber)) throw new ApiError(400, 'account_number must be 10 digits');
  if (!bankCode) throw new ApiError(400, 'bank_code is required');
  const resolved = await PaystackService.resolveAccount({ accountNumber, bankCode });
  return res.json({
    success: true,
    data: { account_name: resolved.account_name, account_number: resolved.account_number, bank_id: resolved.bank_id ?? null },
  });
}));

/** Ownership-checked verify: only the paying client, assigned artisan, or admin. */
router.get('/verify/:reference', requireAuth, asyncHandler(async (req, res) => {
  const { reference } = req.params;
  const paySnap = await fb.db.collection('payments').doc(reference).get();
  if (!paySnap.exists) throw new ApiError(404, 'Payment reference not found', 'PAYMENT_NOT_FOUND');
  const payment = paySnap.data();
  if (payment.clientId !== req.user.uid && payment.artisanId !== req.user.uid && !isAdminUser(req.user)) {
    throw new ApiError(403, 'You do not have access to this payment.', 'PERMISSION_DENIED');
  }
  const funding = EscrowService.fundingOf(payment);
  if (funding.cashDueKobo === 0) {
    // Wallet/promo-funded checkout: no Paystack transaction exists.
    const marked = await EscrowService.confirmZeroCashCheckout(reference);
    return res.json({
      success: true, message: 'Transaction verified',
      data: {
        status: 'success',
        reference,
        amount: 0,
        currency: 'NGN',
        escrow_status: marked.escrowStatus, escrowStatus: marked.escrowStatus,
        job_id: payment.jobId,
        funding_source: payment.fundingSource || 'wallet',
        wallet_applied_kobo: funding.walletAppliedKobo,
        promo_discount_kobo: funding.promoDiscountKobo,
      },
    });
  }
  const paystackData = await PaystackService.verifyTransaction(reference);
  let escrowStatus = payment.escrowStatus;
  if (paystackData.status === 'success') {
    const marked = await EscrowService.markPaymentPaid(reference, paystackData);
    escrowStatus = marked.escrowStatus;
  }
  return res.json({
    success: true, message: 'Transaction verified',
    data: {
      status: paystackData.status,
      reference: paystackData.reference,
      amount: paystackData.amount / 100,
      currency: paystackData.currency,
      escrow_status: escrowStatus, escrowStatus,
      job_id: payment.jobId,
    },
  });
}));

router.post('/release', requireAuth, asyncHandler(async (req, res) => {
  const jobId = req.body.job_id || req.body.jobId;
  if (!jobId) throw new ApiError(400, 'job_id is required');
  const result = await EscrowService.releaseEscrowPayout(jobId, { uid: req.user.uid, isAdmin: isAdminUser(req.user) });
  return res.json({ success: true, data: result, ...result });
}));

router.post('/refund', requireAdmin, asyncHandler(async (req, res) => {
  const jobId = req.body.job_id || req.body.jobId;
  if (!jobId) throw new ApiError(400, 'job_id is required');
  const result = await EscrowService.refundPayment(jobId, req.body.reason || 'admin_discretion');
  return res.json({ success: true, data: result, ...result });
}));

/** Webhook signature is ALWAYS verified (fail closed without the secret). */
router.post('/webhook', asyncHandler(async (req, res) => {
  const signature = req.headers['x-paystack-signature'];
  const rawBody = req.rawBody || Buffer.from(JSON.stringify(req.body || {}));
  if (!PaystackService.verifyWebhookSignature(rawBody, signature)) {
    Logger.warn('Invalid Paystack webhook signature rejected');
    return res.status(401).json({ success: false, error: 'Invalid signature' });
  }
  const event = req.body;
  // Artiva Pro events share this canonical Paystack webhook: Pro charges
  // (artiva_pro_* references / metadata) and subscription lifecycle events
  // are applied by the Pro service, never as escrow payments.
  try {
    const proResult = await ArtivaPro.handleWebhookEvent(event, rawBody);
    if (proResult.handled) {
      return res.status(200).json({
        received: true, processed: proResult.processed !== false, ...proResult,
      });
    }
  } catch (err: any) {
    Logger.error(`Webhook ${event?.event} (Pro) not applied: ${err.message}`);
    return res.status(200).json({ received: true, processed: false, error: err.code || 'PROCESSING_ERROR' });
  }
  // Materials orders share this webhook: materials_* references fund the
  // separate materials escrow, never the job escrow.
  try {
    const materialsResult = await Materials.handleWebhookEvent(event);
    if (materialsResult.handled) {
      return res.status(200).json({
        received: true, processed: materialsResult.processed !== false, ...materialsResult,
      });
    }
  } catch (err: any) {
    Logger.error(`Webhook ${event?.event} (materials) not applied: ${err.message}`);
    return res.status(200).json({ received: true, processed: false, error: err.code || 'PROCESSING_ERROR' });
  }
  if (event?.event === 'charge.success' && event.data?.reference) {
    try {
      await EscrowService.markPaymentPaid(event.data.reference, event.data);
    } catch (err: any) {
      // Ack so Paystack stops retrying; the payment was NOT marked paid.
      Logger.error(`Webhook charge.success not applied for ${event.data.reference}: ${err.message}`);
      return res.status(200).json({ received: true, processed: false, error: err.code || 'PROCESSING_ERROR' });
    }
  }
  return res.status(200).json({ received: true, processed: true });
}));

export default router;
