import { fb, DocData } from '../db';
import { EscrowService } from './escrow';
import { ApiError } from '../errors';
import { toIso } from '../helpers';

/**
 * Artisan earnings / payout history and client payments / receipts.
 *
 * Everything is derived from stored payment, job, proforma and dispute
 * records — nothing is invented. Amounts are computed in integer kobo and
 * also returned as naira numbers. Legacy payments missing core amounts
 * (jobValue / amount) are flagged `incomplete` and excluded from totals;
 * missing breakdown fields (commission / artisanLabor / platformFee) are
 * derived with the same breakdown logic escrow used at checkout and flagged
 * in `derived_fields`. Missing proformaDisbursedTotal falls back to summing
 * the job's actually-disbursed proforma records.
 *
 * Queries are single-field equality (artisanId / clientId) with in-memory
 * sorting, so no Firestore composite index is required. Each query is
 * bounded; `truncated` is set if a bound is hit.
 */

const QUERY_LIMIT = 1000;

const koboOf = (naira: any): number | null => {
  const n = Number(naira);
  return Number.isFinite(n) ? Math.round(n * 100) : null;
};
const nairaOf = (kobo: any): number => Math.round(kobo) / 100;
const money = (kobo: any): DocData => ({ kobo, naira: nairaOf(kobo) });

function dateOf(value: any): Date | null {
  const iso = toIso(value);
  if (!iso) return null;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** YYYY-MM in Africa/Lagos, for this/last-month earnings. */
function lagosMonthKey(date: any): string | null {
  if (!date) return null;
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Lagos', year: 'numeric', month: '2-digit',
  }).formatToParts(date);
  const year = parts.find((p: any) => p.type === 'year')?.value;
  const month = parts.find((p: any) => p.type === 'month')?.value;
  return year && month ? `${year}-${month}` : null;
}

function firstNameOf(user: any): string | null {
  if (!user) return null;
  const first = String(user.first_name || user.firstName || '').trim();
  if (first) return first;
  const name = String(user.name || '').trim();
  return name ? name.split(/\s+/)[0] : null;
}

function fullNameOf(profile: any, user: any): string | null {
  const fromProfile = String(profile?.name || [profile?.first_name, profile?.last_name].filter(Boolean).join(' ') || '').trim();
  if (fromProfile) return fromProfile;
  const fromUser = String(user?.name || [user?.first_name || user?.firstName, user?.last_name || user?.lastName].filter(Boolean).join(' ') || '').trim();
  return fromUser || null;
}

const isDisbursedProforma = (p: any): boolean => ['disbursed', 'confirmed'].includes(p.payoutStatus);

/**
 * Normalize one payment doc into kobo amounts + artisan/client outcomes.
 * `disbursedKoboFromProformas` is the summed disbursed proformas for the job.
 */
function normalizePayment(id: any, p: any, disbursedKoboFromProformas: any): any {
  const jobValueKobo = koboOf(p.jobValue);
  const totalPaidKobo = koboOf(p.amount);
  const base: DocData = {
    id,
    reference: p.reference || id,
    jobId: p.jobId || null,
    clientId: p.clientId || null,
    artisanId: p.artisanId || null,
    status: p.status || null,
    escrowStatus: p.escrowStatus || null,
    currency: p.currency || 'NGN',
    createdAt: dateOf(p.createdAt),
    paidAt: dateOf(p.paidAt),
    releasedAt: dateOf(p.releasedAt),
    refundedAt: dateOf(p.refundedAt),
    updatedAt: dateOf(p.updatedAt),
    transferReference: p.releaseTransferReference
      || p.disputeSettlement?.transferReference
      || null,
    disputeSettlement: p.disputeSettlement || null,
    incomplete: false,
    derivedFields: [],
  };

  if (!base.jobId || jobValueKobo === null || jobValueKobo <= 0 || totalPaidKobo === null || totalPaidKobo <= 0) {
    return { ...base, incomplete: true, incompleteReason: 'missing jobValue/amount' };
  }

  // Snapshotted commission (Free 10% / Pro rate frozen at confirmation);
  // legacy payments without a snapshot derive exactly as before.
  const breakdown = EscrowService.breakdownForPayment(p);

  const guaranteeLevyKobo = Math.max(Number(p.guaranteeLevyKobo || 0), 0);
  let platformFeeKobo: any = koboOf(p.platformFee);
  if (platformFeeKobo === null) {
    platformFeeKobo = totalPaidKobo - jobValueKobo - guaranteeLevyKobo >= 0
      ? totalPaidKobo - jobValueKobo - guaranteeLevyKobo
      : koboOf(breakdown.platformFee);
    base.derivedFields.push('platformFee');
  }
  let commissionKobo: any = Number.isInteger(Number(p.commissionKobo)) && p.commissionKobo !== undefined && p.commissionKobo !== null
    ? Number(p.commissionKobo) : koboOf(p.commission);
  if (commissionKobo === null) {
    commissionKobo = koboOf(breakdown.commission);
    base.derivedFields.push('commission');
  }
  let artisanLaborKobo: any = koboOf(p.artisanLabor);
  if (artisanLaborKobo === null) {
    artisanLaborKobo = jobValueKobo - commissionKobo;
    base.derivedFields.push('artisanLabor');
  }
  let proformaDisbursedKobo: any = koboOf(p.proformaDisbursedTotal);
  if (proformaDisbursedKobo === null) {
    proformaDisbursedKobo = disbursedKoboFromProformas || 0;
    base.derivedFields.push('proformaDisbursedTotal');
  }

  const distributableKobo = Math.max(artisanLaborKobo - proformaDisbursedKobo, 0);
  const settlement = base.disputeSettlement;
  // Funding split (legacy payments are all-cash): gross `amount` is the
  // escrow obligation; cash/wallet/promo say how the client funded it.
  const promoDiscountKobo = Math.max(Number(p.promoDiscountKobo || 0), 0);
  const walletAppliedKobo = Math.max(Number(p.walletAppliedKobo || 0), 0);
  const cashPaidKobo = p.cashPaidKobo === undefined || p.cashPaidKobo === null
    ? Math.max(totalPaidKobo - promoDiscountKobo - walletAppliedKobo, 0)
    : Number(p.cashPaidKobo);
  // Client refund entitlement excludes the extinguished promo portion.
  const refundEntitlementKobo = Math.max(totalPaidKobo - proformaDisbursedKobo - promoDiscountKobo, 0);

  // Artisan outcome by escrow state.
  let payoutStatus: string;
  let earnedKobo = 0;
  let earnedAt: any = null;
  let heldKobo = 0;
  let pendingKobo = 0;
  let clientRefundKobo = 0;

  switch (base.escrowStatus) {
    case 'HELD':
    case 'DISBURSED_PARTIAL':
      payoutStatus = 'held';
      heldKobo = distributableKobo;
      break;
    case 'RELEASING':
      payoutStatus = 'releasing';
      pendingKobo = koboOf(p.artisanNetLabor) ?? distributableKobo;
      break;
    case 'REFUNDING':
      payoutStatus = 'refunding';
      clientRefundKobo = refundEntitlementKobo;
      break;
    case 'RELEASED':
      payoutStatus = 'paid';
      earnedKobo = koboOf(p.artisanNetLabor) ?? distributableKobo;
      if (koboOf(p.artisanNetLabor) === null) base.derivedFields.push('artisanNetLabor');
      earnedAt = base.releasedAt || base.updatedAt;
      break;
    case 'SPLIT_SETTLED': {
      payoutStatus = 'split';
      const artisanShare = koboOf(settlement?.artisanAmount);
      if (artisanShare === null) {
        return { ...base, incomplete: true, incompleteReason: 'split settlement missing artisanAmount' };
      }
      earnedKobo = artisanShare;
      earnedAt = dateOf(settlement.decidedAt) || base.updatedAt;
      clientRefundKobo = koboOf(settlement.clientAmount) ?? 0;
      break;
    }
    case 'REFUNDED':
      payoutStatus = 'refunded';
      clientRefundKobo = koboOf(settlement?.clientAmount) ?? refundEntitlementKobo;
      break;
    case 'pending':
      payoutStatus = 'pending';
      break;
    default:
      payoutStatus = String(base.escrowStatus || base.status || 'unknown').toLowerCase();
  }

  return {
    ...base,
    jobValueKobo,
    totalPaidKobo,
    platformFeeKobo,
    commissionKobo,
    commissionPercent: breakdown.commissionPercent,
    commissionPlan: breakdown.commissionPlan,
    artisanLaborKobo,
    proformaDisbursedKobo,
    distributableKobo,
    promoDiscountKobo,
    promoCode: p.promoCode || null,
    walletAppliedKobo,
    guaranteeLevyKobo,
    guaranteeLevyPercent: Number(p.guaranteeLevyPercent || 0),
    guaranteeCapKobo: Math.max(Number(p.guaranteeCapKobo || 0), 0),
    guaranteeWindowDays: Math.max(Number(p.guaranteeWindowDays || 0), 0),
    guaranteeLevyRefundedKobo: Math.max(Number(p.guaranteeLevyRefundedKobo || 0), 0),
    cashPaidKobo,
    refundCashKobo: Number(p.refundCashKobo ?? settlement?.clientCashRefundKobo
      ?? Math.max(clientRefundKobo - Math.min(walletAppliedKobo, clientRefundKobo), 0)),
    refundWalletKobo: Number(p.refundWalletKobo ?? settlement?.clientWalletRefundKobo
      ?? Math.min(walletAppliedKobo, clientRefundKobo)),
    payoutStatus,
    earnedKobo,
    earnedAt,
    heldKobo,
    pendingKobo,
    clientRefundKobo,
    sortDate: earnedAt || base.refundedAt || base.paidAt || base.createdAt || base.updatedAt,
  };
}

async function queryBounded(collection: any, field: any, value: any): Promise<any> {
  const snap = await fb.db.collection(collection).where(field, '==', value).limit(QUERY_LIMIT).get();
  return { docs: snap.docs, truncated: snap.size >= QUERY_LIMIT };
}

async function loadDocsByIds(collection: any, ids: any): Promise<Map<any, any>> {
  const unique = [...new Set(ids.filter(Boolean))];
  const entries = await Promise.all(unique.map(async (id: any): Promise<any> => {
    const snap = await fb.db.collection(collection).doc(id).get();
    return [id, snap.exists ? snap.data() : null];
  }));
  return new Map(entries);
}

function proformasByJob(proformaDocs: any): Map<any, any> {
  const map = new Map<any, any>();
  for (const doc of proformaDocs) {
    const p = doc.data();
    if (!map.has(p.jobId)) map.set(p.jobId, []);
    map.get(p.jobId).push({ id: doc.id, ...p });
  }
  return map;
}

function disbursedKoboForJob(list: any): number {
  return (list || []).filter(isDisbursedProforma)
    .reduce((sum: any, p: any) => sum + (koboOf(p.total_amount ?? p.totalAmount) || 0), 0);
}

async function loadArtisanData(uid: any): Promise<any> {
  const [paymentsQ, proformasQ, jobsQ, disputesQ] = await Promise.all([
    queryBounded('payments', 'artisanId', uid),
    queryBounded('proformas', 'artisanId', uid),
    queryBounded('jobs', 'artisanId', uid),
    queryBounded('disputes', 'artisanId', uid),
  ]);
  const jobs = new Map(jobsQ.docs.map((d: any) => [d.id, d.data()]));
  const byJob = proformasByJob(proformasQ.docs);
  const payments = paymentsQ.docs.map((d: any) => normalizePayment(
    d.id, d.data(), disbursedKoboForJob(byJob.get(d.data().jobId)),
  ));
  const clientUsers = await loadDocsByIds('users', payments.map((p: any) => p.clientId));
  return {
    payments,
    proformas: proformasQ.docs.map((d: any) => ({ id: d.id, ...d.data() })),
    proformasByJob: byJob,
    jobs,
    disputes: disputesQ.docs.map((d: any) => ({ id: d.id, ...d.data() })),
    clientUsers,
    truncated: paymentsQ.truncated || proformasQ.truncated || jobsQ.truncated || disputesQ.truncated,
  };
}

function summarizeArtisan(data: any, now: Date = new Date()): any {
  const usable = data.payments.filter((p: any) => !p.incomplete);
  const incomplete = data.payments.filter((p: any) => p.incomplete);

  // A dispute in pending_execution has a decided artisan amount on its way:
  // move it out of "held" into "pending" so it is not double-counted.
  const pendingDisputeByJob = new Map<any, any>();
  for (const d of data.disputes) {
    if (d.status === 'pending_execution') {
      const kobo = koboOf(d.decision?.artisanAmount);
      if (kobo !== null) pendingDisputeByJob.set(d.jobId, kobo);
    }
  }

  let totalEarnedKobo = 0;
  let heldKobo = 0;
  let pendingKobo = 0;
  let commissionDeductedKobo = 0;
  let commissionOnHeldKobo = 0;
  const counts = { paid_jobs: 0, held_jobs: 0, split_jobs: 0, refunded_jobs: 0, releasing_jobs: 0 };
  const thisMonth = lagosMonthKey(now);
  const lastMonthDate = new Date(now.getTime());
  lastMonthDate.setUTCDate(1);
  lastMonthDate.setUTCMonth(lastMonthDate.getUTCMonth() - 1);
  const lastMonth = lagosMonthKey(lastMonthDate);
  let earnedThisMonthKobo = 0;
  let earnedLastMonthKobo = 0;

  for (const p of usable) {
    if (p.payoutStatus === 'paid' || p.payoutStatus === 'split') {
      totalEarnedKobo += p.earnedKobo;
      commissionDeductedKobo += p.commissionKobo;
      if (p.payoutStatus === 'paid') counts.paid_jobs += 1; else counts.split_jobs += 1;
      const month = lagosMonthKey(p.earnedAt);
      if (month === thisMonth) earnedThisMonthKobo += p.earnedKobo;
      if (month === lastMonth) earnedLastMonthKobo += p.earnedKobo;
    } else if (p.payoutStatus === 'held') {
      counts.held_jobs += 1;
      commissionOnHeldKobo += p.commissionKobo;
      const pendingDispute = pendingDisputeByJob.get(p.jobId);
      if (pendingDispute !== undefined) {
        pendingKobo += pendingDispute;
      } else {
        heldKobo += p.heldKobo;
      }
    } else if (p.payoutStatus === 'releasing') {
      counts.releasing_jobs += 1;
      pendingKobo += p.pendingKobo;
    } else if (p.payoutStatus === 'refunded') {
      counts.refunded_jobs += 1;
    }
  }

  const proformaDisbursedKobo = data.proformas.filter(isDisbursedProforma)
    .reduce((sum: any, p: any) => sum + (koboOf(p.total_amount ?? p.totalAmount) || 0), 0);
  const proformaPendingKobo = data.proformas
    .filter((p: any) => ['pending', 'processing'].includes(p.status))
    .reduce((sum: any, p: any) => sum + (koboOf(p.total_amount ?? p.totalAmount) || 0), 0);
  const completedJobs = [...data.jobs.values()].filter((j: any) => j.status === 'completed').length;

  return {
    currency: 'NGN',
    total_earned: money(totalEarnedKobo),
    held_in_escrow: money(heldKobo),
    pending_execution: money(pendingKobo),
    proforma_disbursed: money(proformaDisbursedKobo),
    proforma_pending: money(proformaPendingKobo),
    commission_deducted: money(commissionDeductedKobo),
    commission_on_held: money(commissionOnHeldKobo),
    earned_this_month: money(earnedThisMonthKobo),
    earned_last_month: money(earnedLastMonthKobo),
    completed_jobs: completedJobs,
    counts,
    incomplete_records: incomplete.length,
    truncated: data.truncated,
    as_of: now.toISOString(),
  };
}

function payoutRow(p: any, data: any): any {
  const job = data.jobs.get(p.jobId) || {};
  const netPaidKobo = ['paid', 'split'].includes(p.payoutStatus) ? p.earnedKobo : 0;
  return {
    type: 'payout',
    id: p.reference,
    reference: p.reference,
    job_id: p.jobId,
    job_title: job.title || null,
    trade: job.trade || job.trade_needed || null,
    client_first_name: firstNameOf(data.clientUsers.get(p.clientId)),
    status: p.payoutStatus,
    disputed: Boolean(job.openDisputeId),
    gross_job_value: money(p.jobValueKobo),
    platform_fee: money(p.platformFeeKobo),
    commission: money(p.commissionKobo),
    commission_percent: p.commissionPercent ?? null,
    commission_plan: p.commissionPlan ?? null,
    proforma_disbursed: money(p.proformaDisbursedKobo),
    net_expected: money(p.distributableKobo),
    net_paid: money(netPaidKobo),
    client_refund: money(p.clientRefundKobo),
    transfer_reference: p.transferReference,
    held_at: toIso(p.paidAt),
    released_at: toIso(p.earnedAt),
    refunded_at: toIso(p.refundedAt),
    created_at: toIso(p.createdAt),
    derived_fields: p.derivedFields,
    _sort: p.sortDate ? p.sortDate.getTime() : 0,
  };
}

function proformaRow(p: any, data: any): any {
  const job = data.jobs.get(p.jobId) || {};
  const amountKobo = koboOf(p.total_amount ?? p.totalAmount) || 0;
  const status = isDisbursedProforma(p) ? 'disbursed'
    : p.status === 'rejected' ? 'rejected'
      : p.status === 'processing' ? 'processing' : 'pending';
  const date = dateOf(p.approvedAt) || dateOf(p.createdAt) || dateOf(p.updatedAt);
  return {
    type: 'proforma',
    id: p.id,
    job_id: p.jobId || null,
    job_title: job.title || null,
    trade: job.trade || job.trade_needed || null,
    supplier_name: p.supplier_name || p.supplierName || null,
    status,
    amount: money(amountKobo),
    transfer_reference: p.transferDetails?.reference || (status === 'disbursed' ? `proforma_${p.id}` : null),
    submitted_at: toIso(p.createdAt),
    disbursed_at: status === 'disbursed' ? toIso(p.approvedAt || p.updatedAt) : null,
    created_at: toIso(p.createdAt),
    _sort: date ? date.getTime() : 0,
  };
}

function parsePagination(query: any): { page: number; limit: number } {
  const page = Math.max(1, Number.parseInt(query.page, 10) || 1);
  const limit = Math.min(50, Math.max(1, Number.parseInt(query.limit, 10) || 20));
  return { page, limit };
}

const EarningsService: Record<string, any> = {
  async artisanEarnings(uid: any) {
    const data = await loadArtisanData(uid);
    return summarizeArtisan(data);
  },

  async artisanPayouts(uid: any, query: any = {}) {
    const type = ['all', 'payout', 'proforma'].includes(query.type) ? query.type : 'all';
    const { page, limit } = parsePagination(query);
    const data = await loadArtisanData(uid);

    const usable = data.payments.filter((p: any) => !p.incomplete
      && ['held', 'releasing', 'paid', 'refunded', 'split', 'refunding'].includes(p.payoutStatus));
    let rows: any[] = [];
    if (type !== 'proforma') rows = rows.concat(usable.map((p: any) => payoutRow(p, data)));
    if (type !== 'payout') rows = rows.concat(data.proformas.map((p: any) => proformaRow(p, data)));
    rows.sort((a: any, b: any) => b._sort - a._sort);

    const total = rows.length;
    const pageRows = rows.slice((page - 1) * limit, page * limit)
      .map(({ _sort, ...row }: any) => row);
    return {
      rows: pageRows,
      pagination: { page, limit, total, total_pages: Math.max(1, Math.ceil(total / limit)) },
      summary: summarizeArtisan(data),
      incomplete_records: data.payments.filter((p: any) => p.incomplete).length,
      truncated: data.truncated,
    };
  },

  async clientPayments(uid: any, query: any = {}) {
    const { page, limit } = parsePagination(query);
    const data = await loadClientData(uid);
    const rows = data.payments
      .filter((p: any) => !p.incomplete && p.payoutStatus !== 'superseded' && p.status !== 'superseded')
      .map((p: any) => clientPaymentRow(p, data))
      .sort((a: any, b: any) => b._sort - a._sort);
    const total = rows.length;
    return {
      rows: rows.slice((page - 1) * limit, page * limit).map(({ _sort, ...row }: any) => row),
      pagination: { page, limit, total, total_pages: Math.max(1, Math.ceil(total / limit)) },
      incomplete_records: data.payments.filter((p: any) => p.incomplete).length,
      truncated: data.truncated,
    };
  },

  async clientReceipt(uid: any, jobId: any) {
    const data = await loadClientData(uid);
    const candidates = data.payments.filter((p: any) => p.jobId === jobId && !p.incomplete
      && p.status !== 'superseded' && p.payoutStatus !== 'superseded');
    if (!candidates.length) {
      // Own-only: another client's job and a nonexistent job look the same.
      throw new ApiError(404, 'No payment receipt found for this job.', 'RECEIPT_NOT_FOUND');
    }
    const job = data.jobs.get(jobId) || {};
    const payment = candidates.find((p: any) => p.reference === job.paymentReference)
      || candidates.sort((a: any, b: any) => (b.sortDate?.getTime() || 0) - (a.sortDate?.getTime() || 0))[0];
    const proformas = (data.proformasByJob.get(jobId) || []).map((p: any) => ({
      id: p.id,
      supplier_name: p.supplier_name || p.supplierName || null,
      amount: money(koboOf(p.total_amount ?? p.totalAmount) || 0),
      status: isDisbursedProforma(p) ? 'disbursed' : (p.status || 'pending'),
      disbursed_at: isDisbursedProforma(p) ? toIso(p.approvedAt || p.updatedAt) : null,
    }));
    const outcome = payment.payoutStatus === 'paid' ? 'released_to_artisan'
      : payment.payoutStatus === 'split' ? 'split_settled'
        : payment.payoutStatus === 'refunded' ? 'refunded'
          : payment.payoutStatus === 'held' ? 'held_in_escrow'
            : payment.payoutStatus;
    return {
      receipt_number: payment.reference,
      currency: payment.currency,
      job: {
        id: jobId,
        title: job.title || null,
        trade: job.trade || job.trade_needed || null,
        description: job.description || null,
        status: job.status || null,
      },
      client_name: fullNameOf(null, data.clientUser),
      artisan_name: fullNameOf(data.artisanProfiles.get(payment.artisanId), data.artisanUsers.get(payment.artisanId)),
      budget: money(payment.jobValueKobo),
      platform_fee: money(payment.platformFeeKobo),
      guarantee_levy: money(payment.guaranteeLevyKobo || 0),
      guarantee: payment.guaranteeLevyKobo > 0 ? {
        levy_percent: payment.guaranteeLevyPercent,
        cap_kobo: payment.guaranteeCapKobo,
        claim_window_days: payment.guaranteeWindowDays,
        levy_refunded: money(payment.guaranteeLevyRefundedKobo || 0),
      } : null,
      promo_discount: money(payment.promoDiscountKobo || 0),
      promo_code: payment.promoCode || null,
      wallet_applied: money(payment.walletAppliedKobo || 0),
      cash_paid: money(payment.cashPaidKobo ?? payment.totalPaidKobo),
      total_paid: money(payment.totalPaidKobo),
      commission: money(payment.commissionKobo),
      proforma_disbursed: money(payment.proformaDisbursedKobo),
      artisan_net: money(['paid', 'split'].includes(payment.payoutStatus) ? payment.earnedKobo : payment.distributableKobo),
      refund_amount: money(payment.clientRefundKobo),
      refund_cash: money(payment.refundCashKobo || 0),
      refund_wallet: money(payment.refundWalletKobo || 0),
      escrow_status: payment.escrowStatus,
      payment_status: payment.status,
      outcome,
      disputed: Boolean(job.openDisputeId),
      references: {
        payment: payment.reference,
        transfer: payment.transferReference,
      },
      dates: {
        created_at: toIso(payment.createdAt),
        paid_at: toIso(payment.paidAt),
        released_at: toIso(payment.earnedAt),
        refunded_at: toIso(payment.refundedAt),
      },
      proformas,
      derived_fields: payment.derivedFields,
    };
  },
};

async function loadClientData(uid: any): Promise<any> {
  const paymentsQ = await queryBounded('payments', 'clientId', uid);
  const jobIds = paymentsQ.docs.map((d: any) => d.data().jobId);
  const [jobs, proformasSnap] = await Promise.all([
    loadDocsByIds('jobs', jobIds),
    // Proformas carry artisanId, not clientId; fetch per job (bounded by own payments).
    Promise.all([...new Set(jobIds.filter(Boolean))].map(async (jobId: any) => {
      const snap = await fb.db.collection('proformas').where('jobId', '==', jobId).limit(100).get();
      return snap.docs;
    })),
  ]);
  const proformaDocs = proformasSnap.flat();
  const byJob = proformasByJob(proformaDocs);
  const payments = paymentsQ.docs.map((d: any) => normalizePayment(
    d.id, d.data(), disbursedKoboForJob(byJob.get(d.data().jobId)),
  ));
  const [artisanProfiles, artisanUsers, clientSnap] = await Promise.all([
    loadDocsByIds('artisanProfiles', payments.map((p: any) => p.artisanId)),
    loadDocsByIds('users', payments.map((p: any) => p.artisanId)),
    fb.db.collection('users').doc(uid).get(),
  ]);
  return {
    payments,
    jobs,
    proformasByJob: byJob,
    artisanProfiles,
    artisanUsers,
    clientUser: clientSnap.exists ? clientSnap.data() : null,
    truncated: paymentsQ.truncated,
  };
}

function clientPaymentRow(p: any, data: any): any {
  const job = data.jobs.get(p.jobId) || {};
  return {
    id: p.reference,
    reference: p.reference,
    job_id: p.jobId,
    job_title: job.title || null,
    job_description: job.description || null,
    trade: job.trade || job.trade_needed || null,
    artisan_name: fullNameOf(data.artisanProfiles.get(p.artisanId), data.artisanUsers.get(p.artisanId)),
    status: p.payoutStatus,
    escrow_status: p.escrowStatus,
    disputed: Boolean(job.openDisputeId),
    budget: money(p.jobValueKobo),
    platform_fee: money(p.platformFeeKobo),
    guarantee_levy: money(p.guaranteeLevyKobo || 0),
    promo_discount: money(p.promoDiscountKobo || 0),
    promo_code: p.promoCode || null,
    wallet_applied: money(p.walletAppliedKobo || 0),
    cash_paid: money(p.cashPaidKobo ?? p.totalPaidKobo),
    total_paid: money(p.totalPaidKobo),
    proforma_disbursed: money(p.proformaDisbursedKobo),
    refund_amount: money(p.clientRefundKobo),
    paid_at: toIso(p.paidAt),
    released_at: toIso(p.earnedAt),
    refunded_at: toIso(p.refundedAt),
    created_at: toIso(p.createdAt),
    _sort: p.sortDate ? p.sortDate.getTime() : 0,
  };
}

export { EarningsService, normalizePayment, summarizeArtisan, lagosMonthKey };
