import { fb, DocData } from '../db';
import { ApiError } from '../errors';
import { toIso } from '../helpers';
import { normalizePayment } from './earnings';
import * as Scheduling from './scheduling';
import * as Trust from './trust';
import * as ArtivaPro from './artivaPro';
import * as Materials from './materials';
import * as Guarantee from './guarantee';
import * as Academy from './academy';

/**
 * Admin analytics + operations queues.
 *
 * Everything is derived from stored job/payment/proforma/dispute/user
 * records — nothing is invented. Money is integer kobo (naira mirrors are
 * kobo/100). Day boundaries are Africa/Lagos. Legacy payments missing core
 * amounts are flagged incomplete and excluded from money totals (same
 * honesty pattern as services/earnings); derived breakdown fields are
 * counted in data_quality.
 *
 * Queries are bounded plain-collection reads (limit QUERY_LIMIT) with
 * in-memory filtering/aggregation, so no Firestore composite index is
 * required; `truncated` flags any collection that hit the bound.
 *
 * Definitions:
 * - GMV: job value of payments actually paid in the period (paidAt),
 *   gross — a later refund does not remove it from GMV.
 * - Platform revenue: platform fee + commission actually kept (at each
 *   job's snapshotted rate — Free 10% / Artiva Pro rate frozen at payment
 *   confirmation) minus the
 *   platform-funded promo discount, counted when escrow settles RELEASED
 *   or SPLIT_SETTLED (can be negative on a heavily discounted job). Refunds
 *   return fee + commission and extinguish the promo, so refunded payments
 *   contribute no revenue. Held payments contribute nothing until settle.
 * - Wallet: credits issued (admin grants + referral rewards), redeemed
 *   (checkout debits) and expired come from the append-only wallet ledger;
 *   liability outstanding is derived from unexpired credit lots plus
 *   reserved amounts. Refund re-credits are reported separately.
 * - Escrow held (current): gross balance still held for HELD payments
 *   (total paid minus proforma already disbursed), as of now.
 * - Payouts released: artisan net paid on release + artisan share on
 *   split settlement. Refunds: client money returned (full refunds +
 *   client share of splits).
 */

const QUERY_LIMIT = 5000;
const EXPORT_ROW_CAP = 5000;
const MAX_RANGE_DAYS = 366;
const DAY_MS = 24 * 60 * 60 * 1000;
const HELD_STATES = ['HELD', 'DISBURSED_PARTIAL'];

// Ops thresholds.
const STALE_EXECUTION_MS = 30 * 60 * 1000; // RELEASING/REFUNDING/processing normally take seconds
const HELD_COMPLETED_MS = 24 * 60 * 60 * 1000; // completed job still HELD after a day
const HELD_MAX_MS = 7 * DAY_MS; // any escrow held longer than a week is stuck
const EXPIRING_SOON_MS = 24 * 60 * 60 * 1000; // recurring payment / quote deadlines

const koboOf = (naira: any): number | null => {
  const n = Number(naira);
  return Number.isFinite(n) ? Math.round(n * 100) : null;
};
const nairaOf = (kobo: any): number => Math.round(kobo) / 100;

function dateOf(value: any): any {
  if (!value) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  if (typeof value.toDate === 'function') {
    const d = value.toDate();
    return d instanceof Date && !Number.isNaN(d.getTime()) ? d : null;
  }
  if (typeof value._seconds === 'number') return new Date(value._seconds * 1000);
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

/* ---------------- Range parsing (Africa/Lagos days) ---------------- */

function parseLagosDate(value: any, field: any): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || '').trim());
  if (!m) throw new ApiError(400, `${field} must be a YYYY-MM-DD date (Africa/Lagos).`, 'INVALID_DATE_RANGE');
  const [, y, mo, d] = m.map(Number);
  const probe = new Date(Date.UTC(y, mo - 1, d));
  if (probe.getUTCFullYear() !== y || probe.getUTCMonth() !== mo - 1 || probe.getUTCDate() !== d) {
    throw new ApiError(400, `${field} is not a real calendar date.`, 'INVALID_DATE_RANGE');
  }
  return `${m[1]}-${m[2]}-${m[3]}`;
}

/**
 * Parse ?from=&to= as inclusive Lagos dates. Default: last 30 Lagos days
 * including today. Max span 366 days. Returns UTC instants [start, end)
 * plus the previous equal-length period for deltas.
 */
function parseRange(query: any = {}, now: any = new Date()): DocData {
  const today = Scheduling.lagosDateStr(now);
  const to = query.to ? parseLagosDate(query.to, 'to') : today;
  const from = query.from ? parseLagosDate(query.from, 'from') : Scheduling.addDaysToDateStr(to, -29);
  if (from > to) throw new ApiError(400, 'from must be on or before to.', 'INVALID_DATE_RANGE');
  const start = Scheduling.localToUtc(from, '00:00');
  const end = Scheduling.localToUtc(Scheduling.addDaysToDateStr(to, 1), '00:00');
  const days = Math.round((end.getTime() - start.getTime()) / DAY_MS);
  if (days > MAX_RANGE_DAYS) {
    throw new ApiError(400, `Date range cannot exceed ${MAX_RANGE_DAYS} days.`, 'INVALID_DATE_RANGE');
  }
  const prevEnd = start;
  const prevStart = new Date(start.getTime() - days * DAY_MS);
  return {
    from, to, days, start, end,
    previous: {
      from: Scheduling.lagosDateStr(prevStart),
      to: Scheduling.addDaysToDateStr(from, -1),
      start: prevStart, end: prevEnd,
    },
  };
}

const inRange = (date: any, start: any, end: any): boolean => Boolean(date) && date >= start && date < end;

/* ---------------- Bounded loading + normalization ---------------- */

async function loadCollection(name: any): Promise<DocData> {
  const snap = await fb.db.collection(name).limit(QUERY_LIMIT).get();
  return {
    docs: snap.docs.map((d: any) => ({ id: d.id, data: d.data() })),
    truncated: snap.size >= QUERY_LIMIT,
  };
}

async function loadCollections(names: any): Promise<DocData> {
  const entries = await Promise.all(names.map(async (name: any) => [name, await loadCollection(name)]));
  const data: Record<string, any> = {};
  const truncated: Record<string, any> = {};
  for (const [name, result] of entries) {
    data[name] = result.docs;
    truncated[name] = result.truncated;
  }
  return { data, truncated };
}

const isDisbursedProforma = (p: any): boolean => ['disbursed', 'confirmed'].includes(p.payoutStatus);

function tradeOf(job: any): string {
  return String(job?.trade || job?.trade_needed || '').trim() || 'Unknown';
}

/** 'Life Camp (Abuja)' -> { cityArea:'Life Camp (Abuja)', city:'Abuja' } */
function locationOf(job: any): DocData {
  const raw = job?.location_details ?? job?.location ?? null;
  if (raw && typeof raw === 'object') {
    const city = String(raw.city || '').trim();
    const area = String(raw.area || raw.name || '').trim();
    const label = [area, city].filter(Boolean).join(', ') || String(raw.address || '').trim();
    return { cityArea: label || 'Unknown', city: city || label || 'Unknown' };
  }
  const label = String(raw || '').trim();
  if (!label) return { cityArea: 'Unknown', city: 'Unknown' };
  const m = /^(.*?)\s*\(([^)]+)\)\s*$/.exec(label);
  return { cityArea: label, city: m ? m[2].trim() : label };
}

/**
 * Normalize raw collections into analytics-ready records. Payments reuse
 * the earnings normalizer (incomplete/derived honesty included).
 */
function prepare(data: DocData): any {
  const jobs = new Map();
  for (const { id, data: j } of data.jobs || []) {
    const loc = locationOf(j);
    jobs.set(id, {
      id,
      raw: j,
      clientId: j.clientId || j.client_id || null,
      artisanId: j.artisanId || j.artisan_id || null,
      trade: tradeOf(j),
      title: j.title || null,
      cityArea: loc.cityArea,
      city: loc.city,
      status: j.status || 'open',
      escrowStatus: j.escrowStatus || j.escrow_status || 'unfunded',
      mode: j.mode || 'match',
      catalogueStatus: j.catalogueStatus || null,
      catalogueServiceId: j.catalogueServiceId || null,
      catalogueTitle: j.catalogueSnapshot?.title || (j.mode === 'catalogue' ? j.title : null) || null,
      quoteStatus: j.quoteStatus || j.quote_status || null,
      quoteDeadline: dateOf(j.quoteDeadline || j.quote_deadline),
      budgetKobo: koboOf(j.locked_job_value ?? j.budget ?? j.job_value),
      createdAt: dateOf(j.createdAt || j.created_at),
      updatedAt: dateOf(j.updatedAt || j.updated_at),
      completedAt: dateOf(j.completedAt) || (j.status === 'completed' ? dateOf(j.updatedAt) : null),
      cancelledAt: j.status === 'cancelled' ? (dateOf(j.cancelledAt) || dateOf(j.updatedAt)) : null,
      scheduledFor: dateOf(j.scheduledFor || j.scheduled_for),
      paymentDeadline: dateOf(j.paymentDeadline),
      noResponseDeadline: dateOf(j.noResponseDeadline),
      rebookedFromJobId: j.rebookedFromJobId || null,
      recurringPlanId: j.recurringPlanId || null,
      openDisputeId: j.openDisputeId || null,
      paymentReference: j.paymentReference || null,
    });
  }

  const proformas = (data.proformas || []).map(({ id, data: p }: any) => ({
    id,
    raw: p,
    jobId: p.jobId || null,
    artisanId: p.artisanId || null,
    supplierName: p.supplier_name || p.supplierName || null,
    amountKobo: koboOf(p.total_amount ?? p.totalAmount) || 0,
    status: p.status || 'pending',
    payoutStatus: p.payoutStatus || 'pending',
    disbursed: isDisbursedProforma(p),
    createdAt: dateOf(p.createdAt),
    updatedAt: dateOf(p.updatedAt),
    disbursedAt: isDisbursedProforma(p) ? (dateOf(p.approvedAt) || dateOf(p.updatedAt) || dateOf(p.createdAt)) : null,
    lastApprovalError: p.lastApprovalError || null,
  }));
  const disbursedByJob = new Map();
  for (const p of proformas) {
    if (p.disbursed && p.jobId) disbursedByJob.set(p.jobId, (disbursedByJob.get(p.jobId) || 0) + p.amountKobo);
  }

  const payments = (data.payments || []).map(({ id, data: p }: any) => {
    const disbursedKobo = disbursedByJob.get(p.jobId) || 0;
    // normalizePayment expects disbursed proformas in kobo for the fallback.
    const n = normalizePayment(id, p, disbursedKobo);
    const job = jobs.get(n.jobId) || null;
    const settled = !n.incomplete && ['paid', 'split'].includes(n.payoutStatus);
    const settlementDate = settled ? (n.earnedAt || n.updatedAt) : null;
    const refundDate = !n.incomplete && n.clientRefundKobo > 0
      ? (n.refundedAt || dateOf(n.disputeSettlement?.decidedAt) || settlementDate || n.updatedAt)
      : null;
    return {
      ...n,
      commissionPlan: p.commissionPlan || p.commission_plan || p.breakdown?.commissionPlan || null,
      raw: p,
      job,
      trade: job ? job.trade : 'Unknown',
      cityArea: job ? job.cityArea : 'Unknown',
      city: job ? job.city : 'Unknown',
      gmvEligible: !n.incomplete && Boolean(n.paidAt)
        && !['pending', 'superseded', 'failed'].includes(n.escrowStatus)
        && n.status !== 'superseded',
      settled,
      promoDiscountKobo: n.promoDiscountKobo || 0,
      walletAppliedKobo: n.walletAppliedKobo || 0,
      cashPaidKobo: n.cashPaidKobo ?? n.totalPaidKobo,
      revenueKobo: settled ? n.platformFeeKobo + n.commissionKobo - (n.promoDiscountKobo || 0) : 0,
      settlementDate,
      refundDate,
      heldGrossKobo: !n.incomplete && HELD_STATES.includes(n.escrowStatus)
        ? Math.max(n.totalPaidKobo - n.proformaDisbursedKobo, 0) : 0,
      inFlightGrossKobo: !n.incomplete && ['RELEASING', 'REFUNDING'].includes(n.escrowStatus)
        ? Math.max(n.totalPaidKobo - n.proformaDisbursedKobo, 0) : 0,
      releaseError: p.releaseError || null,
      refundError: p.refundError || null,
    };
  });

  const disputes = (data.disputes || []).map(({ id, data: d }: any) => ({
    id,
    raw: d,
    jobId: d.jobId || null,
    clientId: d.clientId || null,
    artisanId: d.artisanId || null,
    status: d.status || 'open',
    category: d.category || null,
    decision: d.decision || null,
    executionError: d.executionError || null,
    createdAt: dateOf(d.createdAt),
    updatedAt: dateOf(d.updatedAt),
    resolvedAt: dateOf(d.resolvedAt) || dateOf(d.decision?.decidedAt)
      || (['resolved_release', 'resolved_refund', 'resolved_split', 'rejected', 'withdrawn'].includes(d.status)
        ? dateOf(d.updatedAt) : null),
  }));

  const users = (data.users || []).map(({ id, data: u }: any) => ({
    id,
    role: u.role || null,
    createdAt: dateOf(u.createdAt || u.created_at),
    referredAt: dateOf(u.referredAt),
    referralQualifiedAt: dateOf(u.referralQualifiedAt),
  }));

  const artisanProfiles = (data.artisanProfiles || []).map(({ id, data: a }: any) => ({
    id,
    raw: a,
    name: a.name || [a.first_name || a.firstName, a.last_name || a.lastName].filter(Boolean).join(' ') || null,
    trade: tradeOf(a),
    verified: Boolean(a.isVerified || a.verified),
    trustTier: a.trustTier || null,
    trustBadges: Array.isArray(a.trustBadges) ? a.trustBadges.map((b: any) => b?.id).filter(Boolean) : [],
    verificationStatus: a.verificationStatus || a.verification_status || null,
    createdAt: dateOf(a.createdAt || a.created_at),
    verifiedAt: dateOf(a.verifiedAt),
  }));

  const matches = (data.matches || []).map(({ id, data: m }: any) => ({
    id,
    jobId: m.jobId || null,
    status: m.status || null,
    date: dateOf(m.updatedAt) || dateOf(m.createdAt),
  }));

  const quotes = (data.quotes || []).map(({ id, data: q }: any) => ({
    id,
    jobId: q.jobId || null,
    artisanId: q.artisanId || null,
    status: q.status || null,
    createdAt: dateOf(q.createdAt),
  }));

  const notificationLog = (data.notificationLog || []).map(({ id, data: n }: any) => ({
    id,
    event: n.event || null,
    recipientUid: n.recipientUid || null,
    jobId: n.jobId || null,
    status: n.status || null,
    error: n.error || null,
    phoneLast4: n.phoneLast4 || null,
    createdAt: dateOf(n.createdAt),
    updatedAt: dateOf(n.updatedAt),
  }));

  const walletLedger = (data.walletLedger || []).map(({ id, data: e }: any) => ({
    id,
    uid: e.uid || null,
    type: e.type || null,
    source: e.source || null,
    amountKobo: Math.max(Number(e.amountKobo || 0), 0),
    createdAt: dateOf(e.createdAt),
  }));
  const walletLots = (data.walletLots || []).map(({ id, data: l }: any) => ({
    id,
    uid: l.uid || null,
    remainingKobo: Math.max(Number(l.remainingKobo || 0), 0),
    reservedKobo: Math.min(Math.max(Number(l.reservedKobo || 0), 0), Math.max(Number(l.remainingKobo || 0), 0)),
    expiresAt: dateOf(l.expiresAt),
  }));

  const proPayments = (data.proPayments || []).map(({ id, data: p }: any) => ({
    id,
    artisanId: p.artisanId || null,
    status: p.status || null,
    amountKobo: Math.max(Number(p.amountKobo || 0), 0),
    paidAt: dateOf(p.paidAt),
  }));
  const proSubscriptions = (data.proSubscriptions || []).map(({ id, data: sub }: any) => {
    const eff = ArtivaPro.effectiveSubscription(sub);
    return { id, status: eff.status, entitled: eff.entitled, source: sub.source || null };
  });

  return { jobs, payments, proformas, disputes, users, artisanProfiles, matches, quotes, notificationLog, walletLedger, walletLots, proPayments, proSubscriptions };
}

/* ---------------- Period metrics ---------------- */

function computePeriod(prep: any, start: any, end: any): any {
  const m = {
    gmvKobo: 0, paidCount: 0,
    revenueKobo: 0, revenueFeesKobo: 0, revenueCommissionKobo: 0, settledCount: 0,
    payoutsKobo: 0, payoutCount: 0,
    refundsKobo: 0, refundCount: 0,
    proformaDisbursedKobo: 0, proformaCount: 0,
    jobsPosted: 0, jobsMatched: 0, jobsCompleted: 0, jobsCancelled: 0,
    quoteRounds: 0, quoteAccepted: 0, quotesSubmitted: 0,
    catalogueBookings: 0, catalogueAccepted: 0, catalogueExpired: 0,
    catalogueConverted: 0, catalogueCancelled: 0,
    catalogueGmvKobo: 0, cataloguePaidCount: 0,
    catalogueRevenueKobo: 0, catalogueSettledCount: 0,
    disputes: 0,
    disputeOutcomes: { resolved_release: 0, resolved_refund: 0, resolved_split: 0, rejected: 0, withdrawn: 0 },
    newClients: 0, newArtisans: 0, verifiedInPeriod: 0,
    rebookedPosted: 0,
    referralSignups: 0, referralQualified: 0,
    promoDiscountKobo: 0, promoCount: 0,
    walletIssuedKobo: 0, walletIssuedCount: 0,
    walletRedeemedKobo: 0, walletRedeemedCount: 0,
    walletExpiredKobo: 0, walletExpiredCount: 0,
    walletRefundCreditsKobo: 0, walletRefundCreditsCount: 0,
    proRevenueKobo: 0, proPaymentCount: 0,
    proCommissionKobo: 0, freeCommissionKobo: 0,
  };

  for (const p of prep.payments) {
    if (p.incomplete) continue;
    if (p.gmvEligible && inRange(p.paidAt, start, end)) {
      m.gmvKobo += p.jobValueKobo;
      m.paidCount += 1;
      if (p.job?.mode === 'catalogue') {
        m.catalogueGmvKobo += p.jobValueKobo;
        m.cataloguePaidCount += 1;
      }
    }
    if (p.settled && inRange(p.settlementDate, start, end)) {
      m.revenueKobo += p.revenueKobo;
      m.revenueFeesKobo += p.platformFeeKobo;
      m.revenueCommissionKobo += p.commissionKobo;
      m.promoDiscountKobo += p.promoDiscountKobo;
      if (p.promoDiscountKobo > 0) m.promoCount += 1;
      m.settledCount += 1;
      if (p.job?.mode === 'catalogue') {
        m.catalogueRevenueKobo += p.revenueKobo;
        m.catalogueSettledCount += 1;
      }
      m.payoutsKobo += p.earnedKobo;
      m.payoutCount += 1;
      // Commission split by the plan snapshotted on each settled job.
      if (p.commissionPlan === 'pro') m.proCommissionKobo += p.commissionKobo;
      else m.freeCommissionKobo += p.commissionKobo;
    }
    if (p.clientRefundKobo > 0 && inRange(p.refundDate, start, end)) {
      m.refundsKobo += p.clientRefundKobo;
      m.refundCount += 1;
    }
  }

  // Artiva Pro revenue: subscription payments actually paid only —
  // comped admin grants create no proPayments row and add no revenue.
  for (const p of prep.proPayments || []) {
    if (p.status === 'paid' && inRange(p.paidAt, start, end)) {
      m.proRevenueKobo += p.amountKobo;
      m.proPaymentCount += 1;
    }
  }

  for (const e of prep.walletLedger || []) {
    if (!inRange(e.createdAt, start, end)) continue;
    if (e.type === 'credit') { m.walletIssuedKobo += e.amountKobo; m.walletIssuedCount += 1; }
    else if (e.type === 'debit') { m.walletRedeemedKobo += e.amountKobo; m.walletRedeemedCount += 1; }
    else if (e.type === 'expire') { m.walletExpiredKobo += e.amountKobo; m.walletExpiredCount += 1; }
    else if (e.type === 'refund_credit') { m.walletRefundCreditsKobo += e.amountKobo; m.walletRefundCreditsCount += 1; }
  }

  for (const p of prep.proformas) {
    if (p.disbursed && inRange(p.disbursedAt, start, end)) {
      m.proformaDisbursedKobo += p.amountKobo;
      m.proformaCount += 1;
    }
  }

  const matchedJobIds = new Set();
  for (const match of prep.matches) {
    if (match.status === 'accepted' && match.jobId && inRange(match.date, start, end)) {
      matchedJobIds.add(match.jobId);
    }
  }
  m.jobsMatched = matchedJobIds.size;

  for (const job of prep.jobs.values()) {
    if (inRange(job.createdAt, start, end)) {
      m.jobsPosted += 1;
      if (job.rebookedFromJobId) m.rebookedPosted += 1;
      if (job.mode === 'quotes') {
        m.quoteRounds += 1;
        if (job.quoteStatus === 'accepted') m.quoteAccepted += 1;
      }
      if (job.mode === 'catalogue' || job.catalogueServiceId) {
        m.catalogueBookings += 1;
        if (job.catalogueStatus === 'accepted') m.catalogueAccepted += 1;
        else if (job.catalogueStatus === 'expired') m.catalogueExpired += 1;
        else if (job.catalogueStatus === 'converted') m.catalogueConverted += 1;
        else if (job.catalogueStatus === 'cancelled') m.catalogueCancelled += 1;
      }
    }
    if (inRange(job.completedAt, start, end)) m.jobsCompleted += 1;
    if (inRange(job.cancelledAt, start, end)) m.jobsCancelled += 1;
  }

  for (const q of prep.quotes) {
    if (inRange(q.createdAt, start, end)) m.quotesSubmitted += 1;
  }

  for (const d of prep.disputes) {
    if (inRange(d.createdAt, start, end)) m.disputes += 1;
    if (Object.prototype.hasOwnProperty.call(m.disputeOutcomes, d.status) && inRange(d.resolvedAt, start, end)) {
      (m.disputeOutcomes as Record<string, number>)[d.status] += 1;
    }
  }

  for (const u of prep.users) {
    if (u.role === 'client' && inRange(u.createdAt, start, end)) m.newClients += 1;
    if (inRange(u.referredAt, start, end)) m.referralSignups += 1;
    if (inRange(u.referralQualifiedAt, start, end)) m.referralQualified += 1;
  }
  for (const a of prep.artisanProfiles) {
    if (inRange(a.createdAt, start, end)) m.newArtisans += 1;
    if (inRange(a.verifiedAt, start, end)) m.verifiedInPeriod += 1;
  }

  return m;
}

const deltaPercent = (current: any, previous: any): any => (previous > 0
  ? Math.round(((current - previous) / previous) * 1000) / 10
  : (current === 0 ? 0 : null));

function moneyKpi(currentKobo: any, previousKobo: any, count?: any): DocData {
  return {
    kobo: currentKobo,
    naira: nairaOf(currentKobo),
    ...(count !== undefined ? { count } : {}),
    previous_kobo: previousKobo,
    delta_kobo: currentKobo - previousKobo,
    delta_percent: deltaPercent(currentKobo, previousKobo),
  };
}

function countKpi(current: any, previous: any): DocData {
  return {
    value: current,
    previous,
    delta: current - previous,
    delta_percent: deltaPercent(current, previous),
  };
}

function rateKpi(numerator: any, denominator: any, prevNumerator: any, prevDenominator: any): DocData {
  const pct = (n: any, d: any) => (d > 0 ? Math.round((n / d) * 1000) / 10 : 0);
  const value = pct(numerator, denominator);
  const previousValue = pct(prevNumerator, prevDenominator);
  return {
    value,
    numerator,
    denominator,
    previous_value: previousValue,
    delta_points: Math.round((value - previousValue) * 10) / 10,
  };
}

function buildSeries(prep: any, range: any): DocData[] {
  const byDate = new Map();
  for (let i = 0; i < range.days; i += 1) {
    const date = Scheduling.addDaysToDateStr(range.from, i);
    byDate.set(date, {
      date, gmvKobo: 0, revenueKobo: 0, payoutsKobo: 0, refundsKobo: 0,
      jobsPosted: 0, jobsCompleted: 0,
    });
  }
  const bucket = (date: any) => (date ? byDate.get(Scheduling.lagosDateStr(date)) : null);
  for (const p of prep.payments) {
    if (p.incomplete) continue;
    if (p.gmvEligible) { const b = bucket(p.paidAt); if (b) b.gmvKobo += p.jobValueKobo; }
    if (p.settled) {
      const b = bucket(p.settlementDate);
      if (b) { b.revenueKobo += p.revenueKobo; b.payoutsKobo += p.earnedKobo; }
    }
    if (p.clientRefundKobo > 0) { const b = bucket(p.refundDate); if (b) b.refundsKobo += p.clientRefundKobo; }
  }
  for (const job of prep.jobs.values()) {
    const posted = bucket(job.createdAt);
    if (posted) posted.jobsPosted += 1;
    const completed = bucket(job.completedAt);
    if (completed) completed.jobsCompleted += 1;
  }
  return [...byDate.values()].map((b: any) => ({
    date: b.date,
    gmv_kobo: b.gmvKobo, gmv_naira: nairaOf(b.gmvKobo),
    revenue_kobo: b.revenueKobo, revenue_naira: nairaOf(b.revenueKobo),
    payouts_kobo: b.payoutsKobo, refunds_kobo: b.refundsKobo,
    jobs_posted: b.jobsPosted, jobs_completed: b.jobsCompleted,
  }));
}

function buildBreakdowns(prep: any, range: any): DocData {
  const { start, end } = range;
  const group = (keyOf: any) => {
    const map = new Map();
    const row = (key: any, extra: any) => {
      if (!map.has(key)) {
        map.set(key, { ...extra, jobs_posted: 0, completed: 0, gmvKobo: 0, revenueKobo: 0 });
      }
      return map.get(key);
    };
    for (const job of prep.jobs.values()) {
      if (!inRange(job.createdAt, start, end)) continue;
      const r = row(keyOf(job), keyOf.extra(job));
      r.jobs_posted += 1;
      if (job.status === 'completed') r.completed += 1;
    }
    for (const p of prep.payments) {
      if (p.incomplete) continue;
      if (p.gmvEligible && inRange(p.paidAt, start, end)) {
        row(keyOf(p), keyOf.extra(p)).gmvKobo += p.jobValueKobo;
      }
      if (p.settled && inRange(p.settlementDate, start, end)) {
        row(keyOf(p), keyOf.extra(p)).revenueKobo += p.revenueKobo;
      }
    }
    return [...map.values()]
      .sort((a: any, b: any) => b.gmvKobo - a.gmvKobo || b.jobs_posted - a.jobs_posted)
      .slice(0, 20)
      .map(({ gmvKobo, revenueKobo, ...rest }: any) => ({
        ...rest,
        gmv_kobo: gmvKobo, gmv_naira: nairaOf(gmvKobo),
        revenue_kobo: revenueKobo, revenue_naira: nairaOf(revenueKobo),
      }));
  };
  const byTradeKey = Object.assign((x: any) => x.trade, { extra: (x: any) => ({ trade: x.trade }) });
  const byCityKey = Object.assign((x: any) => x.cityArea, {
    extra: (x: any) => ({ city_area: x.cityArea, city: x.city }),
  });

  const statusCounts = new Map();
  for (const job of prep.jobs.values()) {
    if (!inRange(job.createdAt, start, end)) continue;
    statusCounts.set(job.status, (statusCounts.get(job.status) || 0) + 1);
  }
  const outcomeCounts = new Map();
  for (const p of prep.payments) {
    if (p.incomplete || !p.gmvEligible || !inRange(p.paidAt, start, end)) continue;
    const outcome = p.payoutStatus;
    if (!outcomeCounts.has(outcome)) outcomeCounts.set(outcome, { outcome, count: 0, amountKobo: 0 });
    const row = outcomeCounts.get(outcome);
    row.count += 1;
    row.amountKobo += p.totalPaidKobo;
  }

  const catalogueByService = new Map();
  const catalogueRow = (serviceId: any, title: any) => {
    const key = serviceId || 'unknown';
    if (!catalogueByService.has(key)) {
      catalogueByService.set(key, {
        service_id: key, title: title || key,
        bookings: 0, accepted: 0, completed: 0, gmvKobo: 0, revenueKobo: 0,
      });
    }
    return catalogueByService.get(key);
  };
  for (const job of prep.jobs.values()) {
    if ((job.mode !== 'catalogue' && !job.catalogueServiceId) || !inRange(job.createdAt, start, end)) continue;
    const r = catalogueRow(job.catalogueServiceId, job.catalogueTitle);
    r.bookings += 1;
    if (job.catalogueStatus === 'accepted') r.accepted += 1;
    if (job.status === 'completed') r.completed += 1;
  }
  for (const p of prep.payments) {
    if (p.incomplete || p.job?.mode !== 'catalogue') continue;
    if (p.gmvEligible && inRange(p.paidAt, start, end)) {
      catalogueRow(p.job.catalogueServiceId, p.job.catalogueTitle).gmvKobo += p.jobValueKobo;
    }
    if (p.settled && inRange(p.settlementDate, start, end)) {
      catalogueRow(p.job.catalogueServiceId, p.job.catalogueTitle).revenueKobo += p.revenueKobo;
    }
  }

  return {
    by_catalogue_service: [...catalogueByService.values()]
      .sort((a: any, b: any) => b.gmvKobo - a.gmvKobo || b.bookings - a.bookings)
      .slice(0, 20)
      .map(({ gmvKobo, revenueKobo, ...rest }: any) => ({
        ...rest,
        gmv_kobo: gmvKobo, gmv_naira: nairaOf(gmvKobo),
        revenue_kobo: revenueKobo, revenue_naira: nairaOf(revenueKobo),
      })),
    by_trade: group(byTradeKey),
    by_city_area: group(byCityKey),
    by_job_status: [...statusCounts.entries()]
      .map(([status, count]: any) => ({ status, count }))
      .sort((a: any, b: any) => b.count - a.count),
    by_payment_outcome: [...outcomeCounts.values()]
      .map(({ amountKobo, ...rest }: any) => ({
        ...rest, amount_kobo: amountKobo, amount_naira: nairaOf(amountKobo),
      }))
      .sort((a: any, b: any) => b.count - a.count),
  };
}

function currentSnapshot(prep: any): DocData {
  const users = { total: prep.users.length, clients: 0, artisans: prep.artisanProfiles.length, admins: 0, verified_artisans: 0 };
  for (const u of prep.users) {
    if (u.role === 'client') users.clients += 1;
    if (u.role === 'admin') users.admins += 1;
  }
  for (const a of prep.artisanProfiles) if (a.verified) users.verified_artisans += 1;
  // Trust tier distribution (stored tier; verified/unverified fallback for
  // profiles not yet recomputed — same rule as the public payload).
  const trustTiers = Object.fromEntries(Trust.TIERS.map((name: any) => [name, 0]));
  const trustBadges: Record<string, number> = {};
  for (const a of prep.artisanProfiles) {
    const tier = !a.verified ? 'unverified'
      : (Trust.TIERS.includes(a.trustTier) ? a.trustTier : 'verified');
    trustTiers[tier] += 1;
    for (const badgeId of a.trustBadges) trustBadges[badgeId] = (trustBadges[badgeId] || 0) + 1;
  }
  const jobsByStatus: Record<string, number> = {};
  for (const job of prep.jobs.values()) jobsByStatus[job.status] = (jobsByStatus[job.status] || 0) + 1;
  const openDisputes = prep.disputes
    .filter((d: any) => ['open', 'under_review', 'pending_execution'].includes(d.status)).length;
  let heldKobo = 0; let heldCount = 0; let inFlightKobo = 0; let inFlightCount = 0;
  for (const p of prep.payments) {
    if (p.heldGrossKobo > 0 || (!p.incomplete && HELD_STATES.includes(p.escrowStatus))) {
      heldKobo += p.heldGrossKobo; heldCount += 1;
    }
    if (!p.incomplete && ['RELEASING', 'REFUNDING'].includes(p.escrowStatus)) {
      inFlightKobo += p.inFlightGrossKobo; inFlightCount += 1;
    }
  }
  const at = new Date();
  let walletAvailableKobo = 0; let walletReservedKobo = 0;
  for (const lot of prep.walletLots || []) {
    walletReservedKobo += lot.reservedKobo;
    if (!lot.expiresAt || lot.expiresAt > at) {
      walletAvailableKobo += Math.max(lot.remainingKobo - lot.reservedKobo, 0);
    }
  }
  return {
    users,
    trust_tiers: trustTiers,
    trust_badges: trustBadges,
    jobs_by_status: jobsByStatus,
    wallet_liability: {
      kobo: walletAvailableKobo + walletReservedKobo,
      naira: nairaOf(walletAvailableKobo + walletReservedKobo),
      available_kobo: walletAvailableKobo,
      reserved_kobo: walletReservedKobo,
    },
    open_disputes: openDisputes,
    escrow_held: { kobo: heldKobo, naira: nairaOf(heldKobo), count: heldCount },
    escrow_in_flight: { kobo: inFlightKobo, naira: nairaOf(inFlightKobo), count: inFlightCount },
  };
}

function dataQuality(prep: any, truncated: any): DocData {
  const incomplete = prep.payments.filter((p: any) => p.incomplete).length;
  const derived = prep.payments.filter((p: any) => !p.incomplete && p.derivedFields.length > 0).length;
  const missingPaidAt = prep.payments.filter((p: any) => !p.incomplete && !p.paidAt
    && ['paid', 'refunded'].includes(p.status)).length;
  const notes = [];
  if (incomplete > 0) notes.push(`${incomplete} legacy payment record(s) missing job value/amount are excluded from money totals.`);
  if (derived > 0) notes.push(`${derived} payment record(s) use derived fee/commission breakdowns (missing stored fields).`);
  if (missingPaidAt > 0) notes.push(`${missingPaidAt} paid payment(s) have no paid date and are excluded from GMV.`);
  const truncatedNames = Object.entries(truncated).filter(([, v]: any) => v).map(([k]: any) => k);
  if (truncatedNames.length) {
    notes.push(`Query bound (${QUERY_LIMIT}) reached for: ${truncatedNames.join(', ')} — figures may be partial.`);
  }
  return {
    incomplete_records: incomplete,
    derived_field_records: derived,
    missing_paid_at_records: missingPaidAt,
    truncated,
    truncated_any: truncatedNames.length > 0,
    query_limit: QUERY_LIMIT,
    notes,
  };
}

async function getAnalytics(query: any = {}, now: any = new Date()): Promise<DocData> {
  const range = parseRange(query, now);
  const { data, truncated } = await loadCollections([
    'jobs', 'payments', 'proformas', 'disputes', 'users', 'artisanProfiles', 'matches', 'quotes', 'walletLedger', 'walletLots',
    'proPayments', 'proSubscriptions', 'materialsOrders',
    'guaranteeFundLedger', 'guaranteeClaims',
    'academyModules', 'academyProgress', 'academyAttempts',
  ]);
  const prep = prepare(data);
  const cur = computePeriod(prep, range.start, range.end);
  const prev = computePeriod(prep, range.previous.start, range.previous.end);
  const current = currentSnapshot(prep);
  const materialsCur = Materials.summarizeMaterials(
    data.materialsOrders || [], { start: range.start, end: range.end },
  );
  const materialsPrev = Materials.summarizeMaterials(
    data.materialsOrders || [], { start: range.previous.start, end: range.previous.end },
  );
  const guaranteeLedger = (data.guaranteeFundLedger || []).map(({ id, data: e }: any) => ({ id, ...e }));
  const guaranteeClaims = (data.guaranteeClaims || []).map(({ id, data: c }: any) => ({ id, ...c }));
  const guaranteePayments = (data.payments || []).map(({ data: pay }: any) => pay);
  const guaranteeCur = Guarantee.summarize(
    guaranteeLedger, guaranteeClaims, guaranteePayments,
    { start: range.start, end: range.end },
  );
  const guaranteePrev = Guarantee.summarize(
    guaranteeLedger, guaranteeClaims, guaranteePayments,
    { start: range.previous.start, end: range.previous.end },
  );
  const academy = Academy.summarizeAcademy(
    data.academyModules || [], data.academyProgress || [], data.academyAttempts || [],
    { start: range.start, end: range.end },
  );

  const avgJobValueKobo = cur.paidCount > 0 ? Math.round(cur.gmvKobo / cur.paidCount) : 0;
  const prevAvgJobValueKobo = prev.paidCount > 0 ? Math.round(prev.gmvKobo / prev.paidCount) : 0;

  // Legacy all-time fields (admin dashboard compat), with corrected
  // revenue semantics: fees/commission count only once actually kept.
  let legacyCommissionKobo = 0; let legacyFeesKobo = 0; let legacyVolumeKobo = 0; let legacyPromoKobo = 0;
  for (const p of prep.payments) {
    if (p.incomplete) continue;
    if (p.settled) {
      legacyCommissionKobo += p.commissionKobo;
      legacyFeesKobo += p.platformFeeKobo;
      legacyPromoKobo += p.promoDiscountKobo;
    }
    if (p.gmvEligible) legacyVolumeKobo += p.totalPaidKobo;
  }
  const legacyJobs: Record<string, number> = { open: 0, matched: 0, in_progress: 0, completed: 0, refunded: 0, total: prep.jobs.size };
  for (const job of prep.jobs.values()) {
    if (Object.prototype.hasOwnProperty.call(legacyJobs, job.status)) legacyJobs[job.status] += 1;
  }

  return {
    range: {
      from: range.from, to: range.to, days: range.days, timezone: 'Africa/Lagos',
      previous: { from: range.previous.from, to: range.previous.to },
    },
    kpis: {
      gmv: moneyKpi(cur.gmvKobo, prev.gmvKobo, cur.paidCount),
      platform_revenue: {
        ...moneyKpi(cur.revenueKobo, prev.revenueKobo, cur.settledCount),
        fees: { kobo: cur.revenueFeesKobo, naira: nairaOf(cur.revenueFeesKobo) },
        commission: { kobo: cur.revenueCommissionKobo, naira: nairaOf(cur.revenueCommissionKobo) },
        promo_discounts: { kobo: cur.promoDiscountKobo, naira: nairaOf(cur.promoDiscountKobo) },
      },
      promo_discounts: moneyKpi(cur.promoDiscountKobo, prev.promoDiscountKobo, cur.promoCount),
      wallet_liability_current: current.wallet_liability,
      wallet_credits_issued: moneyKpi(cur.walletIssuedKobo, prev.walletIssuedKobo, cur.walletIssuedCount),
      wallet_credits_redeemed: moneyKpi(cur.walletRedeemedKobo, prev.walletRedeemedKobo, cur.walletRedeemedCount),
      wallet_credits_expired: moneyKpi(cur.walletExpiredKobo, prev.walletExpiredKobo, cur.walletExpiredCount),
      wallet_refund_credits: moneyKpi(cur.walletRefundCreditsKobo, prev.walletRefundCreditsKobo, cur.walletRefundCreditsCount),
      escrow_held_current: current.escrow_held,
      escrow_in_flight_current: current.escrow_in_flight,
      payouts_released: moneyKpi(cur.payoutsKobo, prev.payoutsKobo, cur.payoutCount),
      refunds: moneyKpi(cur.refundsKobo, prev.refundsKobo, cur.refundCount),
      proforma_disbursed: moneyKpi(cur.proformaDisbursedKobo, prev.proformaDisbursedKobo, cur.proformaCount),
      avg_job_value: moneyKpi(avgJobValueKobo, prevAvgJobValueKobo),
      jobs_posted: countKpi(cur.jobsPosted, prev.jobsPosted),
      jobs_matched: countKpi(cur.jobsMatched, prev.jobsMatched),
      jobs_completed: countKpi(cur.jobsCompleted, prev.jobsCompleted),
      jobs_cancelled: countKpi(cur.jobsCancelled, prev.jobsCancelled),
      quote_rounds: countKpi(cur.quoteRounds, prev.quoteRounds),
      quotes_submitted: countKpi(cur.quotesSubmitted, prev.quotesSubmitted),
      quote_accept_rate: rateKpi(cur.quoteAccepted, cur.quoteRounds, prev.quoteAccepted, prev.quoteRounds),
      catalogue_bookings: countKpi(cur.catalogueBookings, prev.catalogueBookings),
      catalogue_accept_rate: rateKpi(cur.catalogueAccepted, cur.catalogueBookings, prev.catalogueAccepted, prev.catalogueBookings),
      catalogue_outcomes: {
        accepted: cur.catalogueAccepted,
        expired: cur.catalogueExpired,
        converted: cur.catalogueConverted,
        cancelled: cur.catalogueCancelled,
      },
      catalogue_gmv: moneyKpi(cur.catalogueGmvKobo, prev.catalogueGmvKobo, cur.cataloguePaidCount),
      catalogue_revenue: moneyKpi(cur.catalogueRevenueKobo, prev.catalogueRevenueKobo, cur.catalogueSettledCount),
      disputes: {
        ...countKpi(cur.disputes, prev.disputes),
        rate_per_100_paid_jobs: cur.paidCount > 0
          ? Math.round((cur.disputes / cur.paidCount) * 1000) / 10 : 0,
        outcomes: cur.disputeOutcomes,
      },
      new_clients: countKpi(cur.newClients, prev.newClients),
      new_artisans: countKpi(cur.newArtisans, prev.newArtisans),
      verified_artisans: {
        value: current.users.verified_artisans,
        verified_in_period: cur.verifiedInPeriod,
        previous_verified_in_period: prev.verifiedInPeriod,
      },
      repeat_booking_rate: rateKpi(cur.rebookedPosted, cur.jobsPosted, prev.rebookedPosted, prev.jobsPosted),
      trust_tier_distribution: current.trust_tiers,
      trust_badge_counts: current.trust_badges,
      artiva_pro: {
        revenue: moneyKpi(cur.proRevenueKobo, prev.proRevenueKobo, cur.proPaymentCount),
        subscriptions_entitled: (prep.proSubscriptions || []).filter((x: any) => x.entitled).length,
        subscriptions_total: (prep.proSubscriptions || []).length,
        subscriptions_by_status: (prep.proSubscriptions || []).reduce((acc: any, x: any) => {
          acc[x.status] = (acc[x.status] || 0) + 1; return acc;
        }, {}),
        commission_from_pro_jobs: { kobo: cur.proCommissionKobo, naira: nairaOf(cur.proCommissionKobo) },
        commission_from_free_jobs: { kobo: cur.freeCommissionKobo, naira: nairaOf(cur.freeCommissionKobo) },
      },
      materials: {
        gmv: moneyKpi(materialsCur.gmv_kobo, materialsPrev.gmv_kobo, materialsCur.orders_paid),
        orders_created: countKpi(materialsCur.orders_created, materialsPrev.orders_created),
        orders_paid: countKpi(materialsCur.orders_paid, materialsPrev.orders_paid),
        orders_completed: countKpi(materialsCur.orders_completed, materialsPrev.orders_completed),
        refunds: moneyKpi(materialsCur.refund_kobo, materialsPrev.refund_kobo, materialsCur.refund_count),
        refund_rate: materialsCur.refund_rate,
        previous_refund_rate: materialsPrev.refund_rate,
        avg_fulfilment_hours: materialsCur.avg_fulfilment_hours,
        previous_avg_fulfilment_hours: materialsPrev.avg_fulfilment_hours,
        delivered_count: materialsCur.delivered_count,
        top_items: materialsCur.top_items,
        top_suppliers: materialsCur.top_suppliers,
        current: materialsCur.current,
      },
      guarantee: {
        active: Guarantee.GuaranteeService.config().active,
        fund_balance_current: { kobo: guaranteeCur.balance_kobo, naira: guaranteeCur.balance_naira },
        levies_in: moneyKpi(guaranteeCur.levies_in_kobo, guaranteePrev.levies_in_kobo, guaranteeCur.levy_count),
        levy_refunds: moneyKpi(guaranteeCur.levy_refunds_kobo, guaranteePrev.levy_refunds_kobo, guaranteeCur.levy_refund_count),
        claims_paid: moneyKpi(guaranteeCur.claims_paid_kobo, guaranteePrev.claims_paid_kobo, guaranteeCur.claims_paid_count),
        adjustments: moneyKpi(guaranteeCur.adjustments_kobo, guaranteePrev.adjustments_kobo, guaranteeCur.adjustment_count),
        liability_current: { kobo: guaranteeCur.liability_kobo, naira: guaranteeCur.liability_naira },
        open_claims: guaranteeCur.open_claims,
        claims_created: countKpi(guaranteeCur.claims_created, guaranteePrev.claims_created),
        claims_approved: guaranteeCur.claims_approved,
        claims_rejected: guaranteeCur.claims_rejected,
        levy_paid_jobs: guaranteeCur.levy_paid_jobs,
        claim_rate: guaranteeCur.claim_rate,
      },
      academy: {
        modules_published: academy.modules_published,
        core_modules: academy.core_modules,
        enrolled: academy.enrolled,
        certified_current: academy.certified,
        certification_rate: academy.certification_rate,
        attempts: academy.attempts,
        pass_rate: academy.pass_rate,
        enrolled_in_period: academy.enrolled_in_period,
        attempts_in_period: academy.attempts_in_period,
        passes_in_period: academy.passes_in_period,
        per_module: academy.per_module,
      },
      referral_signups: countKpi(cur.referralSignups, prev.referralSignups),
      referral_qualified: countKpi(cur.referralQualified, prev.referralQualified),
    },
    series: buildSeries(prep, range),
    breakdowns: buildBreakdowns(prep, range),
    current,
    data_quality: dataQuality(prep, truncated),
    definitions: {
      gmv: 'Job value of payments paid in the period (gross; later refunds stay in GMV).',
      platform_revenue: 'Platform fee + commission actually kept minus platform-funded promo discounts, counted when escrow settles released or split. Commission is each job\'s snapshotted rate (Free 10% / Artiva Pro rate frozen at payment confirmation). Refunds return fee + commission and extinguish the promo, so they add no revenue. Artiva Pro subscription payments are reported separately under artiva_pro.revenue. Guarantee levies are fund money, never platform revenue.',
      artiva_pro_revenue: 'Artiva Pro subscription payments actually paid in the period (integer kobo). Comped admin grants add no revenue.',
      promo_discounts: 'Promo discounts on jobs settled in the period (the amount deducted from platform revenue).',
      wallet_liability_current: 'Wallet credit outstanding now: unexpired available lots plus amounts reserved in open checkouts.',
      wallet_credits: 'Issued = admin grants + referral rewards; redeemed = wallet applied at checkout; expired = lots past expiry; refund credits = wallet portions re-credited on refunds.',
      escrow_held_current: 'Gross balance currently held (total paid minus proforma already disbursed), as of now.',
      jobs_matched: 'Distinct jobs with an accepted match in the period.',
      quote_accept_rate: 'Quote rounds posted in the period that have an accepted quote.',
      catalogue_bookings: 'Fixed-price catalogue bookings created in the period; accept rate is the share an artisan accepted (expired/converted/cancelled shown in catalogue_outcomes).',
      catalogue_revenue: 'Platform fee + commission kept minus promo discounts on catalogue jobs settled in the period (same semantics as platform_revenue).',
      repeat_booking_rate: 'Share of jobs posted in the period that are rebookings of a completed job.',
      payment_outcome_amount: 'Total amount paid by clients for payments in that outcome.',
      disputes_rate: 'Disputes opened in the period per 100 payments paid in the period.',
      materials_gmv: materialsCur.definitions.materials_gmv,
      materials_refund_rate: materialsCur.definitions.materials_refund_rate,
      materials_fulfilment: materialsCur.definitions.materials_fulfilment,
      materials_held: materialsCur.definitions.materials_held,
      academy: 'Artisan Academy: enrolled = artisans with any Academy progress; certified_current = artisans who have passed every currently published core module (computed, lapses when a new core module is published); pass_rate = passed quiz attempts / all attempts. Period figures use enrolment/attempt timestamps in the selected range.',
      guarantee: 'Guarantee fund flows from the append-only guaranteeFundLedger (levies in when escrow funds, levy refunds on job refunds with no claim, claim payouts, admin adjustments). Fund balance is derived all-time and is not platform revenue; liability is open-claim exposure (approved-unpaid at approved amount, undecided at claimed amount); claim rate is all-time claims per levy-paid job. The levy is 0 and inactive until GUARANTEE_LEVY_PERCENT is set.',
    },
    // Legacy shape for the existing admin dashboard.
    users: current.users,
    jobs: legacyJobs,
    revenue: {
      total_held: current.escrow_held.naira,
      total_commission: nairaOf(legacyCommissionKobo),
      total_promo_discounts: nairaOf(legacyPromoKobo),
      net_revenue: nairaOf(legacyFeesKobo + legacyCommissionKobo - legacyPromoKobo),
      gross_volume: nairaOf(legacyVolumeKobo),
    },
    total_match_fees: nairaOf(legacyFeesKobo),
  };
}

/* ---------------- Operations queues ---------------- */

const ageHours = (date: any, now: any): any => (date ? Math.round(((now - date) / 3600000) * 10) / 10 : null);

function queue(items: any, limit: any): DocData {
  return {
    count: items.length,
    items: items.slice(0, limit),
    truncated_items: items.length > limit,
  };
}

async function getOps(query: any = {}, now: any = new Date()): Promise<DocData> {
  const limit = Math.min(100, Math.max(1, Number.parseInt(query.limit, 10) || 50));
  const { data, truncated } = await loadCollections([
    'jobs', 'payments', 'proformas', 'disputes', 'artisanProfiles', 'quotes', 'notificationLog',
    'safetyIncidents', 'safetyReports', 'materialsOrders', 'guaranteeClaims',
  ]);
  const prep = prepare(data);
  const paymentByJob = new Map();
  for (const p of prep.payments) {
    if (!p.jobId) continue;
    const existing = paymentByJob.get(p.jobId);
    if (!existing || p.reference === p.job?.paymentReference) paymentByJob.set(p.jobId, p);
  }

  // Stuck escrows: held past expected, or execution states gone stale.
  // Jobs frozen by an open dispute live in the dispute queue instead.
  const stuck = [];
  for (const p of prep.payments) {
    if (p.incomplete || !p.job || p.job.openDisputeId) continue;
    const reasons = [];
    let retry = null;
    const heldSince = p.paidAt || p.createdAt;
    if (HELD_STATES.includes(p.escrowStatus) && !p.releaseError && !p.refundError) {
      if (p.job.status === 'completed' && heldSince && now - heldSince > HELD_COMPLETED_MS) {
        reasons.push('completed_job_awaiting_release');
        retry = { type: 'release', job_id: p.jobId };
      }
      if (heldSince && now - heldSince > HELD_MAX_MS) reasons.push('held_over_7_days');
      if (p.job.scheduledFor && now - p.job.scheduledFor > DAY_MS
        && ['matched', 'in_progress'].includes(p.job.status)) {
        reasons.push('scheduled_slot_passed');
      }
      if (p.job.noResponseDeadline && p.job.noResponseDeadline < now && p.job.status === 'matched') {
        reasons.push('no_response_deadline_passed');
        if (!retry && p.proformaDisbursedKobo === 0) retry = { type: 'refund', job_id: p.jobId };
      }
    }
    if (['RELEASING', 'REFUNDING'].includes(p.escrowStatus)
      && p.updatedAt && now - p.updatedAt > STALE_EXECUTION_MS) {
      // No safe automatic retry: the provider step may have succeeded.
      // Deterministic release reference / manual Paystack check required.
      reasons.push(p.escrowStatus === 'RELEASING' ? 'releasing_stale' : 'refunding_stale');
      retry = null;
    }
    if (!reasons.length) continue;
    stuck.push({
      job_id: p.jobId,
      payment_reference: p.reference,
      escrow_status: p.escrowStatus,
      status: p.job.status,
      trade: p.trade,
      title: p.job.title,
      client_id: p.clientId,
      artisan_id: p.artisanId,
      amount_kobo: p.heldGrossKobo || p.inFlightGrossKobo,
      amount_naira: nairaOf(p.heldGrossKobo || p.inFlightGrossKobo),
      held_since: toIso(heldSince),
      age_hours: ageHours(heldSince || p.updatedAt, now),
      reasons,
      retry,
      _sort: (heldSince || p.updatedAt || now).getTime(),
    });
  }
  stuck.sort((a: any, b: any) => a._sort - b._sort);

  // Failed executions with a supported retry path.
  const failed = [];
  for (const p of prep.payments) {
    if (p.incomplete || !HELD_STATES.includes(p.escrowStatus)) continue;
    if (p.releaseError) {
      failed.push({
        kind: 'release', job_id: p.jobId, dispute_id: null, proforma_id: null,
        payment_reference: p.reference, trade: p.trade, title: p.job?.title || null,
        error: p.releaseError,
        amount_kobo: p.distributableKobo, amount_naira: nairaOf(p.distributableKobo),
        since: toIso(p.updatedAt), retry: { type: 'release', job_id: p.jobId },
        _sort: (p.updatedAt || now).getTime(),
      });
    }
    if (p.refundError) {
      failed.push({
        kind: 'refund', job_id: p.jobId, dispute_id: null, proforma_id: null,
        payment_reference: p.reference, trade: p.trade, title: p.job?.title || null,
        error: p.refundError,
        amount_kobo: Math.max(p.totalPaidKobo - p.proformaDisbursedKobo, 0),
        amount_naira: nairaOf(Math.max(p.totalPaidKobo - p.proformaDisbursedKobo, 0)),
        since: toIso(p.updatedAt), retry: { type: 'refund', job_id: p.jobId },
        _sort: (p.updatedAt || now).getTime(),
      });
    }
  }
  for (const d of prep.disputes) {
    if (d.status !== 'pending_execution') continue;
    const stale = d.updatedAt && now - d.updatedAt > STALE_EXECUTION_MS;
    if (!d.executionError && !stale) continue;
    const job = prep.jobs.get(d.jobId);
    failed.push({
      kind: 'dispute', job_id: d.jobId, dispute_id: d.id, proforma_id: null,
      payment_reference: paymentByJob.get(d.jobId)?.reference || null,
      trade: job?.trade || 'Unknown', title: job?.title || null,
      error: d.executionError || 'Dispute execution has been pending for over 30 minutes.',
      amount_kobo: koboOf(d.decision?.artisanAmount) || 0,
      amount_naira: Number(d.decision?.artisanAmount || 0),
      since: toIso(d.updatedAt), retry: { type: 'dispute', dispute_id: d.id },
      _sort: (d.updatedAt || now).getTime(),
    });
  }
  for (const p of prep.proformas) {
    const staleProcessing = p.status === 'processing' && p.updatedAt && now - p.updatedAt > STALE_EXECUTION_MS;
    if (!(p.status === 'pending' && p.lastApprovalError) && !staleProcessing) continue;
    const job = prep.jobs.get(p.jobId);
    failed.push({
      kind: 'proforma', job_id: p.jobId, dispute_id: null, proforma_id: p.id,
      payment_reference: paymentByJob.get(p.jobId)?.reference || null,
      trade: job?.trade || 'Unknown', title: job?.title || null,
      error: p.lastApprovalError || 'Proforma disbursement has been processing for over 30 minutes.',
      amount_kobo: p.amountKobo, amount_naira: nairaOf(p.amountKobo),
      since: toIso(p.updatedAt), retry: { type: 'proforma', proforma_id: p.id },
      _sort: (p.updatedAt || now).getTime(),
    });
  }
  failed.sort((a: any, b: any) => a._sort - b._sort);

  const openDisputes = prep.disputes
    .filter((d: any) => ['open', 'under_review', 'pending_execution'].includes(d.status))
    .sort((a: any, b: any) => (a.createdAt || now) - (b.createdAt || now))
    .map((d: any) => {
      const job = prep.jobs.get(d.jobId);
      return {
        dispute_id: d.id, job_id: d.jobId, status: d.status, category: d.category,
        trade: job?.trade || 'Unknown', title: job?.title || null,
        client_id: d.clientId, artisan_id: d.artisanId,
        created_at: toIso(d.createdAt), age_hours: ageHours(d.createdAt, now),
        execution_error: d.executionError,
      };
    });

  const pendingVerifications = prep.artisanProfiles
    .filter((a: any) => !a.verified && a.verificationStatus !== 'rejected')
    .sort((a: any, b: any) => (a.createdAt || now) - (b.createdAt || now))
    .map((a: any) => ({
      artisan_id: a.id, name: a.name, trade: a.trade,
      created_at: toIso(a.createdAt), age_hours: ageHours(a.createdAt, now),
    }));

  const pendingProformas = prep.proformas
    .filter((p: any) => ['pending', 'processing'].includes(p.status))
    .sort((a: any, b: any) => (a.createdAt || now) - (b.createdAt || now))
    .map((p: any) => ({
      proforma_id: p.id, job_id: p.jobId, supplier_name: p.supplierName,
      amount_kobo: p.amountKobo, amount_naira: nairaOf(p.amountKobo),
      status: p.status, created_at: toIso(p.createdAt), age_hours: ageHours(p.createdAt, now),
      stale: p.status === 'processing' && Boolean(p.updatedAt) && now - p.updatedAt > STALE_EXECUTION_MS,
      last_error: p.lastApprovalError,
    }));

  const unpaidRecurring = [...prep.jobs.values()]
    .filter((j: any) => j.recurringPlanId && ['open', 'matched'].includes(j.status)
      && ['unfunded', 'pending'].includes(j.escrowStatus)
      && j.paymentDeadline && j.paymentDeadline.getTime() <= now.getTime() + EXPIRING_SOON_MS)
    .sort((a: any, b: any) => a.paymentDeadline - b.paymentDeadline)
    .map((j: any) => ({
      job_id: j.id, recurring_plan_id: j.recurringPlanId, trade: j.trade, title: j.title,
      client_id: j.clientId, artisan_id: j.artisanId,
      scheduled_for: toIso(j.scheduledFor), payment_deadline: toIso(j.paymentDeadline),
      overdue: j.paymentDeadline < now,
      budget_kobo: j.budgetKobo || 0, budget_naira: nairaOf(j.budgetKobo || 0),
    }));

  const activeQuotesByJob = new Map();
  for (const q of prep.quotes) {
    if (q.status === 'active' && q.jobId) {
      activeQuotesByJob.set(q.jobId, (activeQuotesByJob.get(q.jobId) || 0) + 1);
    }
  }
  const quoteRoundsExpiring = [...prep.jobs.values()]
    .filter((j: any) => j.quoteStatus === 'open' && j.quoteDeadline
      && j.quoteDeadline.getTime() <= now.getTime() + EXPIRING_SOON_MS
      && !(activeQuotesByJob.get(j.id) > 0))
    .sort((a: any, b: any) => a.quoteDeadline - b.quoteDeadline)
    .map((j: any) => ({
      job_id: j.id, trade: j.trade, title: j.title, client_id: j.clientId,
      quote_deadline: toIso(j.quoteDeadline), overdue: j.quoteDeadline < now,
      budget_kobo: j.budgetKobo || 0, budget_naira: nairaOf(j.budgetKobo || 0),
    }));

  const whatsappStatusCounts: Record<string, number> = {};
  const failedWhatsappByEvent: Record<string, number> = {};
  const failedWhatsappItems = [];
  for (const n of prep.notificationLog) {
    if (n.status) whatsappStatusCounts[n.status] = (whatsappStatusCounts[n.status] || 0) + 1;
    if (n.status !== 'failed') continue;
    const event = n.event || 'unknown';
    failedWhatsappByEvent[event] = (failedWhatsappByEvent[event] || 0) + 1;
    failedWhatsappItems.push({
      id: n.id, event, recipient_uid: n.recipientUid, job_id: n.jobId,
      error: n.error, phone_last4: n.phoneLast4,
      created_at: toIso(n.createdAt), updated_at: toIso(n.updatedAt),
      _sort: (n.updatedAt || n.createdAt || now).getTime(),
    });
  }
  failedWhatsappItems.sort((a: any, b: any) => b._sort - a._sort);

  // Safety: open SOS incidents + user reports, oldest first. Detail and
  // actions live in the admin safety queue (/api/admin/safety).
  const safetyIncidents = (data.safetyIncidents || [])
    .map(({ id, data: i }: any) => ({ id, ...i }))
    .filter((i: any) => ['open', 'acknowledged'].includes(i.status))
    .sort((a: any, b: any) => (dateOf(a.createdAt) || now) - (dateOf(b.createdAt) || now))
    .map((i: any) => ({
      incident_id: i.id, job_id: i.jobId, status: i.status,
      triggerer_id: i.triggererId, triggerer_role: i.triggererRole,
      trade: i.trade || null, area: i.area || null,
      created_at: toIso(i.createdAt), age_hours: ageHours(dateOf(i.createdAt), now),
    }));
  const safetyReports = (data.safetyReports || [])
    .map(({ id, data: r }: any) => ({ id, ...r }))
    .filter((r: any) => ['open', 'acknowledged'].includes(r.status))
    .sort((a: any, b: any) => (dateOf(a.createdAt) || now) - (dateOf(b.createdAt) || now))
    .map((r: any) => ({
      report_id: r.id, job_id: r.jobId || null, status: r.status,
      category: r.category, reporter_id: r.reporterId, reported_id: r.reportedId,
      created_at: toIso(r.createdAt), age_hours: ageHours(dateOf(r.createdAt), now),
    }));

  // Materials orders needing admin action: awaiting fulfilment steps or a
  // stale refund. Awaiting client approval/payment is not admin-actionable
  // until it has sat for a day.
  const materialsOrders = (data.materialsOrders || [])
    .map(({ id, data: o }: any) => ({ id, ...o }))
    .filter((o: any) => ['paid', 'preparing', 'out_for_delivery', 'delivered', 'refunding'].includes(o.status)
      || (['pending_approval', 'awaiting_payment'].includes(o.status)
        && dateOf(o.createdAt) && now - dateOf(o.createdAt) > DAY_MS))
    .sort((a: any, b: any) => (dateOf(a.createdAt) || now) - (dateOf(b.createdAt) || now))
    .map((o: any) => ({
      order_id: o.id, job_id: o.jobId, status: o.status,
      client_id: o.clientId, artisan_id: o.artisanId,
      total_kobo: Number(o.totalKobo || 0), total_naira: nairaOf(o.totalKobo || 0),
      created_at: toIso(o.createdAt), paid_at: toIso(o.paidAt),
      age_hours: ageHours(dateOf(o.paidAt) || dateOf(o.createdAt), now),
      refund_error: o.refundError || null,
    }));

  const guaranteeClaims = (data.guaranteeClaims || [])
    .map(({ id, data: c }: any) => ({ id, ...c }))
    .filter((c: any) => ['open', 'under_review', 'approved', 'partially_approved'].includes(c.status))
    .sort((a: any, b: any) => (dateOf(a.createdAt) || now) - (dateOf(b.createdAt) || now))
    .map((c: any) => ({
      claim_id: c.id, job_id: c.jobId, status: c.status, category: c.category,
      client_id: c.clientId, artisan_id: c.artisanId,
      claimed_kobo: Number(c.claimedAmountKobo || 0),
      claimed_naira: nairaOf(c.claimedAmountKobo || 0),
      approved_kobo: Number(c.decision?.approvedAmountKobo || 0),
      created_at: toIso(c.createdAt), age_hours: ageHours(dateOf(c.createdAt), now),
    }));

  const strip = (items: any) => items.map(({ _sort, ...item }: any) => item);
  const queues = {
    stuck_escrows: queue(strip(stuck), limit),
    failed_executions: queue(strip(failed), limit),
    open_disputes: queue(openDisputes, limit),
    pending_verifications: queue(pendingVerifications, limit),
    pending_proformas: queue(pendingProformas, limit),
    unpaid_recurring_expiring: queue(unpaidRecurring, limit),
    quote_rounds_expiring_no_quotes: queue(quoteRoundsExpiring, limit),
    safety_incidents_open: queue(safetyIncidents, limit),
    safety_reports_open: queue(safetyReports, limit),
    materials_orders: queue(materialsOrders, limit),
    guarantee_claims: queue(guaranteeClaims, limit),
    failed_whatsapp: {
      ...queue(strip(failedWhatsappItems), limit),
      by_event: failedWhatsappByEvent,
      status_counts: whatsappStatusCounts,
    },
  };
  const counts = Object.fromEntries(Object.entries(queues).map(([k, v]: any) => [k, v.count]));
  return {
    generated_at: now.toISOString(),
    summary: {
      total_actionable: Object.values(counts).reduce((s: any, n: any) => s + n, 0),
      counts,
    },
    queues,
    thresholds: {
      stale_execution_minutes: STALE_EXECUTION_MS / 60000,
      held_completed_hours: HELD_COMPLETED_MS / 3600000,
      held_max_days: HELD_MAX_MS / DAY_MS,
      expiring_soon_hours: EXPIRING_SOON_MS / 3600000,
    },
    data_quality: {
      truncated,
      truncated_any: Object.values(truncated).some(Boolean),
      query_limit: QUERY_LIMIT,
    },
  };
}

/**
 * Retry a failed execution through the existing service that owns it.
 * Dispute retry re-decides with the stored outcome/reason, so the
 * admin-party guard and decision lock in DisputeService still apply.
 * Stale RELEASING/REFUNDING payments are deliberately not retryable here.
 */
async function retryOps(adminUid: any, body: any = {}): Promise<any> {
  const type = String(body.type || '').trim();
  if (type === 'release' || type === 'refund') {
    const jobId = String(body.job_id || body.jobId || '').trim();
    if (!jobId) throw new ApiError(400, 'job_id is required for this retry.', 'RETRY_TARGET_REQUIRED');
    const { EscrowService } = require('./escrow');
    return type === 'release'
      ? EscrowService.releaseEscrowPayout(jobId, { uid: adminUid, isAdmin: true })
      : EscrowService.refundPayment(jobId, 'admin_ops_retry');
  }
  if (type === 'dispute') {
    const disputeId = String(body.dispute_id || body.disputeId || '').trim();
    if (!disputeId) throw new ApiError(400, 'dispute_id is required for this retry.', 'RETRY_TARGET_REQUIRED');
    const snap = await fb.db.collection('disputes').doc(disputeId).get();
    if (!snap.exists) throw new ApiError(404, 'Dispute not found', 'DISPUTE_NOT_FOUND');
    const dispute = snap.data();
    if (dispute.status !== 'pending_execution' || !dispute.decision?.outcome) {
      throw new ApiError(409, `Dispute is ${dispute.status}; there is no failed execution to retry.`, 'DISPUTE_NOT_RETRYABLE');
    }
    const { DisputeService } = require('./disputes');
    return DisputeService.decide(disputeId, adminUid, {
      outcome: dispute.decision.outcome,
      reason: dispute.decision.reason || 'Admin ops retry',
      // Split validation in decide() requires an amount even on resume;
      // the stored decision amounts are what actually execute.
      ...(dispute.decision.outcome === 'split'
        ? { artisan_amount: dispute.decision.artisanAmount } : {}),
    });
  }
  if (type === 'proforma') {
    const proformaId = String(body.proforma_id || body.proformaId || '').trim();
    if (!proformaId) throw new ApiError(400, 'proforma_id is required for this retry.', 'RETRY_TARGET_REQUIRED');
    const { ProformaService } = require('./proforma');
    return ProformaService.approve(proformaId, {
      supplierRecipientCode: '', notes: 'Admin ops retry', adminUid,
    });
  }
  throw new ApiError(400, "type must be one of: release, refund, dispute, proforma", 'INVALID_RETRY_TYPE');
}

/* ---------------- CSV export ---------------- */

function csvCell(value: any): string {
  if (value === null || value === undefined) return '';
  let s = String(value);
  // Spreadsheet formula-injection guard for text cells.
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  if (/[",\n\r]/.test(s)) s = `"${s.replace(/"/g, '""')}"`;
  return s;
}

const csvRow = (cells: any): string => cells.map(csvCell).join(',');

async function exportCsv(query: any = {}, now: any = new Date()): Promise<DocData> {
  const type = String(query.type || '').trim();
  if (!['jobs', 'payments', 'payouts'].includes(type)) {
    throw new ApiError(400, 'type must be one of: jobs, payments, payouts', 'INVALID_EXPORT_TYPE');
  }
  const range = parseRange(query, now);
  const { data, truncated } = await loadCollections(['jobs', 'payments', 'proformas']);
  const prep = prepare(data);
  const { start, end } = range;
  let header: any;
  let rows: any;

  if (type === 'jobs') {
    header = ['job_id', 'created_at', 'status', 'trade', 'city_area', 'city', 'client_id', 'artisan_id',
      'mode', 'quote_status', 'budget_kobo', 'budget_naira', 'escrow_status', 'scheduled_for',
      'rebooked_from_job_id', 'recurring_plan_id', 'completed_at', 'title'];
    rows = [...prep.jobs.values()]
      .filter((j: any) => inRange(j.createdAt, start, end))
      .sort((a: any, b: any) => (a.createdAt || 0) - (b.createdAt || 0))
      .map((j: any) => [j.id, toIso(j.createdAt), j.status, j.trade, j.cityArea, j.city, j.clientId,
        j.artisanId, j.mode, j.quoteStatus, j.budgetKobo, j.budgetKobo === null ? null : nairaOf(j.budgetKobo),
        j.escrowStatus, toIso(j.scheduledFor), j.rebookedFromJobId, j.recurringPlanId,
        toIso(j.completedAt), j.title]);
  } else if (type === 'payments') {
    header = ['reference', 'job_id', 'client_id', 'artisan_id', 'trade', 'city_area', 'status',
      'escrow_status', 'outcome', 'job_value_kobo', 'job_value_naira', 'platform_fee_kobo',
      'platform_fee_naira', 'commission_kobo', 'commission_naira',
      'promo_code', 'promo_discount_kobo', 'promo_discount_naira',
      'wallet_applied_kobo', 'wallet_applied_naira', 'cash_paid_kobo', 'cash_paid_naira',
      'total_paid_kobo',
      'total_paid_naira', 'proforma_disbursed_kobo', 'proforma_disbursed_naira',
      'artisan_payout_kobo', 'artisan_payout_naira', 'client_refund_kobo', 'client_refund_naira',
      'paid_at', 'settled_at', 'refunded_at', 'incomplete', 'derived_fields'];
    rows = prep.payments
      .filter((p: any) => inRange(p.paidAt, start, end) || (!p.paidAt && inRange(p.createdAt, start, end)))
      .sort((a: any, b: any) => (a.paidAt || a.createdAt || 0) - (b.paidAt || b.createdAt || 0))
      .map((p: any) => (p.incomplete
        ? [p.reference, p.jobId, p.clientId, p.artisanId, p.trade, p.cityArea, p.status,
          p.escrowStatus, 'incomplete', null, null, null, null, null, null,
          null, null, null, null, null, null, null, null, null,
          null, null, null, null, null, null, toIso(p.paidAt), null, toIso(p.refundedAt),
          'yes', '']
        : [p.reference, p.jobId, p.clientId, p.artisanId, p.trade, p.cityArea, p.status,
          p.escrowStatus, p.payoutStatus, p.jobValueKobo, nairaOf(p.jobValueKobo),
          p.platformFeeKobo, nairaOf(p.platformFeeKobo), p.commissionKobo, nairaOf(p.commissionKobo),
          p.promoCode, p.promoDiscountKobo, nairaOf(p.promoDiscountKobo),
          p.walletAppliedKobo, nairaOf(p.walletAppliedKobo),
          p.cashPaidKobo, nairaOf(p.cashPaidKobo),
          p.totalPaidKobo, nairaOf(p.totalPaidKobo), p.proformaDisbursedKobo,
          nairaOf(p.proformaDisbursedKobo),
          ['paid', 'split'].includes(p.payoutStatus) ? p.earnedKobo : 0,
          nairaOf(['paid', 'split'].includes(p.payoutStatus) ? p.earnedKobo : 0),
          p.clientRefundKobo, nairaOf(p.clientRefundKobo),
          toIso(p.paidAt), toIso(p.settlementDate), toIso(p.refundDate),
          'no', p.derivedFields.join(';')]));
  } else {
    header = ['date', 'type', 'job_id', 'artisan_id', 'supplier_name', 'reference',
      'amount_kobo', 'amount_naira', 'status'];
    const payoutRows = [];
    for (const p of prep.payments) {
      if (p.incomplete || !['paid', 'split'].includes(p.payoutStatus)) continue;
      if (!inRange(p.settlementDate, start, end)) continue;
      payoutRows.push({
        date: p.settlementDate,
        cells: [toIso(p.settlementDate), p.payoutStatus === 'split' ? 'split_payout' : 'artisan_payout',
          p.jobId, p.artisanId, null, p.transferReference || p.reference,
          p.earnedKobo, nairaOf(p.earnedKobo), p.payoutStatus],
      });
    }
    for (const p of prep.proformas) {
      if (!p.disbursed || !inRange(p.disbursedAt, start, end)) continue;
      payoutRows.push({
        date: p.disbursedAt,
        cells: [toIso(p.disbursedAt), 'proforma_disbursement', p.jobId, p.artisanId,
          p.supplierName, p.raw.transferDetails?.reference || `proforma_${p.id}`,
          p.amountKobo, nairaOf(p.amountKobo), 'disbursed'],
      });
    }
    rows = payoutRows.sort((a: any, b: any) => a.date - b.date).map((r: any) => r.cells);
  }

  const totalRows = rows.length;
  const capped = rows.slice(0, EXPORT_ROW_CAP);
  const isTruncated = totalRows > EXPORT_ROW_CAP || Object.values(truncated).some(Boolean);
  return {
    filename: `artiva-${type}-${range.from}-to-${range.to}.csv`,
    csv: [csvRow(header), ...capped.map(csvRow)].join('\r\n') + '\r\n',
    rowCount: capped.length,
    totalRows,
    truncated: isTruncated,
  };
}

export const AdminAnalyticsService = { getAnalytics, getOps, retryOps, exportCsv, parseRange };

export {
  parseRange,
  csvCell,
  QUERY_LIMIT,
  EXPORT_ROW_CAP,
};
