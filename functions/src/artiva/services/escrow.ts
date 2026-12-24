/** Escrow ported from Artiva backend services/escrow. */
import * as crypto from 'crypto';
import { fb, DocData } from '../db';
import { PaystackService } from './paystack';
import { ApiError } from '../errors';
import { Logger } from '../logger';
import { round2, analytics } from '../helpers';
import * as NotificationService from './notifications';
import { WalletService, withLocks, walletLockKey } from './wallet';
import { PromoService, promoLockKey } from './promos';
import * as ArtivaPro from './artivaPro';
import { GuaranteeService } from './guarantee';

/**
 * Funding model (promo + wallet):
 * - Gross escrow obligation is jobValue + ₦500 fee + guarantee levy when
 *   the guarantee fund is enabled (`amount`, legacy naira field; levy is 0
 *   and no line exists while GUARANTEE_LEVY_PERCENT is unset/0). Artisan
 *   payout math is unchanged by funding source or by the levy.
 * - Client funds it with cash (Paystack) + wallet credits + a platform-funded
 *   promo discount: cashDue = gross − promoDiscount − walletApplied >= 0.
 * - Wallet funds are reserved at checkout init and debited only when payment
 *   confirms; promo holds count toward limits at init and redemption is
 *   claimed in the same transaction that marks payment HELD.
 * - Zero-cash checkouts (wallet and/or promo cover everything) fund escrow
 *   directly with no Paystack charge.
 * - Refunds return what the client actually paid: cash via Paystack, wallet
 *   portion re-credited to wallet, promo portion extinguished.
 */

const PLATFORM_MATCH_FEE = 500; // ₦500 flat platform fee (preserved)
const COMMISSION_RATE = 0.10;   // 10% of job value for Free artisans (preserved)
// Artiva Pro artisans pay a lower commission (default 7%, env
// ARTIVA_PRO_COMMISSION_PERCENT) while Pro is active/in grace. The rate
// that applies to a job is SNAPSHOTTED onto the payment at payment
// confirmation (commissionPercent/commissionPlan), so later plan changes
// never alter held or settled jobs. See docs/ARTIVA_PRO.md.
const HELD_STATES = ['HELD', 'DISBURSED_PARTIAL']; // legacy partial-disbursement marker counts as held

const now = () => fb.FieldValue.serverTimestamp();
const jobValueOf = (job: DocData): number => Number(job.locked_job_value ?? job.budget ?? job.job_value ?? 0);

export const EscrowService: Record<string, any> = {
  PLATFORM_MATCH_FEE,
  COMMISSION_RATE,
  HELD_STATES,

  calculateBreakdown(jobValue: any, { promoDiscountKobo = 0, walletAppliedKobo = 0, commissionPercent = null, guarantee = null }: any = {}) {
    const value = round2(jobValue);
    const percent = commissionPercent === null || commissionPercent === undefined
      ? ArtivaPro.FREE_COMMISSION_PERCENT
      : Number(commissionPercent);
    const jobValueKoboExact = Math.round(value * 100);
    const commissionKoboExact = Math.round((jobValueKoboExact * percent) / 100);
    const commission = commissionKoboExact / 100;
    // Guarantee levy snapshot (client line item; 0 while the fund is off).
    const guaranteeLevyKobo = Math.max(Math.round(Number(guarantee?.guaranteeLevyKobo) || 0), 0);
    const total = round2(value + PLATFORM_MATCH_FEE + guaranteeLevyKobo / 100);
    const grossTotalKobo = Math.round(total * 100);
    const promo = Math.min(Math.max(Math.round(promoDiscountKobo) || 0, 0), grossTotalKobo);
    const wallet = Math.min(Math.max(Math.round(walletAppliedKobo) || 0, 0), grossTotalKobo - promo);
    const cashDueKobo = grossTotalKobo - promo - wallet;
    return {
      jobValue: value,
      jobValueKobo: Math.round(value * 100),
      platformFee: PLATFORM_MATCH_FEE,
      platformFeeKobo: PLATFORM_MATCH_FEE * 100,
      guaranteeActive: guaranteeLevyKobo > 0,
      guaranteeLevy: round2(guaranteeLevyKobo / 100),
      guaranteeLevyKobo,
      guaranteeLevyPercent: guaranteeLevyKobo > 0 ? Number(guarantee?.guaranteeLevyPercent || 0) : 0,
      guaranteeCapKobo: guaranteeLevyKobo > 0 ? Math.max(Number(guarantee?.guaranteeCapKobo || 0), 0) : 0,
      guaranteeWindowDays: guaranteeLevyKobo > 0 ? Math.max(Number(guarantee?.guaranteeWindowDays || 0), 0) : 0,
      total,
      totalInKobo: grossTotalKobo,
      grossTotalKobo,
      promoDiscountKobo: promo,
      promoDiscount: round2(promo / 100),
      walletAppliedKobo: wallet,
      walletApplied: round2(wallet / 100),
      cashDueKobo,
      cashDue: round2(cashDueKobo / 100),
      commission,
      commissionKobo: commissionKoboExact,
      commissionPercent: percent,
      commissionRate: percent / 100,
      artisanLabor: (jobValueKoboExact - commissionKoboExact) / 100,
      artisanLaborKobo: jobValueKoboExact - commissionKoboExact,
    };
  },

  /**
   * Breakdown from a stored payment's commission snapshot. Held/settled
   * jobs always settle at the rate frozen at payment confirmation, even
   * if the artisan has since upgraded, downgraded or been revoked.
   * Legacy payments without a snapshot keep the stored commission, else
   * the Free 10% they were created under.
   */
  breakdownForPayment(payment: DocData) {
    const jobValue = Number(payment.jobValue || 0);
    let percent = payment.commissionPercent ?? payment.breakdown?.commissionPercent;
    if (percent === undefined || percent === null) {
      const storedCommission = payment.commission ?? payment.breakdown?.commission;
      percent = jobValue > 0 && storedCommission !== undefined && storedCommission !== null
        ? Math.round(((Number(storedCommission) / jobValue) * 100) * 10000) / 10000
        : ArtivaPro.FREE_COMMISSION_PERCENT;
    }
    const breakdown = this.calculateBreakdown(jobValue, {
      commissionPercent: percent,
      guarantee: GuaranteeService.snapshotOfPayment(payment),
    });
    return {
      ...breakdown,
      commissionPlan: payment.commissionPlan || payment.breakdown?.commissionPlan
        || (percent < ArtivaPro.FREE_COMMISSION_PERCENT ? 'pro' : 'free'),
    };
  },

  /** Funding fields of a stored payment, with legacy fallbacks (all cash). */
  fundingOf(payment: DocData) {
    const grossTotalKobo = Number(payment.grossTotalKobo)
      || Math.round(Number(payment.amount || 0) * 100);
    const promoDiscountKobo = Math.max(Number(payment.promoDiscountKobo || 0), 0);
    const walletAppliedKobo = Math.max(Number(payment.walletAppliedKobo || 0), 0);
    const cashDueKobo = payment.cashDueKobo === undefined || payment.cashDueKobo === null
      ? Math.max(grossTotalKobo - promoDiscountKobo - walletAppliedKobo, 0)
      : Number(payment.cashDueKobo);
    const guaranteeLevyKobo = Math.max(Number(payment.guaranteeLevyKobo || 0), 0);
    return { grossTotalKobo, promoDiscountKobo, walletAppliedKobo, cashDueKobo, guaranteeLevyKobo };
  },

  /**
   * How a client-bound amount splits across funding sources.
   * - refund outcome: entitlement is gross − disbursed − promo (promo
   *   extinguished first), then wallet re-credit, then cash.
   * - split outcome: client share is unchanged by promo (platform absorbs
   *   the discount); wallet portion is re-credited first, rest cash.
   */
  refundAllocation(payment: DocData, { outcome = 'refund', clientAmountKobo = null, disbursedKobo = 0, guaranteeLevyRetainedKobo = 0 }: any = {}) {
    const funding = this.fundingOf(payment);
    // Full refund returns the guarantee levy too, unless a claim was made
    // (caller passes the retained levy; it then stays in the fund). Split
    // keeps the levy in the fund: the job completes and stays claimable.
    const retainedKobo = Math.min(
      Math.max(Number(guaranteeLevyRetainedKobo) || 0, 0), funding.guaranteeLevyKobo,
    );
    const entitlementKobo = outcome === 'split'
      ? Math.max(Number(clientAmountKobo || 0), 0)
      : Math.max(funding.grossTotalKobo - disbursedKobo - funding.promoDiscountKobo - retainedKobo, 0);
    const walletRefundKobo = Math.min(funding.walletAppliedKobo, entitlementKobo);
    const cashRefundKobo = entitlementKobo - walletRefundKobo;
    return {
      entitlementKobo,
      walletRefundKobo,
      cashRefundKobo,
      promoExtinguishedKobo: outcome === 'split' ? 0 : funding.promoDiscountKobo,
      guaranteeLevyKobo: funding.guaranteeLevyKobo,
      guaranteeLevyRetainedKobo: outcome === 'split' ? funding.guaranteeLevyKobo : retainedKobo,
      guaranteeLevyRefundedKobo: outcome === 'split' ? 0 : funding.guaranteeLevyKobo - retainedKobo,
    };
  },

  /** Load + authorize a payable job/match for checkout (preview or init). */
  async _loadPayableJob({ matchId, jobId, clientUid }: any) {
    let match = null;
    if (matchId) {
      const matchSnap = await fb.db.collection('matches').doc(matchId).get();
      if (!matchSnap.exists) throw new ApiError(404, 'Match not found. Select an artisan first.', 'MATCH_NOT_FOUND');
      match = matchSnap.data();
      jobId = match.jobId;
      if (match.clientId !== clientUid) throw new ApiError(403, 'This match belongs to another client.', 'PERMISSION_DENIED');
      if (match.status !== 'accepted') throw new ApiError(409, 'Select this artisan before paying.', 'MATCH_NOT_ACCEPTED');
    }
    if (!jobId) throw new ApiError(400, 'match_id is required', 'MATCH_REQUIRED');
    const jobRef = fb.db.collection('jobs').doc(jobId);
    const jobSnap = await jobRef.get();
    if (!jobSnap.exists) throw new ApiError(404, 'Job not found', 'JOB_NOT_FOUND');
    const job = jobSnap.data();
    if (job.clientId !== clientUid) throw new ApiError(403, 'Only the job owner can pay for this job.', 'PERMISSION_DENIED');
    if (!job.artisanId) throw new ApiError(409, 'Select an artisan before paying.', 'NO_ARTISAN_SELECTED');
    if (match && match.artisanId !== job.artisanId) throw new ApiError(409, 'The selected artisan has changed. Re-select before paying.', 'MATCH_STALE');
    if (['completed', 'refunded', 'cancelled'].includes(job.status)) {
      throw new ApiError(409, `Job is ${job.status} and cannot be paid.`, 'JOB_NOT_PAYABLE');
    }
    if (job.status !== 'matched') throw new ApiError(409, `Job in status '${job.status}' cannot be paid.`, 'JOB_NOT_PAYABLE');
    const escrow = job.escrowStatus || 'unfunded';
    if (!['unfunded', 'pending'].includes(escrow)) {
      throw new ApiError(409, `Escrow is ${escrow}; this job cannot be paid again.`, 'JOB_NOT_PAYABLE');
    }
    const jobValue = jobValueOf(job);
    if (!Number.isFinite(jobValue) || jobValue <= 0) throw new ApiError(400, 'A valid agreed price is required for checkout.', 'INVALID_AMOUNT');
    return { match, jobId, jobRef, job, jobValue };
  },

  /**
   * Checkout preview: promo validation + wallet balance + exact breakdown.
   * Claims nothing (no hold, no reservation).
   */
  async previewCheckout({ matchId, jobId, clientUid, promoCode, walletAmountKobo, useWallet }: any) {
    const { jobId: resolvedJobId, job, jobValue } = await this._loadPayableJob({ matchId, jobId, clientUid });
    // Provisional: the binding rate is snapshotted at payment confirmation.
    const terms = await ArtivaPro.commissionForArtisan(job.artisanId);
    const guarantee = GuaranteeService.snapshotFor(Math.round(jobValue * 100));
    const base = this.calculateBreakdown(jobValue, { commissionPercent: terms.commissionPercent, guarantee });
    let promo = null;
    let promoDiscountKobo = 0;
    if (promoCode) {
      const preview = await PromoService.previewPromo({
        code: promoCode, uid: clientUid, jobId: resolvedJobId,
        jobValueKobo: base.jobValueKobo, grossTotalKobo: base.grossTotalKobo,
        trade: job.trade || job.trade_needed,
      });
      promo = { code: preview.code, discount_kobo: preview.discountKobo, discount_naira: round2(preview.discountKobo / 100) };
      promoDiscountKobo = preview.discountKobo;
    }
    const wallet = await WalletService.getWallet(clientUid);
    const dueAfterPromo = base.grossTotalKobo - promoDiscountKobo;
    let walletAppliedKobo = 0;
    if (walletAmountKobo !== undefined && walletAmountKobo !== null) {
      if (!Number.isInteger(Number(walletAmountKobo)) || Number(walletAmountKobo) < 0) {
        throw new ApiError(400, 'wallet_amount_kobo must be a non-negative integer.', 'INVALID_AMOUNT');
      }
      walletAppliedKobo = Number(walletAmountKobo);
      if (walletAppliedKobo > dueAfterPromo) {
        throw new ApiError(400, 'Wallet amount exceeds the amount due after promo.', 'WALLET_EXCEEDS_DUE', {
          due_after_promo_kobo: dueAfterPromo,
        });
      }
      if (walletAppliedKobo > wallet.available_kobo) {
        throw new ApiError(409, 'Insufficient wallet balance for the requested amount.', 'WALLET_INSUFFICIENT', {
          available_kobo: wallet.available_kobo, requested_kobo: walletAppliedKobo,
        });
      }
    } else if (useWallet) {
      walletAppliedKobo = Math.min(wallet.available_kobo, dueAfterPromo);
    }
    const breakdown = { ...this.calculateBreakdown(jobValue, { promoDiscountKobo, walletAppliedKobo, commissionPercent: terms.commissionPercent, guarantee }), commissionPlan: terms.plan };
    return {
      job_id: resolvedJobId,
      guarantee: GuaranteeService.publicState(),
      breakdown,
      promo,
      wallet: {
        available_kobo: wallet.available_kobo,
        available_naira: wallet.available_naira,
        applied_kobo: walletAppliedKobo,
        applied_naira: round2(walletAppliedKobo / 100),
        reserved_kobo: wallet.reserved_kobo,
        expiring_soon_kobo: wallet.expiring_soon_kobo,
        next_expiry_at: wallet.next_expiry_at,
      },
      cash_due_kobo: breakdown.cashDueKobo,
      cash_due_naira: breakdown.cashDue,
    };
  },

  /**
   * Initialize checkout for the owning client only, for a payable job
   * (artisan selected, not paid/completed/refunded/released).
   * Accepts the frontend's match_id or a jobId, an optional promo_code and
   * wallet_amount_kobo / use_wallet. Superseded checkouts release their
   * promo hold + wallet reservation. Zero-cash checkouts fund immediately.
   */
  async initializeEscrow({ matchId, jobId, clientUid, email, promoCode, walletAmountKobo, useWallet }: any) {
    return withLocks([walletLockKey(clientUid), promoCode ? promoLockKey(String(promoCode).trim().toUpperCase()) : null], async () => {
      const loaded = await this._loadPayableJob({ matchId, jobId, clientUid });
      jobId = loaded.jobId;
      const { jobRef, job, jobValue } = loaded;
      const terms = await ArtivaPro.commissionForArtisan(job.artisanId);
      // Levy snapshot is frozen here: it is part of the amount charged, so
      // confirmation must settle on exactly these terms even if env changes.
      const guarantee = GuaranteeService.snapshotFor(Math.round(jobValue * 100));
      const base = this.calculateBreakdown(jobValue, { commissionPercent: terms.commissionPercent, guarantee });

      // Validate promo + wallet before creating anything.
      let promoDiscountKobo = 0;
      let normalizedPromoCode = null;
      if (promoCode) {
        const preview = await PromoService.previewPromo({
          code: promoCode, uid: clientUid, jobId,
          jobValueKobo: base.jobValueKobo, grossTotalKobo: base.grossTotalKobo,
          trade: job.trade || job.trade_needed,
        });
        normalizedPromoCode = preview.code;
        promoDiscountKobo = preview.discountKobo;
      }
      const dueAfterPromo = base.grossTotalKobo - promoDiscountKobo;
      let walletAppliedKobo = 0;
      if (walletAmountKobo !== undefined && walletAmountKobo !== null) {
        if (!Number.isInteger(Number(walletAmountKobo)) || Number(walletAmountKobo) < 0) {
          throw new ApiError(400, 'wallet_amount_kobo must be a non-negative integer.', 'INVALID_AMOUNT');
        }
        walletAppliedKobo = Number(walletAmountKobo);
        if (walletAppliedKobo > dueAfterPromo) {
          throw new ApiError(400, 'Wallet amount exceeds the amount due after promo.', 'WALLET_EXCEEDS_DUE', {
            due_after_promo_kobo: dueAfterPromo,
          });
        }
      } else if (useWallet) {
        const wallet = await WalletService.getWallet(clientUid);
        walletAppliedKobo = Math.min(wallet.available_kobo, dueAfterPromo);
      }
      const breakdown = { ...this.calculateBreakdown(jobValue, { promoDiscountKobo, walletAppliedKobo, commissionPercent: terms.commissionPercent, guarantee }), commissionPlan: terms.plan };
      if (breakdown.cashDueKobo > 0
        && (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email))) {
        throw new ApiError(400, 'An email address is required for the payment receipt.', 'EMAIL_REQUIRED');
      }

      const reference = `artiva_${crypto.randomBytes(16).toString('hex')}`;
      const holdMinutes = WalletService.checkoutHoldMinutes();
      const checkoutExpiresAt = new Date(Date.now() + holdMinutes * 60 * 1000).toISOString();
      const fundingSource = breakdown.cashDueKobo > 0
        ? (walletAppliedKobo > 0 ? 'mixed' : 'paystack')
        : (walletAppliedKobo > 0 && promoDiscountKobo > 0 ? 'wallet_promo'
          : walletAppliedKobo > 0 ? 'wallet' : 'promo');

      // Supersede earlier unpaid checkouts; release their holds/reservations
      // so only the newest reference can fund and funds are never trapped.
      const prior = await fb.db.collection('payments').where('jobId', '==', jobId).get();
      const supersededRefs: string[] = [];
      const batch = fb.db.batch();
      prior.forEach((doc: any) => {
        if (doc.data().status === 'pending') {
          supersededRefs.push(doc.id);
          batch.update(doc.ref, { status: 'superseded', escrowStatus: 'superseded', updatedAt: now() });
        }
      });
      const payRef = fb.db.collection('payments').doc(reference);
      batch.set(payRef, {
        reference, jobId, matchId: matchId || null,
        clientId: clientUid, artisanId: job.artisanId,
        jobValue: breakdown.jobValue, platformFee: breakdown.platformFee,
        commission: breakdown.commission, artisanLabor: breakdown.artisanLabor,
        // Provisional until confirmation snapshots the binding rate.
        commissionPercent: breakdown.commissionPercent,
        commissionPlan: breakdown.commissionPlan,
        commissionSnapshotAt: null,
        // `amount` stays the gross escrow obligation (jobValue + fee +
        // guarantee levy when active) for legacy readers; cash actually
        // charged is cashDueKobo.
        amount: breakdown.total, currency: 'NGN',
        guaranteeActive: breakdown.guaranteeActive,
        guaranteeLevyKobo: breakdown.guaranteeLevyKobo,
        guaranteeLevyPercent: breakdown.guaranteeLevyPercent,
        guaranteeCapKobo: breakdown.guaranteeCapKobo,
        guaranteeWindowDays: breakdown.guaranteeWindowDays,
        guaranteeSnapshotAt: breakdown.guaranteeActive ? new Date().toISOString() : null,
        grossTotalKobo: breakdown.grossTotalKobo,
        promoCode: normalizedPromoCode,
        promoDiscountKobo,
        walletAppliedKobo,
        cashDueKobo: breakdown.cashDueKobo,
        cashPaidKobo: 0,
        fundingSource,
        checkoutExpiresAt,
        status: 'pending', escrowStatus: 'pending',
        proformaDisbursedTotal: 0, breakdown,
        createdAt: now(), updatedAt: now(),
      });
      batch.update(jobRef, { escrowStatus: 'pending', escrow_status: 'pending', paymentInitializationReference: reference, updatedAt: now() });
      await batch.commit();
      for (const ref of supersededRefs) {
        await WalletService.releaseReservation(ref, 'superseded').catch(() => {});
        await PromoService.releaseHold(ref, 'superseded').catch(() => {});
      }

      const failCheckout = async (err: any): Promise<never> => {
        await WalletService.releaseReservation(reference, 'checkout_failed').catch(() => {});
        await PromoService.releaseHold(reference, 'checkout_failed').catch(() => {});
        await Promise.all([
          payRef.update({ status: 'failed', escrowStatus: 'failed', updatedAt: now() }),
          jobRef.update({ escrowStatus: 'unfunded', escrow_status: 'unfunded', updatedAt: now() }),
        ]).catch(() => {});
        throw err;
      };

      try {
        if (normalizedPromoCode) {
          await PromoService.holdPromo({
            code: normalizedPromoCode, uid: clientUid, jobId, paymentReference: reference,
            jobValueKobo: base.jobValueKobo, grossTotalKobo: base.grossTotalKobo,
            trade: job.trade || job.trade_needed, holdMinutes,
          });
        }
        if (walletAppliedKobo > 0) {
          await WalletService.reserveForCheckout({
            uid: clientUid, amountKobo: walletAppliedKobo, paymentReference: reference, jobId,
          });
        }
      } catch (err: any) {
        return failCheckout(err);
      }

      if (breakdown.cashDueKobo === 0) {
        // Fully covered by wallet/promo: fund escrow now, no Paystack charge.
        try {
          const funded = await this._confirmFunded(reference, { cashPaidKobo: 0, paystackTransactionId: null });
          return {
            authorization_url: null,
            access_code: null,
            reference,
            transaction_id: reference,
            funded: true,
            escrow_status: funded.escrowStatus,
            breakdown,
          };
        } catch (err: any) {
          return failCheckout(err);
        }
      }

      let paystackData: any;
      try {
        const frontend = (process.env.FRONTEND_URL || '').replace(/\/$/, '');
        paystackData = await PaystackService.initializePayment({
          email,
          amountInKobo: breakdown.cashDueKobo,
          reference,
          metadata: { jobId, clientId: clientUid, artisanId: job.artisanId },
          callbackUrl: frontend ? `${frontend}/?reference=${reference}` : undefined,
        });
      } catch (err: any) {
        return failCheckout(err);
      }

      return {
        authorization_url: paystackData.authorization_url,
        access_code: paystackData.access_code,
        reference,
        transaction_id: reference,
        funded: false,
        breakdown,
      };
    });
  },

  /**
   * Atomically fund escrow: promo redemption claim + wallet debit +
   * payment/job HELD in one transaction. Idempotent on replay.
   */
  async _confirmFunded(reference: string, { cashPaidKobo, paystackTransactionId = null, validateCashKobo = null }: any) {
    const payRef = fb.db.collection('payments').doc(reference);
    let transitioned = false;
    let result: any = null;

    await fb.db.runTransaction(async (tx: any) => {
      const paySnap = await tx.get(payRef);
      if (!paySnap.exists) throw new ApiError(404, 'Payment reference not found', 'PAYMENT_NOT_FOUND');
      const payment = { reference, ...paySnap.data() };
      const funding = this.fundingOf(payment);
      if (validateCashKobo !== null && validateCashKobo !== funding.cashDueKobo) {
        throw new ApiError(400, 'Paid amount does not match the stored amount.', 'AMOUNT_MISMATCH');
      }
      if (payment.status === 'paid' && [...HELD_STATES, 'RELEASING', 'RELEASED', 'REFUNDING'].includes(payment.escrowStatus)) {
        result = payment; return; // idempotent replay, no state change
      }
      if (payment.status !== 'pending' || payment.escrowStatus !== 'pending') {
        throw new ApiError(409, `Payment is ${payment.status}/${payment.escrowStatus} and cannot be marked paid.`, 'PAYMENT_NOT_PAYABLE');
      }
      const jobRef = fb.db.collection('jobs').doc(payment.jobId);
      const jobSnap = await tx.get(jobRef);
      if (!jobSnap.exists) throw new ApiError(404, 'Job not found', 'JOB_NOT_FOUND');
      const job = jobSnap.data();
      if (['completed', 'refunded', 'cancelled'].includes(job.status) ||
          [...HELD_STATES, 'RELEASED', 'REFUNDED'].includes(job.escrowStatus)) {
        throw new ApiError(409, 'Job escrow is already settled; payment cannot be applied.', 'JOB_NOT_PAYABLE');
      }
      const promoClaim = await PromoService.loadClaimForTx(tx, payment);
      const walletReservation = funding.walletAppliedKobo > 0
        ? await WalletService.loadReservationForTx(tx, reference)
        : null;
      // Commission snapshot: the artisan's plan at THIS confirmation
      // moment freezes the rate for this job forever (release, dispute,
      // earnings and analytics all read the snapshot, never the live plan).
      const subSnap = payment.artisanId
        ? await tx.get(fb.db.collection('proSubscriptions').doc(payment.artisanId))
        : null;
      const terms = ArtivaPro.commissionTermsForSubscription(
        subSnap && subSnap.exists ? subSnap.data() : null,
      );
      const snapshot = {
        ...this.calculateBreakdown(payment.jobValue, {
          promoDiscountKobo: funding.promoDiscountKobo,
          walletAppliedKobo: funding.walletAppliedKobo,
          commissionPercent: terms.commissionPercent,
          guarantee: GuaranteeService.snapshotOfPayment(payment),
        }),
        commissionPlan: terms.plan,
      };
      if (funding.walletAppliedKobo > 0 && !walletReservation) {
        throw new ApiError(409, 'Wallet reservation is missing; this checkout cannot be funded from wallet.', 'WALLET_RESERVATION_MISSING');
      }
      // Claim/debit first: if either throws, nothing in this tx commits.
      PromoService.applyClaimInTx(tx, promoClaim, payment);
      WalletService.applyConfirmInTx(tx, walletReservation, reference);
      // Credit the guarantee levy to the fund ledger in the same tx
      // (deterministic entry id; replay cannot double-credit).
      GuaranteeService.applyLevyInTx(tx, { reference, ...payment });

      const noResponseDeadline = require('./scheduling').noResponseDeadlineFor(job);
      tx.update(payRef, {
        status: 'paid', escrowStatus: 'HELD',
        cashPaidKobo,
        paidAt: now(), updatedAt: now(),
        paystackTransactionId: paystackTransactionId || null,
        commission: snapshot.commission,
        commissionKobo: snapshot.commissionKobo,
        commissionPercent: snapshot.commissionPercent,
        commissionPlan: snapshot.commissionPlan,
        commissionSnapshotAt: now(),
        artisanLabor: snapshot.artisanLabor,
        breakdown: snapshot,
      });
      tx.update(jobRef, {
        escrowStatus: 'HELD', escrow_status: 'HELD', status: 'matched',
        paymentReference: reference, noResponseDeadline, updatedAt: now(),
        commissionPercent: snapshot.commissionPercent,
        commissionPlan: snapshot.commissionPlan,
        guaranteeLevyKobo: snapshot.guaranteeLevyKobo,
        guaranteeLevyPercent: snapshot.guaranteeLevyPercent,
        guaranteeCapKobo: snapshot.guaranteeCapKobo,
        guaranteeWindowDays: snapshot.guaranteeWindowDays,
      });
      transitioned = true;
      result = {
        ...payment, status: 'paid', escrowStatus: 'HELD', cashPaidKobo,
        commission: snapshot.commission, commissionPercent: snapshot.commissionPercent,
        commissionPlan: snapshot.commissionPlan, artisanLabor: snapshot.artisanLabor,
        breakdown: snapshot,
      };
    });

    if (transitioned) {
      const funding = this.fundingOf(result);
      await Promise.all([
        NotificationService.notifyUser({
          uid: result.clientId, event: 'payment_held_client', jobId: result.jobId,
          amount: result.amount, dedupeState: reference,
          message: `Payment of ₦${result.amount} is held in escrow for your job.`,
        }),
        NotificationService.notifyUser({
          uid: result.artisanId, event: 'payment_held_artisan', jobId: result.jobId,
          amount: result.amount, dedupeState: reference,
          message: `Payment of ₦${result.amount} is held in escrow. Please message the client to confirm the job.`,
        }),
      ]);
      await analytics('payment_success', result.clientId, {
        jobId: result.jobId, reference, amount: result.amount,
        cashPaidKobo: funding.cashDueKobo,
        walletAppliedKobo: funding.walletAppliedKobo,
        promoDiscountKobo: funding.promoDiscountKobo,
      });
      Logger.info(`Escrow HELD for job ${result.jobId}, ref ${reference} (cash ${funding.cashDueKobo}k, wallet ${funding.walletAppliedKobo}k, promo ${funding.promoDiscountKobo}k)`);
    }
    return result;
  },

  /** Confirm a zero-cash (wallet/promo-funded) checkout. Idempotent. */
  async confirmZeroCashCheckout(reference: string) {
    const paySnap = await fb.db.collection('payments').doc(reference).get();
    if (!paySnap.exists) throw new ApiError(404, 'Payment reference not found', 'PAYMENT_NOT_FOUND');
    const payment = paySnap.data();
    const funding = this.fundingOf(payment);
    if (funding.cashDueKobo > 0) {
      throw new ApiError(409, 'This checkout still requires a card payment.', 'CASH_DUE');
    }
    return withLocks(
      [walletLockKey(payment.clientId), payment.promoCode ? promoLockKey(payment.promoCode) : null],
      () => this._confirmFunded(reference, { cashPaidKobo: 0, validateCashKobo: 0 }),
    );
  },

  /**
   * Transactional, idempotent mark-paid. Validates cash amount (kobo —
   * gross minus promo minus wallet), currency and payable state; claims the
   * promo redemption and debits the wallet reservation in the same
   * transaction. A replay after refund/release can never resurrect payment.
   */
  async markPaymentPaid(reference: string, paystackTx: any) {
    if (!paystackTx || paystackTx.status !== 'success') {
      throw new ApiError(400, 'Paystack transaction is not successful.', 'PAYMENT_NOT_SUCCESSFUL');
    }
    if (paystackTx.currency !== 'NGN') throw new ApiError(400, `Unexpected currency ${paystackTx.currency}`, 'CURRENCY_MISMATCH');
    const paySnap = await fb.db.collection('payments').doc(reference).get();
    if (!paySnap.exists) throw new ApiError(404, 'Payment reference not found', 'PAYMENT_NOT_FOUND');
    const payment = paySnap.data();
    const paidKobo = Math.round(Number(paystackTx.amount));
    return withLocks(
      [walletLockKey(payment.clientId), payment.promoCode ? promoLockKey(payment.promoCode) : null],
      () => this._confirmFunded(reference, {
        cashPaidKobo: paidKobo,
        paystackTransactionId: paystackTx.id || null,
        validateCashKobo: paidKobo,
      }),
    );
  },

  /** Sum of proforma amounts already disbursed for a job (legacy fallback). */
  async proformaDisbursed(jobId: string, payment: DocData) {
    if (typeof payment.proformaDisbursedTotal === 'number') return round2(payment.proformaDisbursedTotal);
    const snap = await fb.db.collection('proformas').where('jobId', '==', jobId).get();
    let total = 0;
    snap.forEach((doc: any) => {
      const p = doc.data();
      if (p.payoutStatus === 'disbursed' || p.payoutStatus === 'confirmed') total += Number(p.total_amount || 0);
    });
    return round2(total);
  },

  /** Resolve (creating if needed) the artisan's Paystack recipient code. Honest errors only. */
  async artisanRecipientCode(artisanId: string) {
    const [privSnap, profSnap] = await Promise.all([
      fb.db.collection('privateArtisans').doc(artisanId).get(),
      fb.db.collection('artisanProfiles').doc(artisanId).get(),
    ]);
    const priv = privSnap.exists ? privSnap.data() : {};
    const prof = profSnap.exists ? profSnap.data() : {};
    const bank = priv.bankDetails || prof.bankDetails || {};
    if (bank.recipientCode) return bank.recipientCode;
    if (!bank.accountNumber || !bank.bankCode) {
      throw new ApiError(400, 'The artisan has no payout bank account registered.', 'NO_PAYOUT_ACCOUNT');
    }
    const resolved = await PaystackService.resolveAccount({ accountNumber: bank.accountNumber, bankCode: bank.bankCode });
    const recipient = await PaystackService.createTransferRecipient({
      name: resolved.account_name, accountNumber: bank.accountNumber, bankCode: bank.bankCode,
    });
    const updated = { ...bank, accountName: resolved.account_name, recipientCode: recipient.recipient_code, bankVerified: true };
    await fb.db.collection('privateArtisans').doc(artisanId).set({ bankDetails: updated, updatedAt: now() }, { merge: true });
    return recipient.recipient_code;
  },

  /**
   * Release escrow to the artisan: held − proforma disbursed − ₦500 fee − snapshotted commission (10% Free / Pro rate)
   * (= jobValue − commission − disbursed, existing logic). Transactional claim
   * HELD→RELEASING→RELEASED with a deterministic transfer reference: pays exactly once.
   * actor: { uid, isAdmin } — client owner or admin. Job must be completed, unless
   * opts.completeTransition (the /complete endpoint completing + releasing in one step).
   */

  /**
   * Resolve a job's payment reference, falling back to a jobId lookup for
   * legacy Verifix jobs that never stored paymentReference on the job.
   */
  async resolvePaymentReference(
    jobId: string, job: DocData
  ): Promise<{ docId: string; reference: string } | null> {
    if (job.paymentReference) {
      const snap = await fb.db.collection('payments').doc(job.paymentReference).get();
      if (snap.exists) return { docId: snap.id, reference: job.paymentReference };
    }
    const snap = await fb.db.collection('payments').where('jobId', '==', jobId).get();
    const docs = snap.docs.map((d: any) => ({ id: d.id, ...d.data() }));
    const held = docs.find((d: any) => HELD_STATES.includes(d.escrowStatus))
      || docs.find((d: any) => d.escrowStatus === 'RELEASED')
      || docs[0];
    return held ? { docId: held.id, reference: held.reference || held.id } : null;
  },

  async releaseEscrowPayout(jobId: string, actor: any, opts: any = {}) {
    const jobRef = fb.db.collection('jobs').doc(jobId);
    const jobSnap = await jobRef.get();
    if (!jobSnap.exists) throw new ApiError(404, 'Job not found', 'JOB_NOT_FOUND');
    const job = jobSnap.data();
    if (job.clientId !== actor.uid && !actor.isAdmin) {
      throw new ApiError(403, 'Only the client who booked the job (or an admin) can release escrow.', 'PERMISSION_DENIED');
    }
    const resolvedPayment = await this.resolvePaymentReference(jobId, job);
    if (!resolvedPayment) throw new ApiError(400, 'No payment found for this job.', 'NO_PAYMENT');
    job.paymentReference = resolvedPayment.reference;
    const payRef = fb.db.collection('payments').doc(resolvedPayment.docId);
    const paySnap0 = await payRef.get();
    if (!paySnap0.exists) throw new ApiError(404, 'Payment document not found', 'PAYMENT_NOT_FOUND');
    const disbursed = await this.proformaDisbursed(jobId, paySnap0.data());

    let claim: any = null;
    await fb.db.runTransaction(async (tx: any) => {
      const [jSnap, pSnap] = await Promise.all([tx.get(jobRef), tx.get(payRef)]);
      const j = jSnap.data(); const p = pSnap.data();
      if (j.openDisputeId) {
        throw new ApiError(409, 'Funds are frozen by an open dispute; only an admin dispute decision can move them.', 'DISPUTE_FROZEN');
      }
      if (p.escrowStatus === 'RELEASED') { claim = { alreadyReleased: true, payment: p }; return; }
      if (p.status !== 'paid' || !HELD_STATES.includes(p.escrowStatus)) {
        throw new ApiError(409, `Escrow is ${p.escrowStatus}; it cannot be released.`, 'ESCROW_NOT_HELD');
      }
      const completable = opts.completeTransition && ['matched', 'in_progress'].includes(j.status);
      if (j.status !== 'completed' && !completable) {
        throw new ApiError(409, `Job is ${j.status}; complete it before releasing escrow.`, 'JOB_NOT_COMPLETED');
      }
      const breakdown = this.breakdownForPayment(p);
      const artisanNetLabor = round2(breakdown.artisanLabor - disbursed);
      if (artisanNetLabor < 0) throw new ApiError(409, 'Proforma disbursements exceed the artisan payout.', 'DISBURSEMENT_EXCEEDS_ESCROW');
      const transferReference = `escrow_release_${jobId}`;
      tx.update(payRef, {
        escrowStatus: 'RELEASING', releaseTransferReference: transferReference,
        commission: breakdown.commission, artisanNetLabor, supplierDisbursements: disbursed,
        proformaDisbursedTotal: disbursed, updatedAt: now(),
      });
      claim = {
        payment: p, artisanNetLabor, commission: breakdown.commission, transferReference,
        commissionPercent: breakdown.commissionPercent, commissionPlan: breakdown.commissionPlan,
      };
    });

    if (claim.alreadyReleased) {
      return { success: true, alreadyReleased: true, escrowStatus: 'RELEASED', artisanNetLabor: claim.payment.artisanNetLabor ?? null, commission: claim.payment.commission ?? null };
    }

    try {
      let transfer = null;
      if (claim.artisanNetLabor > 0) {
        const recipientCode = await this.artisanRecipientCode(job.artisanId);
        transfer = await PaystackService.initiateTransfer({
          amountInKobo: Math.round(claim.artisanNetLabor * 100),
          recipientCode,
          reason: `Artiva escrow release for job ${jobId}`,
          reference: claim.transferReference,
        });
      }
      await fb.db.runTransaction(async (tx: any) => {
        const pSnap = await tx.get(payRef);
        if (pSnap.data().escrowStatus !== 'RELEASING') return;
        tx.update(payRef, { escrowStatus: 'RELEASED', releaseTransfer: transfer ? { status: transfer.status, transfer_code: transfer.transfer_code || null } : null, releasedAt: now(), updatedAt: now() });
        tx.update(jobRef, { escrowStatus: 'RELEASED', escrow_status: 'RELEASED', status: 'completed', completedAt: now(), updatedAt: now() });
      });
    } catch (err: any) {
      // Back to HELD so the release can be retried; surface the failure.
      await fb.db.runTransaction(async (tx: any) => {
        const pSnap = await tx.get(payRef);
        if (pSnap.data().escrowStatus === 'RELEASING') {
          tx.update(payRef, { escrowStatus: 'HELD', releaseError: err.message, updatedAt: now() });
        }
      }).catch(() => {});
      throw err instanceof ApiError ? err : new ApiError(502, `Escrow release failed: ${err.message}`, 'RELEASE_FAILED');
    }

    // Referral tracking: first released job qualifies the client's referral.
    await require('./referrals').maybeQualifyReferral(job.clientId, jobId).catch(() => {});
    // Job completion can promote the artisan's trust tier/badges.
    await require('./trust').recomputeQuietly(job.artisanId, 'job_completed');
    await NotificationService.notifyUser({
      uid: job.artisanId, event: 'payout_released', jobId,
      amount: claim.artisanNetLabor,
      message: `Escrow released: ₦${claim.artisanNetLabor} payout sent to your bank account.`,
    });
    Logger.info(`Escrow RELEASED for job ${jobId}: artisan ₦${claim.artisanNetLabor}, commission ₦${claim.commission}, disbursed ₦${disbursed}`);
    return { success: true, escrowStatus: 'RELEASED', artisanNetLabor: claim.artisanNetLabor, commission: claim.commission, commissionPercent: claim.commissionPercent, commissionPlan: claim.commissionPlan, supplierDisbursements: disbursed, transferReference: claim.transferReference };
  },

  /**
   * Full refund, only pre-disbursement and pre-release. Transactional claim
   * HELD→REFUNDING→REFUNDED closes the double-refund race. Returns what the
   * client actually paid: cash via Paystack, wallet portion re-credited to
   * the wallet (idempotent, done first so a cash failure can retry safely),
   * promo portion extinguished.
   */
  async refundPayment(jobId: string, reason: string = 'client_request') {
    const jobRef = fb.db.collection('jobs').doc(jobId);
    const jobSnap = await jobRef.get();
    if (!jobSnap.exists) throw new ApiError(404, 'Job not found', 'JOB_NOT_FOUND');
    const job = jobSnap.data();
    const resolvedPayment = await this.resolvePaymentReference(jobId, job);
    if (!resolvedPayment) throw new ApiError(400, 'No payment reference associated with this job.', 'NO_PAYMENT');
    job.paymentReference = resolvedPayment.reference;
    const payRef = fb.db.collection('payments').doc(resolvedPayment.docId);
    const paySnap0 = await payRef.get();
    if (!paySnap0.exists) throw new ApiError(404, 'Payment document not found', 'PAYMENT_NOT_FOUND');
    const disbursed = await this.proformaDisbursed(jobId, paySnap0.data());
    // Levy is refunded with the job only when no guarantee claim was made.
    const claimMade = await GuaranteeService.hasClaimForJob(jobId);
    const allocation = this.refundAllocation(
      { reference: job.paymentReference, ...paySnap0.data() },
      {
        outcome: 'refund', disbursedKobo: Math.round(disbursed * 100),
        guaranteeLevyRetainedKobo: claimMade
          ? Math.max(Number(paySnap0.data().guaranteeLevyKobo || 0), 0) : 0,
      },
    );

    let claim: any = null;
    await fb.db.runTransaction(async (tx: any) => {
      const [pSnap, jSnap] = await Promise.all([tx.get(payRef), tx.get(jobRef)]);
      const p = pSnap.data();
      if (jSnap.data()?.openDisputeId) {
        throw new ApiError(409, 'Funds are frozen by an open dispute; only an admin dispute decision can move them.', 'DISPUTE_FROZEN');
      }
      if (p.escrowStatus === 'REFUNDED' || p.status === 'refunded') { claim = { alreadyRefunded: true }; return; }
      if (p.escrowStatus === 'RELEASED' || p.escrowStatus === 'RELEASING') {
        throw new ApiError(409, 'Escrow has been released to the artisan; a full refund is no longer possible.', 'ALREADY_RELEASED');
      }
      if (disbursed > 0) {
        throw new ApiError(409, 'Supplier proforma funds have already been disbursed; a full refund is no longer possible.', 'ALREADY_DISBURSED');
      }
      if (p.status !== 'paid' || !HELD_STATES.includes(p.escrowStatus)) {
        throw new ApiError(409, `Payment is ${p.status}/${p.escrowStatus}; it cannot be refunded.`, 'NOT_REFUNDABLE');
      }
      tx.update(payRef, {
        escrowStatus: 'REFUNDING', refundReason: reason,
        refundAllocation: allocation, updatedAt: now(),
      });
      claim = { payment: { reference: job.paymentReference, ...p } };
    });

    if (claim.alreadyRefunded) return { success: true, alreadyRefunded: true, escrowStatus: 'REFUNDED' };

    try {
      if (allocation.walletRefundKobo > 0) {
        await WalletService.grantCredit({
          uid: claim.payment.clientId,
          amountKobo: allocation.walletRefundKobo,
          reason: `Refund to wallet for job ${jobId}`,
          source: 'refund',
          refType: 'payment',
          refId: claim.payment.reference,
          idempotencyKey: `refund_${claim.payment.reference}`,
        });
      }
      if (allocation.cashRefundKobo > 0) {
        const funding = this.fundingOf(claim.payment);
        await PaystackService.refundTransaction({
          reference: claim.payment.reference,
          // Legacy all-cash payments omit amount (full-transaction refund);
          // mixed funding refunds the exact cash portion.
          amountInKobo: funding.promoDiscountKobo > 0 || funding.walletAppliedKobo > 0
            || allocation.guaranteeLevyRetainedKobo > 0
            ? allocation.cashRefundKobo : undefined,
          merchantNote: `Artiva refund: ${reason} for job ${jobId}`,
        });
      }
    } catch (err: any) {
      await fb.db.runTransaction(async (tx: any) => {
        const pSnap = await tx.get(payRef);
        if (pSnap.data().escrowStatus === 'REFUNDING') tx.update(payRef, { escrowStatus: 'HELD', refundError: err.message, updatedAt: now() });
      }).catch(() => {});
      throw err;
    }

    await fb.db.runTransaction(async (tx: any) => {
      GuaranteeService.applyLevyRefundInTx(
        tx, { reference: job.paymentReference, jobId }, allocation.guaranteeLevyRefundedKobo,
      );
      tx.update(payRef, {
        status: 'refunded', escrowStatus: 'REFUNDED', refundReason: reason,
        refundCashKobo: allocation.cashRefundKobo,
        refundWalletKobo: allocation.walletRefundKobo,
        promoExtinguishedKobo: allocation.promoExtinguishedKobo,
        guaranteeLevyRefundedKobo: allocation.guaranteeLevyRefundedKobo,
        guaranteeLevyRetainedKobo: allocation.guaranteeLevyRetainedKobo,
        refundedAt: now(), updatedAt: now(),
      });
      tx.update(jobRef, { status: 'refunded', escrowStatus: 'REFUNDED', escrow_status: 'REFUNDED', refundReason: reason, noResponseDeadline: fb.FieldValue.delete(), updatedAt: now() });
    });
    const refundNaira = round2(allocation.entitlementKobo / 100);
    await NotificationService.notifyUser({
      uid: claim.payment.clientId, event: 'refund_issued', jobId,
      amount: refundNaira,
      message: allocation.walletRefundKobo > 0
        ? `Your payment has been refunded: ₦${round2(allocation.cashRefundKobo / 100)} to your card and ₦${round2(allocation.walletRefundKobo / 100)} back to your Artiva wallet.`
        : `Your payment of ₦${refundNaira} has been refunded.`,
    });
    Logger.info(`Refund processed for job ${jobId} (ref ${claim.payment.reference}): cash ${allocation.cashRefundKobo}k, wallet ${allocation.walletRefundKobo}k, promo extinguished ${allocation.promoExtinguishedKobo}k, reason: ${reason}`);
    return {
      success: true, escrowStatus: 'REFUNDED', message: 'Refund processed successfully',
      refund_cash_kobo: allocation.cashRefundKobo,
      refund_wallet_kobo: allocation.walletRefundKobo,
      promo_extinguished_kobo: allocation.promoExtinguishedKobo,
      guarantee_levy_refunded_kobo: allocation.guaranteeLevyRefundedKobo,
      guarantee_levy_retained_kobo: allocation.guaranteeLevyRetainedKobo,
    };
  },
};


export { PLATFORM_MATCH_FEE, COMMISSION_RATE };
