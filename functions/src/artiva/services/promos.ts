/** Promo codes ported from Artiva backend services/promos. */
import { fb, DocData } from '../db';
import { ApiError } from '../errors';
import { Logger } from '../logger';
import { toIso } from '../helpers';
import { withLock, safeId } from './wallet';

/**
 * Promo codes — platform-funded discounts, integer kobo.
 *
 * Money model: the discount reduces only what the client pays
 * (jobValue + ₦500 fee − promo − wallet). Artisan payout math
 * (jobValue − 10% commission − proforma) is unchanged; platform revenue on
 * settlement is fee + commission − promoDiscount. On refund the promo
 * portion is extinguished — never paid out as cash or wallet.
 *
 * Discount: percent promos apply to the job value (not the fee); fixed
 * promos are a kobo amount. The result is capped by maxDiscountKobo (when
 * set) and by the gross total due, so cash due can reach zero but never go
 * negative.
 *
 * Lifecycle: preview validates without claiming anything. Checkout init
 * places a time-boxed HOLD (counts toward per-user/total limits so a paid
 * checkout cannot lose its discount to a race); redemption is claimed
 * transactionally when payment confirms, converting the hold. Abandoned /
 * superseded / expired holds release their slot. First-job-only promos also
 * claim a per-user first-job slot, so two concurrent "first" checkouts
 * cannot both redeem.
 */

const CODE_RE = /^[A-Z0-9][A-Z0-9_-]{2,31}$/;
const now = () => fb.FieldValue.serverTimestamp();
const nairaOf = (kobo: number): number => Math.round(kobo) / 100;

function normalizeCode(raw: any): string | null {
  if (!raw) return null;
  const code = String(raw).trim().toUpperCase();
  return CODE_RE.test(code) ? code : null;
}

function dateOf(value: any): Date | null {
  const iso = toIso(value);
  if (!iso) return null;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d;
}

const promoLockKey = (code: string): string => `promo:${code}`;
const usageId = (code: string, uid: string): string => safeId(`${code}__${uid}`);

function promoView(p: DocData | null): any {
  if (!p) return null;
  return {
    code: p.code,
    type: p.type,
    percent: p.percent ?? null,
    amount_kobo: p.amountKobo ?? null,
    amount_naira: p.amountKobo ? nairaOf(p.amountKobo) : null,
    max_discount_kobo: p.maxDiscountKobo ?? null,
    max_discount_naira: p.maxDiscountKobo ? nairaOf(p.maxDiscountKobo) : null,
    min_job_value_kobo: p.minJobValueKobo ?? null,
    min_job_value_naira: p.minJobValueKobo ? nairaOf(p.minJobValueKobo) : null,
    trade: p.trade || null,
    first_job_only: Boolean(p.firstJobOnly),
    per_user_limit: p.perUserLimit ?? null,
    total_limit: p.totalLimit ?? null,
    starts_at: toIso(p.startsAt),
    ends_at: toIso(p.endsAt),
    active: p.active !== false,
    redeemed_count: Number(p.redeemedCount || 0),
    held_count: Number(p.heldCount || 0),
    created_by: p.createdBy || null,
    created_at: toIso(p.createdAt),
    updated_at: toIso(p.updatedAt),
  };
}

/** Validate + normalize admin promo input. Throws ApiError on bad input. */
function validatePromoInput(body: any, { existing = null }: { existing?: any } = {}): DocData {
  const merged = { ...(existing || {}), ...(body || {}) };
  const code = normalizeCode(merged.code);
  if (!code) throw new ApiError(400, 'code must be 3-32 characters: A-Z, 0-9, - or _.', 'INVALID_PROMO_CODE');
  if (existing && code !== existing.code) {
    throw new ApiError(400, 'Promo code cannot be changed; create a new code instead.', 'PROMO_CODE_IMMUTABLE');
  }
  const type = String(merged.type || '').trim().toLowerCase();
  if (!['percent', 'fixed'].includes(type)) {
    throw new ApiError(400, "type must be 'percent' or 'fixed'.", 'INVALID_PROMO_TYPE');
  }
  const intOrNull = (value: any, field: string, { min = 1, max = null }: { min?: number; max?: number | null } = {}): number | null => {
    if (value === undefined || value === null || value === '') return null;
    const n = Number(value);
    if (!Number.isInteger(n) || n < min || (max !== null && n > max)) {
      throw new ApiError(400, `${field} must be an integer between ${min} and ${max ?? '∞'}.`, 'INVALID_PROMO');
    }
    return n;
  };
  // Accept naira mirrors from admin UI when kobo fields are absent.
  const koboField = (koboValue: any, nairaValue: any, field: string): number | null => {
    if (koboValue !== undefined && koboValue !== null && koboValue !== '') return intOrNull(koboValue, field);
    if (nairaValue !== undefined && nairaValue !== null && nairaValue !== '') {
      const n = Number(nairaValue);
      if (!Number.isFinite(n) || n <= 0) throw new ApiError(400, `${field} must be positive.`, 'INVALID_PROMO');
      return Math.round(n * 100);
    }
    return null;
  };
  const percent = type === 'percent' ? intOrNull(merged.percent, 'percent', { min: 1, max: 100 }) : null;
  if (type === 'percent' && percent === null) throw new ApiError(400, 'percent is required for percent promos.', 'INVALID_PROMO');
  const amountKobo = type === 'fixed'
    ? koboField(merged.amount_kobo ?? merged.amountKobo, merged.amount_naira ?? merged.amountNaira, 'amount_kobo')
    : null;
  if (type === 'fixed' && amountKobo === null) throw new ApiError(400, 'amount_kobo is required for fixed promos.', 'INVALID_PROMO');
  const maxDiscountKobo = koboField(
    merged.max_discount_kobo ?? merged.maxDiscountKobo,
    merged.max_discount_naira ?? merged.maxDiscountNaira, 'max_discount_kobo',
  );
  const minJobValueKobo = koboField(
    merged.min_job_value_kobo ?? merged.minJobValueKobo,
    merged.min_job_value_naira ?? merged.minJobValueNaira, 'min_job_value_kobo',
  );
  const perUserLimit = intOrNull(merged.per_user_limit ?? merged.perUserLimit, 'per_user_limit', { min: 1, max: 1000 });
  const totalLimit = intOrNull(merged.total_limit ?? merged.totalLimit, 'total_limit', { min: 1, max: 1000000 });
  const startsAt = merged.starts_at ?? merged.startsAt ?? null;
  const endsAt = merged.ends_at ?? merged.endsAt ?? null;
  const starts = startsAt ? dateOf(startsAt) : null;
  const ends = endsAt ? dateOf(endsAt) : null;
  if (startsAt && !starts) throw new ApiError(400, 'starts_at must be a valid date/time.', 'INVALID_PROMO');
  if (endsAt && !ends) throw new ApiError(400, 'ends_at must be a valid date/time.', 'INVALID_PROMO');
  if (starts && ends && ends <= starts) throw new ApiError(400, 'ends_at must be after starts_at.', 'INVALID_PROMO');
  if (existing) {
    const used = Number(existing.redeemedCount || 0) + Number(existing.heldCount || 0);
    if (totalLimit !== null && totalLimit < used) {
      throw new ApiError(409, `total_limit cannot be below current usage (${used}).`, 'PROMO_LIMIT_BELOW_USAGE');
    }
  }
  return {
    code,
    type,
    percent,
    amountKobo,
    maxDiscountKobo,
    minJobValueKobo,
    trade: String(merged.trade || '').trim() || null,
    firstJobOnly: Boolean(merged.first_job_only ?? merged.firstJobOnly),
    perUserLimit,
    totalLimit,
    startsAt: starts ? starts.toISOString() : null,
    endsAt: ends ? ends.toISOString() : null,
    active: merged.active === undefined ? true : Boolean(merged.active),
  };
}

function discountFor(promo: DocData, jobValueKobo: number, grossTotalKobo: number): number {
  let discount = promo.type === 'percent'
    ? Math.floor((jobValueKobo * Number(promo.percent || 0)) / 100)
    : Number(promo.amountKobo || 0);
  if (promo.maxDiscountKobo) discount = Math.min(discount, Number(promo.maxDiscountKobo));
  discount = Math.min(discount, grossTotalKobo);
  return Math.max(discount, 0);
}

const normalizeTrade = (trade: any): string => String(trade || '').trim().toLowerCase();

/**
 * Eligibility checks that do not depend on counters. Returns discountKobo.
 * Counter checks (per-user/total, counting holds) happen in preview/hold/claim.
 */
function checkPromoTerms(promo: DocData | null, { jobValueKobo, grossTotalKobo, trade, at = new Date() }: any): number {
  if (!promo) throw new ApiError(404, 'Promo code not found.', 'PROMO_NOT_FOUND');
  if (promo.active === false) throw new ApiError(409, 'This promo code is not active.', 'PROMO_INACTIVE');
  const starts = dateOf(promo.startsAt);
  const ends = dateOf(promo.endsAt);
  if (starts && at < starts) throw new ApiError(409, 'This promo code has not started yet.', 'PROMO_NOT_STARTED');
  if (ends && at > ends) throw new ApiError(409, 'This promo code has expired.', 'PROMO_EXPIRED');
  if (promo.minJobValueKobo && jobValueKobo < Number(promo.minJobValueKobo)) {
    throw new ApiError(409, `This promo requires a job value of at least ₦${nairaOf(promo.minJobValueKobo).toLocaleString()}.`, 'PROMO_MIN_JOB_VALUE');
  }
  if (promo.trade && normalizeTrade(promo.trade) !== normalizeTrade(trade)) {
    throw new ApiError(409, `This promo only applies to ${promo.trade} jobs.`, 'PROMO_TRADE_MISMATCH');
  }
  const discountKobo = discountFor(promo, jobValueKobo, grossTotalKobo);
  if (discountKobo <= 0) throw new ApiError(409, 'This promo gives no discount on this job.', 'PROMO_NO_DISCOUNT');
  return discountKobo;
}

/** Has this client ever had a funded job (paid/held/settled/refunded)? */
async function hasPriorFundedJob(uid: string, { excludeJobId = null, excludeReference = null }: any = {}): Promise<boolean> {
  const snap = await fb.db.collection('payments').where('clientId', '==', uid).limit(1000).get();
  let found = false;
  snap.forEach((doc: any) => {
    if (found) return;
    const p = doc.data();
    if (excludeReference && doc.id === excludeReference) return;
    if (excludeJobId && p.jobId === excludeJobId && !p.paidAt) return;
    const funded = Boolean(p.paidAt)
      || ['HELD', 'DISBURSED_PARTIAL', 'RELEASING', 'RELEASED', 'REFUNDING', 'REFUNDED', 'SPLIT_SETTLED'].includes(p.escrowStatus);
    if (funded) found = true;
  });
  return found;
}

async function loadPromo(code: any): Promise<any> {
  const normalized = normalizeCode(code);
  if (!normalized) throw new ApiError(400, 'Enter a valid promo code.', 'INVALID_PROMO_CODE');
  const snap = await fb.db.collection('promoCodes').doc(normalized).get();
  if (!snap.exists) throw new ApiError(404, 'Promo code not found.', 'PROMO_NOT_FOUND');
  return { code: normalized, promo: snap.data() };
}

/**
 * Preview validation (claims nothing): terms + first-job + counters
 * including active holds, so the preview matches what checkout will accept.
 */
async function previewPromo({ code, uid, jobId, jobValueKobo, grossTotalKobo, trade }: any): Promise<any> {
  const { code: normalized, promo } = await loadPromo(code);
  const discountKobo = checkPromoTerms(promo, { jobValueKobo, grossTotalKobo, trade });
  // A hold from this client's earlier unpaid checkout for the SAME job will
  // be superseded by a new checkout, so it must not count against limits.
  let ownHoldOnJob = 0;
  if (jobId) {
    const holdsSnap = await fb.db.collection('promoHolds').where('jobId', '==', jobId).limit(50).get();
    holdsSnap.forEach((doc: any) => {
      const hold = doc.data();
      if (hold.uid === uid && hold.code === normalized && hold.status === 'held') ownHoldOnJob += 1;
    });
  }
  if (promo.firstJobOnly) {
    const [prior, claimSnap] = await Promise.all([
      hasPriorFundedJob(uid, { excludeJobId: jobId }),
      fb.db.collection('firstJobPromoClaims').doc(uid).get(),
    ]);
    const claim = claimSnap.exists ? claimSnap.data() : null;
    const claimIsOwnJob = claim && jobId && claim.jobId === jobId && claim.status === 'held';
    if (prior || (claim && ['held', 'redeemed'].includes(claim.status) && !claimIsOwnJob)) {
      throw new ApiError(409, 'This promo is only for your first job.', 'PROMO_FIRST_JOB_ONLY');
    }
  }
  const usageSnap = await fb.db.collection('promoUserUsage').doc(usageId(normalized, uid)).get();
  const usage = usageSnap.exists ? usageSnap.data() : {};
  const userUsed = Number(usage.redeemedCount || 0) + Number(usage.heldCount || 0) - ownHoldOnJob;
  if (promo.perUserLimit && userUsed >= Number(promo.perUserLimit)) {
    throw new ApiError(409, 'You have reached the limit for this promo code.', 'PROMO_PER_USER_LIMIT');
  }
  const totalUsed = Number(promo.redeemedCount || 0) + Number(promo.heldCount || 0) - ownHoldOnJob;
  if (promo.totalLimit && totalUsed >= Number(promo.totalLimit)) {
    throw new ApiError(409, 'This promo code has been fully redeemed.', 'PROMO_TOTAL_LIMIT');
  }
  return { code: normalized, promo, discountKobo };
}

/**
 * Place a checkout hold. Counts toward limits until redeemed/released.
 * Idempotent per payment reference.
 */
async function holdPromo({ code, uid, jobId, paymentReference, jobValueKobo, grossTotalKobo, trade, holdMinutes }: any): Promise<any> {
  const normalized = normalizeCode(code);
  if (!normalized) throw new ApiError(400, 'Enter a valid promo code.', 'INVALID_PROMO_CODE');
  return withLock(promoLockKey(normalized), async () => {
    const promoRef = fb.db.collection('promoCodes').doc(normalized);
    const holdRef = fb.db.collection('promoHolds').doc(paymentReference);
    const usageRef = fb.db.collection('promoUserUsage').doc(usageId(normalized, uid));
    const claimRef = fb.db.collection('firstJobPromoClaims').doc(uid);
    // First-job prior-payment check reads outside the tx; the claim doc
    // inside the tx closes the concurrent-first-checkout race.
    const promoSnap0 = await promoRef.get();
    if (!promoSnap0.exists) throw new ApiError(404, 'Promo code not found.', 'PROMO_NOT_FOUND');
    const promo0 = promoSnap0.data();
    checkPromoTerms(promo0, { jobValueKobo, grossTotalKobo, trade }); // terms pre-check; discount recomputed in tx
    if (promo0.firstJobOnly && await hasPriorFundedJob(uid, { excludeJobId: jobId, excludeReference: paymentReference })) {
      throw new ApiError(409, 'This promo is only for your first job.', 'PROMO_FIRST_JOB_ONLY');
    }
    let hold: any = null;
    await fb.db.runTransaction(async (tx: any) => {
      const [promoSnap, holdSnap, usageSnap, claimSnap] = await Promise.all([
        tx.get(promoRef), tx.get(holdRef), tx.get(usageRef), tx.get(claimRef),
      ]);
      if (!promoSnap.exists) throw new ApiError(404, 'Promo code not found.', 'PROMO_NOT_FOUND');
      const promo = promoSnap.data();
      if (holdSnap.exists) {
        const existing = holdSnap.data();
        if (existing.code !== normalized || existing.uid !== uid) {
          throw new ApiError(409, 'This payment already has a different promo hold.', 'PROMO_HOLD_CONFLICT');
        }
        if (['held', 'redeemed'].includes(existing.status)) {
          hold = { id: paymentReference, ...existing, alreadyHeld: true };
          return;
        }
        throw new ApiError(409, `Promo hold is ${existing.status}; start a new checkout.`, 'PROMO_HOLD_CLOSED');
      }
      const discount = checkPromoTerms(promo, { jobValueKobo, grossTotalKobo, trade });
      const usage = usageSnap.exists ? usageSnap.data() : {};
      const userUsed = Number(usage.redeemedCount || 0) + Number(usage.heldCount || 0);
      if (promo.perUserLimit && userUsed >= Number(promo.perUserLimit)) {
        throw new ApiError(409, 'You have reached the limit for this promo code.', 'PROMO_PER_USER_LIMIT');
      }
      const totalUsed = Number(promo.redeemedCount || 0) + Number(promo.heldCount || 0);
      if (promo.totalLimit && totalUsed >= Number(promo.totalLimit)) {
        throw new ApiError(409, 'This promo code has been fully redeemed.', 'PROMO_TOTAL_LIMIT');
      }
      if (promo.firstJobOnly) {
        const claim = claimSnap.exists ? claimSnap.data() : null;
        if (claim && ['held', 'redeemed'].includes(claim.status) && claim.paymentReference !== paymentReference) {
          throw new ApiError(409, 'This promo is only for your first job.', 'PROMO_FIRST_JOB_ONLY');
        }
        tx.set(claimRef, {
          uid, code: normalized, paymentReference, jobId: jobId || null,
          status: 'held', updatedAt: now(),
        }, { merge: true });
      }
      const expiresAt = new Date(Date.now() + (holdMinutes || 24 * 60) * 60 * 1000).toISOString();
      hold = {
        code: normalized, uid, jobId: jobId || null, paymentReference,
        discountKobo: discount, status: 'held', expiresAt,
        createdAt: now(), updatedAt: now(),
      };
      tx.set(holdRef, hold);
      tx.update(promoRef, { heldCount: Number(promo.heldCount || 0) + 1, updatedAt: now() });
      tx.set(usageRef, {
        code: normalized, uid,
        heldCount: Number(usage.heldCount || 0) + 1,
        redeemedCount: Number(usage.redeemedCount || 0),
        updatedAt: now(),
      }, { merge: true });
      hold = { id: paymentReference, ...hold };
    });
    return hold;
  });
}

/** Release a hold (abandoned / superseded / expired checkout). */
async function releaseHold(paymentReference: string, reason: string = 'released'): Promise<any> {
  const holdRef = fb.db.collection('promoHolds').doc(paymentReference);
  const snap = await holdRef.get();
  if (!snap.exists) return { released: false, reason: 'not_found' };
  const { code, uid } = snap.data();
  return withLock(promoLockKey(code), async () => {
    let result: any = { released: false };
    await fb.db.runTransaction(async (tx: any) => {
      const promoRef = fb.db.collection('promoCodes').doc(code);
      const usageRef = fb.db.collection('promoUserUsage').doc(usageId(code, uid));
      const claimRef = fb.db.collection('firstJobPromoClaims').doc(uid);
      const [holdSnap, promoSnap, usageSnap, claimSnap] = await Promise.all([
        tx.get(holdRef), tx.get(promoRef), tx.get(usageRef), tx.get(claimRef),
      ]);
      if (!holdSnap.exists) { result = { released: false, reason: 'not_found' }; return; }
      const hold = holdSnap.data();
      if (hold.status !== 'held') { result = { released: false, reason: hold.status }; return; }
      const status = reason === 'expired' ? 'expired' : 'released';
      tx.update(holdRef, { status, releasedAt: now(), releaseReason: reason, updatedAt: now() });
      if (promoSnap.exists) {
        tx.update(promoRef, {
          heldCount: Math.max(Number(promoSnap.data().heldCount || 0) - 1, 0),
          updatedAt: now(),
        });
      }
      if (usageSnap.exists) {
        tx.update(usageRef, {
          heldCount: Math.max(Number(usageSnap.data().heldCount || 0) - 1, 0),
          updatedAt: now(),
        });
      }
      const claim = claimSnap.exists ? claimSnap.data() : null;
      if (claim && claim.paymentReference === paymentReference && claim.status === 'held') {
        tx.update(claimRef, { status, updatedAt: now() });
      }
      result = { released: true, status };
    });
    return result;
  });
}

/** Load promo claim docs inside a caller's transaction (escrow confirm). */
async function loadClaimForTx(tx: any, payment: DocData): Promise<any> {
  if (!payment.promoCode) return null;
  const code = payment.promoCode;
  const promoRef = fb.db.collection('promoCodes').doc(code);
  const holdRef = fb.db.collection('promoHolds').doc(payment.reference);
  const redemptionRef = fb.db.collection('promoRedemptions').doc(payment.reference);
  const usageRef = fb.db.collection('promoUserUsage').doc(usageId(code, payment.clientId));
  const claimRef = fb.db.collection('firstJobPromoClaims').doc(payment.clientId);
  const [promoSnap, holdSnap, redemptionSnap, usageSnap, claimSnap] = await Promise.all([
    tx.get(promoRef), tx.get(holdRef), tx.get(redemptionRef), tx.get(usageRef), tx.get(claimRef),
  ]);
  return {
    code, promoRef, holdRef, redemptionRef, usageRef, claimRef,
    promo: promoSnap.exists ? promoSnap.data() : null,
    hold: holdSnap.exists ? holdSnap.data() : null,
    redemption: redemptionSnap.exists ? redemptionSnap.data() : null,
    usage: usageSnap.exists ? usageSnap.data() : {},
    claim: claimSnap.exists ? claimSnap.data() : null,
  };
}

/**
 * Claim redemption inside the caller's transaction. Converts this payment's
 * hold when present; if the hold lapsed, claims fresh capacity — failing
 * honestly (409) rather than honouring a discount beyond the limits.
 */
function applyClaimInTx(tx: any, loaded: any, payment: DocData): DocData {
  if (!loaded) return { redeemedKobo: 0 };
  const {
    code, promoRef, holdRef, redemptionRef, usageRef, claimRef, promo, hold, redemption, usage, claim,
  } = loaded;
  const discountKobo = Number(payment.promoDiscountKobo || 0);
  if (redemption) return { redeemedKobo: discountKobo, alreadyRedeemed: true };
  if (!promo) throw new ApiError(409, 'Promo code no longer exists; payment cannot be applied with this discount.', 'PROMO_NOT_FOUND');
  if (promo.active === false) throw new ApiError(409, 'This promo code was deactivated before payment confirmed.', 'PROMO_INACTIVE');
  const ends = dateOf(promo.endsAt);
  const holdExpiresAt = hold ? dateOf(hold.expiresAt) : null;
  const holdActive = hold && hold.status === 'held'
    && !(holdExpiresAt && holdExpiresAt <= new Date());
  // A live hold guarantees the slot even if the promo window just ended;
  // a lapsed hold must re-qualify against window + limits.
  if (!holdActive && ends && new Date() > ends) {
    throw new ApiError(409, 'This promo code expired before payment confirmed.', 'PROMO_EXPIRED');
  }
  const heldByThis = hold && hold.status === 'held' ? 1 : 0;
  const totalUsedExcludingThis = Number(promo.redeemedCount || 0) + Number(promo.heldCount || 0) - heldByThis;
  if (promo.totalLimit && totalUsedExcludingThis >= Number(promo.totalLimit)) {
    throw new ApiError(409, 'This promo code has been fully redeemed.', 'PROMO_TOTAL_LIMIT');
  }
  const userUsedExcludingThis = Number(usage.redeemedCount || 0) + Number(usage.heldCount || 0) - heldByThis;
  if (promo.perUserLimit && userUsedExcludingThis >= Number(promo.perUserLimit)) {
    throw new ApiError(409, 'You have reached the limit for this promo code.', 'PROMO_PER_USER_LIMIT');
  }
  if (promo.firstJobOnly && claim && ['held', 'redeemed'].includes(claim.status)
    && claim.paymentReference !== payment.reference) {
    throw new ApiError(409, 'This promo is only for your first job.', 'PROMO_FIRST_JOB_ONLY');
  }
  tx.update(promoRef, {
    heldCount: Math.max(Number(promo.heldCount || 0) - heldByThis, 0),
    redeemedCount: Number(promo.redeemedCount || 0) + 1,
    updatedAt: now(),
  });
  tx.set(usageRef, {
    code, uid: payment.clientId,
    heldCount: Math.max(Number(usage.heldCount || 0) - heldByThis, 0),
    redeemedCount: Number(usage.redeemedCount || 0) + 1,
    updatedAt: now(),
  }, { merge: true });
  if (hold) tx.update(holdRef, { status: 'redeemed', redeemedAt: now(), updatedAt: now() });
  tx.set(redemptionRef, {
    code, uid: payment.clientId, jobId: payment.jobId || null,
    paymentReference: payment.reference, discountKobo,
    redeemedAt: now(), createdAt: now(),
  });
  if (promo.firstJobOnly) {
    tx.set(claimRef, {
      uid: payment.clientId, code, paymentReference: payment.reference,
      jobId: payment.jobId || null, status: 'redeemed', updatedAt: now(),
    }, { merge: true });
  }
  Logger.info(`Promo ${code} redeemed on ${payment.reference}: ${discountKobo} kobo`);
  return { redeemedKobo: discountKobo };
}

/* ---------------- admin CRUD ---------------- */

async function createPromo(body: any, adminUid: string): Promise<any> {
  const input = validatePromoInput(body);
  return withLock(promoLockKey(input.code), async () => {
    const ref = fb.db.collection('promoCodes').doc(input.code);
    let created: any = null;
    await fb.db.runTransaction(async (tx: any) => {
      const snap = await tx.get(ref);
      if (snap.exists) throw new ApiError(409, 'A promo with this code already exists.', 'PROMO_EXISTS');
      created = {
        ...input, redeemedCount: 0, heldCount: 0,
        createdBy: adminUid, createdAt: now(), updatedAt: now(),
      };
      tx.set(ref, created);
    });
    return promoView(created);
  });
}

async function updatePromo(code: any, body: any, adminUid: string): Promise<any> {
  const normalized = normalizeCode(code);
  if (!normalized) throw new ApiError(400, 'Enter a valid promo code.', 'INVALID_PROMO_CODE');
  return withLock(promoLockKey(normalized), async () => {
    const ref = fb.db.collection('promoCodes').doc(normalized);
    let updated: any = null;
    await fb.db.runTransaction(async (tx: any) => {
      const snap = await tx.get(ref);
      if (!snap.exists) throw new ApiError(404, 'Promo code not found.', 'PROMO_NOT_FOUND');
      const existing = snap.data();
      const input = validatePromoInput({ ...body, code: normalized }, { existing });
      updated = {
        ...existing, ...input,
        updatedBy: adminUid, updatedAt: now(),
      };
      tx.set(ref, updated, { merge: true });
    });
    return promoView(updated);
  });
}

async function listPromos() {
  const snap = await fb.db.collection('promoCodes').limit(500).get();
  const rows = snap.docs.map((d: any) => promoView(d.data()));
  rows.sort((a: any, b: any) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
  return rows;
}

/** Cron: references whose holds expired while still held. */
async function expiredHoldReferences(at: Date = new Date()): Promise<string[]> {
  const snap = await fb.db.collection('promoHolds').limit(1000).get();
  const refs: string[] = [];
  snap.forEach((doc: any) => {
    const hold = doc.data();
    const expiresAt = dateOf(hold.expiresAt);
    if (hold.status === 'held' && expiresAt && expiresAt <= at) refs.push(doc.id);
  });
  return refs;
}


export const PromoService: Record<string, any> = {
  normalizeCode,
  promoView,
  validatePromoInput,
  discountFor,
  checkPromoTerms,
  previewPromo,
  holdPromo,
  releaseHold,
  loadClaimForTx,
  applyClaimInTx,
  createPromo,
  updatePromo,
  listPromos,
  expiredHoldReferences,
  hasPriorFundedJob,
};

export { promoLockKey };
