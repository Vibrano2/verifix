/** Artiva Pro ported from Artiva backend services/artivaPro (docs/ARTIVA_PRO.md). */
import * as crypto from 'crypto';
import { fb, DocData } from '../db';
import { PaystackService } from './paystack';
import * as NotificationService from './notifications';
import { ApiError } from '../errors';
import { Logger } from '../logger';

/**
 * Artiva Pro — paid artisan subscription.
 *
 * Honesty / fail-closed rules:
 * - The price is an OWNER DECISION and has no default. Until
 *   ARTIVA_PRO_PRICE_KOBO is set to a positive integer kobo amount AND
 *   Paystack is configured, subscribing is unavailable: the state endpoint
 *   says so plainly and checkout returns 503. No price is ever invented.
 * - Money is integer kobo everywhere. A Pro payment only activates/extends
 *   a subscription after Paystack verification (verify endpoint) or a
 *   signature-verified webhook, and applying a payment is idempotent per
 *   reference, so webhook replays cannot double-extend a period.
 * - Downgrade (expiry, cancellation taking effect, admin revoke) only
 *   changes plan status. It never deletes the artisan's profile, jobs,
 *   quotes, catalogue opt-ins or any other data.
 *
 * Collections:
 * - proSubscriptions/{artisanId}  current subscription (source of truth)
 * - proPayments/{reference}       checkout/renewal payments, pending -> paid
 * - proAuditLog/{auto}            grant/revoke/cancel/lifecycle audit trail
 * - proWebhookEvents/{sha256}     webhook replay dedupe (hash of raw body)
 * The artisan profile carries a mirror (`artivaPro`) used for ranking,
 * invite selection and the Pro chip; entitlement is always recomputed
 * from the stored dates at read time, so a stale mirror can never keep
 * Pro benefits alive past period end + grace. (Via the db adapter,
 * `artisanProfiles` is the legacy `artisan_profiles` collection.)
 */

export const FREE_COMMISSION_PERCENT = 10;
const DAY_MS = 24 * 60 * 60 * 1000;
const nowTs = (): any => fb.FieldValue.serverTimestamp();

function envInt(name: string, fallback: number, min: number, max: number): number {
  const n = Number(process.env[name]);
  return Number.isInteger(n) && n >= min && n <= max ? n : fallback;
}
function envNumber(name: string, fallback: number, min: number, max: number): number {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n >= min && n <= max ? n : fallback;
}

/** Owner-decision price in kobo; 0 = not set yet (subscribe unavailable). */
export function priceKobo(): number {
  return envInt('ARTIVA_PRO_PRICE_KOBO', 0, 0, 100_000_000);
}
export function proCommissionPercent(): number {
  // A "discount" above the free rate would be a surcharge; fall back to 7.
  return envNumber('ARTIVA_PRO_COMMISSION_PERCENT', 7, 0, FREE_COMMISSION_PERCENT);
}
export function graceDays(): number { return envInt('ARTIVA_PRO_GRACE_DAYS', 7, 0, 30); }
export function periodDays(): number { return envInt('ARTIVA_PRO_PERIOD_DAYS', 30, 1, 366); }
export function extraInvites(): number { return envInt('ARTIVA_PRO_EXTRA_INVITES', 2, 0, 10); }
export function rankingBoost(): number { return envNumber('ARTIVA_PRO_RANKING_BOOST', 0.05, 0, 0.10); }
function planCode(): string | null {
  return String(process.env.ARTIVA_PRO_PAYSTACK_PLAN_CODE || '').trim() || null;
}

export function configState(): DocData {
  const price = priceKobo();
  const paystackConfigured = PaystackService.hasKey();
  const subscribeEnabled = paystackConfigured && price > 0;
  return {
    subscribe_enabled: subscribeEnabled,
    configured: subscribeEnabled,
    paystack_configured: paystackConfigured,
    price_set: price > 0,
    // Null, not 0, when unset: the UI must say "not yet available", never
    // display an invented or placeholder price as if it were real.
    price_kobo: price > 0 ? price : null,
    price_naira: price > 0 ? price / 100 : null,
    price_is_owner_decision: true,
    period_days: periodDays(),
    grace_days: graceDays(),
    free_commission_percent: FREE_COMMISSION_PERCENT,
    pro_commission_percent: proCommissionPercent(),
    extra_invites: extraInvites(),
    ranking_boost: rankingBoost(),
    auto_renew: Boolean(planCode()),
    unavailable_reason: subscribeEnabled
      ? null
      : (!paystackConfigured ? 'paystack_not_configured' : 'price_not_set'),
  };
}

export function requireConfigured(): DocData {
  const state = configState();
  if (!state.subscribe_enabled) {
    throw new ApiError(
      503,
      state.unavailable_reason === 'paystack_not_configured'
        ? 'Artiva Pro subscriptions are not available yet: payments are not configured on this server.'
        : 'Artiva Pro subscriptions are not available yet: the Pro price has not been set.',
      'PRO_NOT_CONFIGURED',
      { unavailable_reason: state.unavailable_reason },
    );
  }
  return state;
}

/* ---------------- Dates + entitlement (pure) ---------------- */

function toDate(value: any): Date | null {
  if (!value) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  if (typeof value.toDate === 'function') return value.toDate();
  if (typeof value._seconds === 'number') return new Date(value._seconds * 1000);
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}
const toIso = (value: any): string | null => {
  const d = toDate(value);
  return d ? d.toISOString() : null;
};

export interface EffectiveSubscription {
  plan: string;
  status: string;
  entitled: boolean;
  entitledUntil: Date | null;
  periodEnd?: Date | null;
  graceEnd?: Date | null;
}

/**
 * Effective status/entitlement of a stored subscription at `at`.
 * - active: entitled until period end; past it (not cancelled) the grace
 *   window applies (past_due, still entitled), then expired.
 * - past_due: entitled until grace end, then expired.
 * - cancelled: entitled until period end (cancelled-to-period-end).
 * - expired/revoked/none: never entitled.
 */
export function effectiveSubscription(sub: DocData | null, at: Date = new Date()): EffectiveSubscription {
  if (!sub) return { plan: 'free', status: 'none', entitled: false, entitledUntil: null };
  const periodEnd = toDate(sub.currentPeriodEnd);
  const graceEnd = toDate(sub.graceEndsAt)
    || (periodEnd ? new Date(periodEnd.getTime() + graceDays() * DAY_MS) : null);
  const stored = sub.status || 'none';
  if (stored === 'revoked' || stored === 'expired' || stored === 'none') {
    return { plan: 'free', status: stored, entitled: false, entitledUntil: null, periodEnd, graceEnd };
  }
  if (stored === 'cancelled' || sub.cancelAtPeriodEnd === true) {
    // Cancelled during grace keeps grace; cancelled while active ends at
    // period end. Either way there is no renewal after that date.
    const until = stored === 'past_due' ? graceEnd : periodEnd;
    const entitled = Boolean(until && at <= until);
    return {
      plan: entitled ? 'pro' : 'free',
      status: entitled ? (stored === 'past_due' ? 'past_due' : 'cancelled') : 'expired',
      entitled, entitledUntil: entitled ? until : null, periodEnd, graceEnd,
    };
  }
  if (periodEnd && at <= periodEnd) {
    return { plan: 'pro', status: 'active', entitled: true, entitledUntil: periodEnd, periodEnd, graceEnd };
  }
  if (graceEnd && at <= graceEnd) {
    return { plan: 'pro', status: 'past_due', entitled: true, entitledUntil: graceEnd, periodEnd, graceEnd };
  }
  return { plan: 'free', status: 'expired', entitled: false, entitledUntil: null, periodEnd, graceEnd };
}

/** Entitlement from the profile mirror (ranking/invites/chip read path). */
export function profileProEntitled(profile: DocData | null | undefined, at: Date = new Date()): boolean {
  const mirror = profile?.artivaPro;
  if (!mirror || typeof mirror !== 'object') return false;
  return effectiveSubscription({
    status: mirror.status,
    currentPeriodEnd: mirror.currentPeriodEnd,
    graceEndsAt: mirror.graceEndsAt,
    cancelAtPeriodEnd: mirror.cancelAtPeriodEnd,
  }, at).entitled;
}

/** Commission terms for a stored subscription doc (or null = Free). */
export function commissionTermsForSubscription(sub: DocData | null, at: Date = new Date()): DocData {
  const eff = effectiveSubscription(sub, at);
  return {
    plan: eff.entitled ? 'pro' : 'free',
    status: eff.status,
    entitled: eff.entitled,
    commissionPercent: eff.entitled ? proCommissionPercent() : FREE_COMMISSION_PERCENT,
  };
}

export function mirrorOf(sub: DocData | null, at: Date = new Date()): DocData {
  const eff = effectiveSubscription(sub, at);
  return {
    plan: eff.entitled ? 'pro' : 'free',
    status: eff.status,
    entitled: eff.entitled,
    source: sub?.source || null,
    currentPeriodEnd: toIso(sub?.currentPeriodEnd),
    graceEndsAt: toIso(eff.graceEnd),
    cancelAtPeriodEnd: Boolean(sub?.cancelAtPeriodEnd || sub?.status === 'cancelled'),
    updatedAt: new Date().toISOString(),
  };
}

export function subscriptionView(artisanId: string, sub: DocData | null, at: Date = new Date()): DocData {
  const eff = effectiveSubscription(sub, at);
  // NOTE: paystackEmailToken is deliberately never included in any view.
  return {
    artisan_id: artisanId,
    plan: eff.entitled ? 'pro' : 'free',
    status: eff.status,
    entitled: eff.entitled,
    source: sub?.source || null,
    comped: sub?.source === 'admin_grant',
    current_period_start: toIso(sub?.currentPeriodStart),
    current_period_end: toIso(sub?.currentPeriodEnd),
    grace_ends_at: toIso(eff.graceEnd),
    entitled_until: toIso(eff.entitledUntil),
    cancel_at_period_end: Boolean(sub?.cancelAtPeriodEnd || sub?.status === 'cancelled'),
    cancelled_at: toIso(sub?.cancelledAt),
    past_due_since: toIso(sub?.pastDueSince),
    last_payment_reference: sub?.lastPaymentReference || null,
    auto_renew: Boolean(sub?.paystackSubscriptionCode),
  };
}

/* ---------------- Persistence helpers ---------------- */

async function audit(
  artisanId: string, actorUid: string, action: string,
  reason: string | null, detail: DocData = {},
): Promise<void> {
  await fb.db.collection('proAuditLog').add({
    artisanId, actorUid: actorUid || 'system', action,
    reason: reason || null, detail, createdAt: nowTs(),
  }).catch((err: any) => Logger.warn(`Pro audit write failed for ${artisanId}: ${err.message}`));
}

async function writeSubscription(artisanId: string, sub: DocData): Promise<DocData> {
  const stored = { ...sub, artisanId, plan: 'pro', updatedAt: nowTs() };
  await fb.db.collection('proSubscriptions').doc(artisanId).set(stored, { merge: true });
  // Mirror onto the profile for ranking/invite/chip reads. Merge so a
  // missing profile doc is created minimally rather than failing the
  // money path; profile fields themselves are never touched.
  await fb.db.collection('artisanProfiles').doc(artisanId)
    .set({ artivaPro: mirrorOf(stored), updatedAt: nowTs() }, { merge: true })
    .catch((err: any) => Logger.warn(`Pro profile mirror failed for ${artisanId}: ${err.message}`));
  return stored;
}

export async function loadSubscription(artisanId: string): Promise<DocData | null> {
  const snap = await fb.db.collection('proSubscriptions').doc(artisanId).get();
  return snap.exists ? snap.data() : null;
}

/**
 * Load a subscription and persist any lazy lifecycle transition
 * (active -> past_due -> expired, cancelled -> expired) with audit +
 * in-app notification. Returns { sub, effective }.
 */
export async function refreshSubscription(
  artisanId: string, at: Date = new Date(),
): Promise<{ sub: DocData | null; effective: EffectiveSubscription }> {
  const sub = await loadSubscription(artisanId);
  if (!sub) return { sub: null, effective: effectiveSubscription(null, at) };
  const eff = effectiveSubscription(sub, at);
  if (eff.status !== sub.status) {
    const updated = {
      ...sub,
      status: eff.status,
      ...(eff.status === 'past_due' && !sub.pastDueSince
        ? { pastDueSince: toIso(eff.periodEnd) || at.toISOString() } : {}),
      ...(eff.status === 'expired' ? { expiredAt: at.toISOString() } : {}),
    };
    await writeSubscription(artisanId, updated);
    await audit(artisanId, 'system', `lifecycle_${eff.status}`, null, {
      previous_status: sub.status, period_end: toIso(sub.currentPeriodEnd),
    });
    if (eff.status === 'past_due' || eff.status === 'expired') {
      await NotificationService.notifyUser({
        uid: artisanId,
        event: eff.status === 'past_due' ? 'pro_past_due' : 'pro_expired',
        dedupeState: `${toIso(sub.currentPeriodEnd) || ''}_${eff.status}`,
        message: eff.status === 'past_due'
          ? `Your Artiva Pro period has ended and payment is past due. Pro benefits continue during the ${graceDays()}-day grace period; renew to keep them.`
          : 'Your Artiva Pro subscription has expired and you are back on the Free plan. Your profile, jobs and history are unchanged.',
      }).catch(() => undefined);
    }
    return { sub: updated, effective: eff };
  }
  return { sub, effective: eff };
}

async function requireArtisan(artisanId: string): Promise<DocData> {
  const [profileSnap, userSnap] = await Promise.all([
    fb.db.collection('artisanProfiles').doc(artisanId).get(),
    fb.db.collection('users').doc(artisanId).get(),
  ]);
  const user = userSnap.exists ? userSnap.data() : null;
  if (!profileSnap.exists && user?.role !== 'artisan') {
    throw new ApiError(403, 'Artiva Pro is for artisan accounts. Register as an artisan first.', 'NOT_AN_ARTISAN');
  }
  return {
    profile: profileSnap.exists ? profileSnap.data() : null,
    user,
    email: user?.email || null,
  };
}

/* ---------------- State / own subscription ---------------- */

export async function getState(artisanId: string): Promise<DocData> {
  const config = configState();
  let subscription = subscriptionView(artisanId, null);
  if (artisanId) {
    const { sub } = await refreshSubscription(artisanId);
    subscription = subscriptionView(artisanId, sub);
  }
  return {
    ...config,
    subscription,
    benefits: {
      commission_percent: config.pro_commission_percent,
      free_commission_percent: FREE_COMMISSION_PERCENT,
      ranking_boost: config.ranking_boost,
      extra_invites: config.extra_invites,
      profile_analytics: true,
      pro_chip: true,
    },
  };
}

export async function commissionForArtisan(artisanId: string, at: Date = new Date()): Promise<DocData> {
  if (!artisanId) return commissionTermsForSubscription(null, at);
  const sub = await loadSubscription(artisanId).catch(() => null);
  return commissionTermsForSubscription(sub, at);
}

/* ---------------- Checkout + payment application ---------------- */

export async function initializeCheckout(
  artisanId: string, { email }: { email?: string | null } = {},
): Promise<DocData> {
  const config = requireConfigured();
  const { email: storedEmail } = await requireArtisan(artisanId);
  const payerEmail = String(email || storedEmail || '').trim();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(payerEmail)) {
    throw new ApiError(400, 'An email address is required for the payment receipt.', 'EMAIL_REQUIRED');
  }
  const reference = `artiva_pro_${crypto.randomBytes(16).toString('hex')}`;
  const amountKobo = config.price_kobo;

  // Supersede earlier unpaid Pro checkouts so only the newest can apply.
  const prior = await fb.db.collection('proPayments').where('artisanId', '==', artisanId).get();
  const batch = fb.db.batch();
  prior.forEach((doc: any) => {
    if (doc.data().status === 'pending') {
      batch.update(doc.ref, { status: 'superseded', updatedAt: nowTs() });
    }
  });
  batch.set(fb.db.collection('proPayments').doc(reference), {
    reference, artisanId, email: payerEmail,
    amountKobo, priceKobo: amountKobo, periodDays: periodDays(),
    status: 'pending', source: 'checkout',
    createdAt: nowTs(), updatedAt: nowTs(),
  });
  await batch.commit();

  try {
    const frontend = (process.env.FRONTEND_URL || '').replace(/\/$/, '');
    const data = await PaystackService.initializePayment({
      email: payerEmail,
      amountInKobo: amountKobo,
      reference,
      // Optional Paystack plan for auto-renewal. Requires the paystack.ts
      // hook forwarding `plan` to /transaction/initialize; until then the
      // field is ignored and Pro is one period at a time (never faked).
      plan: planCode() || undefined,
      metadata: { type: 'artiva_pro', artisanId },
      callbackUrl: frontend ? `${frontend}/?pro_reference=${reference}` : undefined,
    });
    return {
      authorization_url: data.authorization_url,
      access_code: data.access_code,
      reference,
      amount_kobo: amountKobo,
      amount_naira: amountKobo / 100,
      period_days: periodDays(),
    };
  } catch (err: any) {
    await fb.db.collection('proPayments').doc(reference)
      .update({ status: 'failed', failureReason: err.message, updatedAt: nowTs() })
      .catch(() => undefined);
    throw err;
  }
}

/**
 * Apply a verified Pro payment exactly once (transactional claim on the
 * payment doc). Renewing early stacks from the current period end;
 * paying inside grace keeps the cycle; paying after expiry starts now.
 */
export async function applyPayment(
  reference: string, paystackTx: DocData, at: Date = new Date(),
): Promise<DocData> {
  const payRef = fb.db.collection('proPayments').doc(reference);
  let result: any = null;
  let transitioned = false;

  await fb.db.runTransaction(async (tx: any) => {
    const paySnap = await tx.get(payRef);
    if (!paySnap.exists) throw new ApiError(404, 'Pro payment reference not found', 'PRO_PAYMENT_NOT_FOUND');
    const payment = paySnap.data();
    if (payment.status === 'paid') {
      result = { payment, alreadyApplied: true };
      return;
    }
    if (payment.status !== 'pending') {
      throw new ApiError(409, `Pro payment is ${payment.status} and cannot be applied.`, 'PRO_PAYMENT_NOT_PAYABLE');
    }
    const paidKobo = Math.round(Number(paystackTx.amount));
    if (!Number.isFinite(paidKobo) || paidKobo !== Number(payment.amountKobo)) {
      throw new ApiError(400, 'Paid amount does not match the Artiva Pro price for this checkout.', 'AMOUNT_MISMATCH');
    }
    if (paystackTx.currency && paystackTx.currency !== 'NGN') {
      throw new ApiError(400, `Unexpected currency ${paystackTx.currency}`, 'CURRENCY_MISMATCH');
    }
    const artisanId = payment.artisanId;
    const subRef = fb.db.collection('proSubscriptions').doc(artisanId);
    const subSnap = await tx.get(subRef);
    const existing = subSnap.exists ? subSnap.data() : null;
    const eff = effectiveSubscription(existing, at);
    const days = Number(payment.periodDays) || periodDays();
    const base = eff.entitled && eff.periodEnd && eff.periodEnd > at
      ? eff.periodEnd
      : (eff.status === 'past_due' && eff.periodEnd ? eff.periodEnd : at);
    const periodStart = existing && eff.entitled ? (toDate(existing.currentPeriodStart) || at) : at;
    const periodEnd = new Date(base.getTime() + days * DAY_MS);
    const sub = {
      ...(existing || {}),
      artisanId, plan: 'pro', status: 'active', source: 'paystack',
      email: payment.email || existing?.email || null,
      currentPeriodStart: periodStart.toISOString(),
      currentPeriodEnd: periodEnd.toISOString(),
      graceEndsAt: new Date(periodEnd.getTime() + graceDays() * DAY_MS).toISOString(),
      cancelAtPeriodEnd: false, cancelledAt: null, pastDueSince: null, expiredAt: null,
      lastPaymentReference: reference,
      paystackCustomerCode: paystackTx.customer?.customer_code || existing?.paystackCustomerCode || null,
      updatedAt: nowTs(),
      createdAt: existing?.createdAt || nowTs(),
    };
    tx.update(payRef, {
      status: 'paid', paidAt: nowTs(), updatedAt: nowTs(),
      paystackTransactionId: paystackTx.id || null,
      periodStart: base.toISOString(), periodEnd: periodEnd.toISOString(),
    });
    tx.set(subRef, sub, { merge: true });
    tx.set(
      fb.db.collection('artisanProfiles').doc(artisanId),
      { artivaPro: mirrorOf(sub, at), updatedAt: nowTs() },
      { merge: true },
    );
    transitioned = true;
    result = { payment: { ...payment, status: 'paid' }, subscription: sub, alreadyApplied: false };
  });

  if (transitioned) {
    await audit(result.subscription.artisanId, 'system', 'payment_applied', null, {
      reference, amount_kobo: Number(result.payment.amountKobo),
      period_end: result.subscription.currentPeriodEnd,
    });
    await NotificationService.notifyUser({
      uid: result.subscription.artisanId, event: 'pro_activated',
      dedupeState: reference,
      message: `Artiva Pro is active until ${String(result.subscription.currentPeriodEnd).slice(0, 10)}. Your commission on new held jobs is ${proCommissionPercent()}% while Pro is active.`,
    }).catch(() => undefined);
    Logger.info(`Artiva Pro active for ${result.subscription.artisanId} until ${result.subscription.currentPeriodEnd} (ref ${reference})`);
  }
  return result;
}

export async function verifyCheckout(artisanId: string, reference: string): Promise<DocData> {
  // No requireConfigured() here: a checkout already paid must still be
  // verifiable if the price is later unset. Without a Paystack key the
  // verify call itself fails closed (503 from the Paystack service).
  const paySnap = await fb.db.collection('proPayments').doc(reference).get();
  if (!paySnap.exists) throw new ApiError(404, 'Pro payment reference not found', 'PRO_PAYMENT_NOT_FOUND');
  const payment = paySnap.data();
  if (payment.artisanId !== artisanId) {
    throw new ApiError(403, 'This Pro payment belongs to another artisan.', 'PERMISSION_DENIED');
  }
  if (payment.status === 'paid') {
    const { sub } = await refreshSubscription(artisanId);
    return { status: 'success', reference, already_applied: true, subscription: subscriptionView(artisanId, sub) };
  }
  const tx = await PaystackService.verifyTransaction(reference);
  if (tx.status !== 'success') {
    return {
      status: tx.status || 'pending', reference, already_applied: false,
      subscription: subscriptionView(artisanId, await loadSubscription(artisanId)),
    };
  }
  const applied = await applyPayment(reference, tx);
  return {
    status: 'success', reference, already_applied: applied.alreadyApplied,
    subscription: subscriptionView(artisanId, applied.subscription || await loadSubscription(artisanId)),
  };
}

/* ---------------- Cancel / admin grant + revoke ---------------- */

export async function cancelSubscription(
  artisanId: string, { reason }: { reason?: string | null } = {},
): Promise<DocData> {
  const { sub, effective } = await refreshSubscription(artisanId);
  if (!sub || !effective.entitled) {
    throw new ApiError(409, 'You do not have an active Artiva Pro subscription to cancel.', 'PRO_NOT_ACTIVE');
  }
  if (sub.cancelAtPeriodEnd || sub.status === 'cancelled') {
    return { subscription: subscriptionView(artisanId, sub), already_cancelled: true };
  }
  // With a Paystack plan subscription, stop auto-renewal at Paystack
  // first; if that fails we say so and change nothing, rather than
  // claiming cancelled while Paystack would still charge.
  if (sub.paystackSubscriptionCode && sub.paystackEmailToken) {
    if (typeof PaystackService.disableSubscription !== 'function') {
      // Fail closed until the paystack.ts disableSubscription hook lands:
      // never mark cancelled while Paystack auto-renewal is still live.
      throw new ApiError(
        503,
        'Auto-renewal cancellation is not available on this server yet; your subscription has not been changed.',
        'PAYSTACK_NOT_CONFIGURED',
      );
    }
    await PaystackService.disableSubscription({
      code: sub.paystackSubscriptionCode, token: sub.paystackEmailToken,
    });
  }
  const updated = {
    ...sub,
    status: sub.status === 'past_due' ? 'past_due' : 'cancelled',
    cancelAtPeriodEnd: true,
    cancelledAt: new Date().toISOString(),
  };
  await writeSubscription(artisanId, updated);
  await audit(artisanId, artisanId, 'cancel', reason || null, {
    entitled_until: toIso(effective.entitledUntil),
  });
  return { subscription: subscriptionView(artisanId, updated), already_cancelled: false };
}

function requireReason(body: DocData): string {
  const reason = String(body?.reason || '').trim();
  if (reason.length < 3) {
    throw new ApiError(400, 'A reason is required and is recorded in the audit log.', 'REASON_REQUIRED');
  }
  return reason.slice(0, 500);
}

export async function adminGrant(adminUid: string, artisanId: string, body: DocData = {}): Promise<DocData> {
  const reason = requireReason(body);
  await requireArtisan(artisanId);
  const days = body.days === undefined || body.days === null ? periodDays() : Number(body.days);
  if (!Number.isInteger(days) || days < 1 || days > 366) {
    throw new ApiError(400, 'days must be a whole number between 1 and 366.', 'INVALID_DAYS');
  }
  const at = new Date();
  const { sub: existing, effective } = await refreshSubscription(artisanId, at);
  const base = effective.entitled && effective.periodEnd && effective.periodEnd > at
    ? effective.periodEnd : at;
  const periodEnd = new Date(base.getTime() + days * DAY_MS);
  const updated = {
    ...(existing || {}),
    artisanId, plan: 'pro', status: 'active',
    // A comped extension of a paid subscription keeps its paid source;
    // a fresh comp is recorded as admin_grant.
    source: existing?.source === 'paystack' && effective.entitled ? 'paystack' : 'admin_grant',
    currentPeriodStart: existing && effective.entitled
      ? (toIso(existing.currentPeriodStart) || at.toISOString()) : at.toISOString(),
    currentPeriodEnd: periodEnd.toISOString(),
    graceEndsAt: new Date(periodEnd.getTime() + graceDays() * DAY_MS).toISOString(),
    cancelAtPeriodEnd: false, cancelledAt: null, pastDueSince: null, expiredAt: null,
    grantedBy: adminUid, grantReason: reason,
    createdAt: existing?.createdAt || nowTs(),
  };
  await writeSubscription(artisanId, updated);
  await audit(artisanId, adminUid, 'admin_grant', reason, {
    days, period_end: updated.currentPeriodEnd, previous_status: effective.status,
  });
  await NotificationService.notifyUser({
    uid: artisanId, event: 'pro_granted', dedupeState: updated.currentPeriodEnd,
    message: `Artiva Pro has been granted to your account until ${updated.currentPeriodEnd.slice(0, 10)}.`,
  }).catch(() => undefined);
  return { subscription: subscriptionView(artisanId, updated) };
}

export async function adminRevoke(adminUid: string, artisanId: string, body: DocData = {}): Promise<DocData> {
  const reason = requireReason(body);
  const existing = await loadSubscription(artisanId);
  if (!existing) throw new ApiError(404, 'This artisan has no Artiva Pro subscription.', 'PRO_NOT_FOUND');
  if (existing.status === 'revoked') {
    throw new ApiError(409, 'This Artiva Pro subscription is already revoked.', 'PRO_ALREADY_REVOKED');
  }
  const updated = {
    ...existing, status: 'revoked', cancelAtPeriodEnd: false,
    revokedAt: new Date().toISOString(), revokedBy: adminUid, revokeReason: reason,
  };
  await writeSubscription(artisanId, updated);
  await audit(artisanId, adminUid, 'admin_revoke', reason, {
    previous_status: existing.status, period_end: toIso(existing.currentPeriodEnd),
  });
  await NotificationService.notifyUser({
    uid: artisanId, event: 'pro_revoked', dedupeState: updated.revokedAt,
    message: 'Your Artiva Pro subscription has been ended by Artiva and you are back on the Free plan. Your profile, jobs and history are unchanged.',
  }).catch(() => undefined);
  return { subscription: subscriptionView(artisanId, updated) };
}

export async function adminList(query: DocData = {}): Promise<DocData> {
  const snap = await fb.db.collection('proSubscriptions').limit(1000).get();
  const at = new Date();
  const rows: DocData[] = [];
  for (const doc of snap.docs) {
    const sub = doc.data();
    const view = subscriptionView(doc.id, sub, at);
    if (query.status && view.status !== query.status) continue;
    rows.push({ ...view, _sub: sub });
  }
  const profiles = await Promise.all(rows.map(async (row) => {
    const snapProfile = await fb.db.collection('artisanProfiles').doc(row.artisan_id).get();
    return snapProfile.exists ? snapProfile.data() : {};
  }));
  const search = String(query.search || query.q || '').trim().toLowerCase();
  const subscriptions: DocData[] = rows.map((row, i): DocData => {
    const profile = profiles[i] || {};
    const { _sub, ...view } = row;
    void _sub;
    return {
      ...view,
      artisan_name: profile.name
        || [profile.first_name || profile.firstName, profile.last_name || profile.lastName].filter(Boolean).join(' ')
        || null,
      trade: profile.trade || null,
    };
  }).filter((row) => !search
    || row.artisan_id.toLowerCase().includes(search)
    || String(row.artisan_name || '').toLowerCase().includes(search)
    || String(row.trade || '').toLowerCase().includes(search));
  subscriptions.sort((a, b) => String(b.current_period_end || '').localeCompare(String(a.current_period_end || '')));
  const counts: DocData = { total: subscriptions.length, active: 0, past_due: 0, cancelled: 0, expired: 0, revoked: 0, entitled: 0 };
  for (const row of subscriptions) {
    if (counts[row.status] !== undefined) counts[row.status] += 1;
    if (row.entitled) counts.entitled += 1;
  }
  return { subscriptions, counts, config: configState() };
}

/* ---------------- Webhooks ---------------- */

async function findByPaystackIdentifiers(data: DocData): Promise<string | null> {
  const code = data?.subscription_code || data?.subscription?.subscription_code || null;
  const email = data?.customer?.email || data?.email || null;
  if (code) {
    const snap = await fb.db.collection('proSubscriptions')
      .where('paystackSubscriptionCode', '==', code).limit(1).get();
    if (!snap.empty) return snap.docs[0].id;
  }
  if (email) {
    const snap = await fb.db.collection('proSubscriptions')
      .where('email', '==', email).limit(1).get();
    if (!snap.empty) return snap.docs[0].id;
    const users = await fb.db.collection('users').where('email', '==', email).limit(1).get();
    if (!users.empty) return users.docs[0].id;
  }
  return null;
}

/**
 * Handle a signature-verified Paystack event for Pro. Returns
 * { handled, ... }; unhandled events are acked by the caller.
 * Replay dedupe: identical raw bodies are processed once.
 */
export async function handleWebhookEvent(event: DocData, rawBody?: Buffer | string | null): Promise<DocData> {
  const type = event?.event;
  const data = event?.data || {};
  const proTypes = ['subscription.create', 'subscription.disable', 'subscription.not_renew',
    'invoice.payment_failed', 'invoice.update'];
  const isProCharge = type === 'charge.success'
    && (String(data.reference || '').startsWith('artiva_pro_')
      || data.metadata?.type === 'artiva_pro');
  if (!isProCharge && !proTypes.includes(type)) return { handled: false };

  if (rawBody) {
    const hash = crypto.createHash('sha256').update(rawBody).digest('hex');
    const ref = fb.db.collection('proWebhookEvents').doc(hash);
    let claimed = false;
    await fb.db.runTransaction(async (tx: any) => {
      const existing = await tx.get(ref);
      if (existing.exists) return;
      tx.set(ref, { event: type, reference: data.reference || null, createdAt: nowTs() });
      claimed = true;
    });
    if (!claimed) return { handled: true, deduped: true };
  }

  if (isProCharge) {
    const reference = data.reference;
    const paySnap = await fb.db.collection('proPayments').doc(reference).get();
    if (!paySnap.exists) {
      // Paystack plan renewal: a charge we did not initialize. Record it
      // from the verified webhook payload (amount as charged) and apply.
      const artisanId = data.metadata?.artisanId || await findByPaystackIdentifiers(data);
      if (!artisanId) {
        Logger.warn(`Pro renewal charge ${reference} could not be matched to an artisan`);
        return { handled: true, processed: false, reason: 'artisan_not_matched' };
      }
      await fb.db.collection('proPayments').doc(reference).set({
        reference, artisanId, email: data.customer?.email || null,
        amountKobo: Math.round(Number(data.amount)), priceKobo: Math.round(Number(data.amount)),
        periodDays: periodDays(), status: 'pending', source: 'paystack_renewal',
        createdAt: nowTs(), updatedAt: nowTs(),
      });
    }
    const applied = await applyPayment(reference, data);
    return { handled: true, processed: true, already_applied: applied.alreadyApplied };
  }

  const artisanId = await findByPaystackIdentifiers(data);
  if (!artisanId) return { handled: true, processed: false, reason: 'artisan_not_matched' };
  const existing = await loadSubscription(artisanId);
  if (!existing && type !== 'subscription.create') {
    return { handled: true, processed: false, reason: 'no_subscription' };
  }
  const at = new Date();

  if (type === 'subscription.create') {
    const nextPayment = toDate(data.next_payment_date);
    const updated: DocData = {
      ...(existing || {}), artisanId, plan: 'pro',
      status: existing?.status === 'revoked' ? 'revoked' : 'active',
      source: existing?.source || 'paystack',
      email: data.customer?.email || existing?.email || null,
      paystackSubscriptionCode: data.subscription_code || existing?.paystackSubscriptionCode || null,
      // Stored server-side only (never returned by any view) so cancel can
      // disable auto-renewal at Paystack.
      paystackEmailToken: data.email_token || existing?.paystackEmailToken || null,
      paystackCustomerCode: data.customer?.customer_code || existing?.paystackCustomerCode || null,
      currentPeriodStart: existing?.currentPeriodStart || at.toISOString(),
      currentPeriodEnd: nextPayment ? nextPayment.toISOString()
        : (existing?.currentPeriodEnd || new Date(at.getTime() + periodDays() * DAY_MS).toISOString()),
      createdAt: existing?.createdAt || nowTs(),
    };
    updated.graceEndsAt = new Date(
      (toDate(updated.currentPeriodEnd) as Date).getTime() + graceDays() * DAY_MS,
    ).toISOString();
    await writeSubscription(artisanId, updated);
    await audit(artisanId, 'system', 'paystack_subscription_created', null, {
      subscription_code: updated.paystackSubscriptionCode,
    });
    return { handled: true, processed: true };
  }

  if (!existing) return { handled: true, processed: false, reason: 'no_subscription' };

  if (type === 'invoice.payment_failed') {
    const periodEnd = toDate(existing.currentPeriodEnd) || at;
    const graceBase = periodEnd > at ? periodEnd : at;
    const updated = {
      ...existing, status: 'past_due', pastDueSince: at.toISOString(),
      graceEndsAt: new Date(graceBase.getTime() + graceDays() * DAY_MS).toISOString(),
    };
    await writeSubscription(artisanId, updated);
    await audit(artisanId, 'system', 'payment_failed', null, {
      grace_ends_at: updated.graceEndsAt,
    });
    await NotificationService.notifyUser({
      uid: artisanId, event: 'pro_past_due', dedupeState: updated.graceEndsAt,
      message: `Your Artiva Pro renewal payment failed. Pro benefits continue during the ${graceDays()}-day grace period; update your payment to keep them.`,
    }).catch(() => undefined);
    return { handled: true, processed: true };
  }

  if (type === 'subscription.not_renew' || type === 'subscription.disable') {
    const updated = {
      ...existing,
      status: existing.status === 'past_due' ? 'past_due' : 'cancelled',
      cancelAtPeriodEnd: true,
      cancelledAt: existing.cancelledAt || at.toISOString(),
      paystackSubscriptionCode: data.subscription_code || existing.paystackSubscriptionCode || null,
      paystackEmailToken: data.email_token || existing.paystackEmailToken || null,
    };
    await writeSubscription(artisanId, updated);
    await audit(artisanId, 'system', `paystack_${type}`, null, {
      entitled_until: toIso(effectiveSubscription(updated, at).entitledUntil),
    });
    return { handled: true, processed: true };
  }

  return { handled: true, processed: false, reason: 'ignored' };
}

/* ---------------- Cron sweep ---------------- */

export async function runProTasks(at: Date = new Date()): Promise<DocData> {
  const snap = await fb.db.collection('proSubscriptions').limit(1000).get();
  let checked = 0; let transitioned = 0;
  const errors: DocData[] = [];
  for (const doc of snap.docs) {
    checked += 1;
    try {
      const before = doc.data().status;
      const { sub } = await refreshSubscription(doc.id, at);
      if (sub && sub.status !== before) transitioned += 1;
    } catch (err: any) {
      errors.push({ artisan_id: doc.id, error: err.message });
    }
  }
  return { checked, transitioned, errors };
}

/* ---------------- Profile analytics (Pro, own-only) ---------------- */

export async function profileAnalytics(artisanId: string, query: DocData = {}): Promise<DocData> {
  // Own-only by construction: the artisan is the authenticated uid; a
  // mismatched artisan_id in the query is refused, never honoured.
  const requested = query.artisan_id || query.artisanId;
  if (requested && requested !== artisanId) {
    throw new ApiError(403, 'Profile analytics are only available for your own profile.', 'PERMISSION_DENIED');
  }
  const { sub, effective } = await refreshSubscription(artisanId);
  if (!effective.entitled) {
    throw new ApiError(
      403,
      'Detailed profile analytics are an Artiva Pro benefit. Your basic view and booking counts remain on your public profile screen.',
      'PRO_REQUIRED',
      { subscription_status: effective.status },
    );
  }
  const profileSnap = await fb.db.collection('artisanProfiles').doc(artisanId).get();
  const profile = profileSnap.exists ? profileSnap.data() : {};
  const [viewsSnap, jobsSnap, quotesSnap, catalogueInvitesSnap, ratingsSnap] = await Promise.all([
    fb.db.collection('profileViewDedupe').where('artisanId', '==', artisanId).limit(5000).get(),
    fb.db.collection('jobs').where('artisanId', '==', artisanId).limit(1000).get(),
    fb.db.collection('quotes').where('artisanId', '==', artisanId).limit(1000).get(),
    fb.db.collection('catalogueInvites').where('artisanId', '==', artisanId).limit(1000).get(),
    fb.db.collection('ratings').where('artisanId', '==', artisanId).limit(1000).get(),
  ]);
  const viewsTotal = Number(profile.profileViews || 0);
  const jobs = jobsSnap.docs.map((d: any) => d.data());
  const profileBookings = jobs.filter(
    (j: DocData) => j.source === 'public_profile' && j.sourceArtisanId === artisanId,
  );
  const completed = jobs.filter((j: DocData) => j.status === 'completed');
  // Conversion is only stated when there are real views to divide by.
  const conversion = viewsTotal > 0
    ? Math.round((profileBookings.length / viewsTotal) * 1000) / 10
    : null;

  const at = new Date();
  const viewsByDay = new Map<string, number>();
  viewsSnap.forEach((doc: any) => {
    const day = doc.data().day;
    if (day) viewsByDay.set(day, (viewsByDay.get(day) || 0) + 1);
  });
  const last30: DocData[] = [];
  for (let i = 29; i >= 0; i -= 1) {
    const day = new Date(at.getTime() - i * DAY_MS).toISOString().slice(0, 10);
    const bookings = profileBookings.filter(
      (j: DocData) => toIso(j.createdAt)?.slice(0, 10) === day,
    ).length;
    last30.push({ day, views: viewsByDay.get(day) || 0, bookings_from_profile: bookings });
  }
  const scores = ratingsSnap.docs.map((d: any) => Number(d.data().score)).filter(Number.isFinite);
  const quotes = quotesSnap.docs.map((d: any) => d.data());
  const catalogueInvites = catalogueInvitesSnap.docs.map((d: any) => d.data());

  return {
    artisan_id: artisanId,
    subscription: subscriptionView(artisanId, sub),
    views: {
      total: viewsTotal,
      last_30_days: last30.reduce((sum, d) => sum + d.views, 0),
      series_last_30_days: last30,
    },
    bookings: {
      total_jobs: jobs.length,
      from_profile: profileBookings.length,
      completed: completed.length,
      completed_from_profile: profileBookings.filter((j: DocData) => j.status === 'completed').length,
    },
    conversion_percent: conversion,
    conversion_note: conversion === null
      ? 'No profile views recorded yet, so no conversion rate can be calculated.'
      : 'Bookings from your public profile divided by recorded profile views.',
    quotes: {
      submitted: quotes.length,
      accepted: quotes.filter((q: DocData) => q.status === 'accepted').length,
    },
    catalogue: {
      invites: catalogueInvites.length,
      accepted: catalogueInvites.filter((i: DocData) => i.status === 'accepted').length,
    },
    ratings: {
      count: scores.length,
      average: scores.length
        ? Math.round((scores.reduce((a: number, b: number) => a + b, 0) / scores.length) * 100) / 100
        : null,
    },
  };
}

/** Aggregate matching the source module.exports shape for integration hooks. */
export const ArtivaPro = {
  FREE_COMMISSION_PERCENT,
  configState,
  requireConfigured,
  priceKobo,
  proCommissionPercent,
  graceDays,
  periodDays,
  extraInvites,
  rankingBoost,
  effectiveSubscription,
  profileProEntitled,
  commissionTermsForSubscription,
  commissionForArtisan,
  mirrorOf,
  subscriptionView,
  getState,
  initializeCheckout,
  verifyCheckout,
  applyPayment,
  cancelSubscription,
  adminGrant,
  adminRevoke,
  adminList,
  handleWebhookEvent,
  runProTasks,
  profileAnalytics,
  refreshSubscription,
  loadSubscription,
};

export default ArtivaPro;
