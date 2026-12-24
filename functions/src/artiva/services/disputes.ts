import * as crypto from 'crypto';
import { fb, DocData } from '../db';
import { EscrowService } from './escrow';
import { PaystackService } from './paystack';
import * as NotificationService from './notifications';
import { ApiError } from '../errors';
import { Logger } from '../logger';
import { round2, toIso, jobView } from '../helpers';
import { signFilePath } from '../fileLinks';
import { WalletService } from './wallet';
import { GuaranteeService } from './guarantee';

/**
 * Dispute resolution. While a dispute is open/under_review/pending_execution
 * the job carries openDisputeId and every money path (release, refund,
 * proforma disbursement, cron auto-refund) refuses with 409 DISPUTE_FROZEN.
 * Money moves only through an admin decision executed here:
 *  - release: artisan gets distributable = jobValue − commission − proforma disbursed
 *  - refund:  client gets total paid − proforma disbursed (fee/commission returned)
 *  - split:   admin sets artisan amount/% of distributable; client gets the rest
 *    of distributable; platform keeps fee + commission (as on normal release)
 * Decision is claimed transactionally into pending_execution with exact kobo
 * amounts and deterministic references; each provider step is recorded as it
 * completes, so a provider failure is retryable and never double-pays.
 */

const OPEN_STATES = ['open', 'under_review', 'pending_execution'];
const CATEGORIES = [
  'work_not_done', 'work_quality', 'artisan_no_show', 'client_unresponsive',
  'price_disagreement', 'materials_disagreement', 'safety_concern', 'other',
];
const OUTCOMES = ['release', 'refund', 'split'];

const now = (): any => fb.FieldValue.serverTimestamp();
const auditEntry = (actorUid: any, action: any, reason: any = null): DocData => ({
  actorUid, action, reason: reason || null, at: new Date().toISOString(),
});
const kobo = (naira: any): number => Math.round(round2(naira) * 100);
const naira = (k: any): number => round2(k / 100);

async function loadJobPayment(jobId: any): Promise<any> {
  const jobRef = fb.db.collection('jobs').doc(jobId);
  const jobSnap = await jobRef.get();
  if (!jobSnap.exists) throw new ApiError(404, 'Job not found', 'JOB_NOT_FOUND');
  const job = jobSnap.data();
  if (!job.paymentReference) throw new ApiError(409, 'No escrow payment is held for this job.', 'ESCROW_NOT_HELD');
  const payRef = fb.db.collection('payments').doc(job.paymentReference);
  const paySnap = await payRef.get();
  if (!paySnap.exists) throw new ApiError(404, 'Payment document not found', 'PAYMENT_NOT_FOUND');
  return { jobRef, job, payRef, payment: paySnap.data() };
}

/** Exact money context for a job, in kobo. */
async function moneyContext(jobId: any, payment: any): Promise<any> {
  const disbursed = await EscrowService.proformaDisbursed(jobId, payment);
  // Snapshotted commission (Free 10% / Pro rate frozen at confirmation):
  // a later plan change never moves dispute distributable amounts.
  const breakdown = EscrowService.breakdownForPayment(payment);
  const distributableKobo = Math.max(kobo(breakdown.artisanLabor) - kobo(disbursed), 0);
  // Refund returns what the client actually paid: gross − disbursed − promo
  // (promo extinguished, never cash). Split shares are unchanged by promo.
  const funding = EscrowService.fundingOf(payment);
  // Guarantee levy: refunded with a full refund only when no claim was
  // made; release/split keeps it in the fund (job stays claimable).
  const guaranteeClaimMade = funding.guaranteeLevyKobo > 0
    ? await GuaranteeService.hasClaimForJob(jobId) : false;
  const guaranteeLevyRetainedKobo = guaranteeClaimMade ? funding.guaranteeLevyKobo : 0;
  const refundKobo = Math.max(
    funding.grossTotalKobo - kobo(disbursed) - funding.promoDiscountKobo - guaranteeLevyRetainedKobo, 0,
  );
  return {
    jobValue: breakdown.jobValue,
    platformFee: breakdown.platformFee,
    commission: breakdown.commission,
    commissionPercent: breakdown.commissionPercent,
    commissionPlan: breakdown.commissionPlan,
    totalPaid: round2(payment.amount),
    cashPaidKobo: Number(payment.cashPaidKobo ?? funding.cashDueKobo),
    walletAppliedKobo: funding.walletAppliedKobo,
    promoDiscountKobo: funding.promoDiscountKobo,
    promoCode: payment.promoCode || null,
    guaranteeLevyKobo: funding.guaranteeLevyKobo,
    guaranteeLevyPercent: Number(payment.guaranteeLevyPercent || 0),
    guaranteeCapKobo: Math.max(Number(payment.guaranteeCapKobo || 0), 0),
    guaranteeWindowDays: Math.max(Number(payment.guaranteeWindowDays || 0), 0),
    guaranteeClaimMade,
    guaranteeLevyRetainedKobo,
    proformaDisbursed: disbursed,
    distributable: naira(distributableKobo),
    distributableKobo,
    maxRefund: naira(refundKobo),
    maxRefundKobo: refundKobo,
    escrowStatus: payment.escrowStatus,
  };
}

async function validateEvidencePaths(paths: any, { jobId, uid, isAdmin }: any): Promise<any[]> {
  if (paths === undefined || paths === null) return [];
  if (!Array.isArray(paths) || paths.length > 5) {
    throw new ApiError(400, 'evidence_paths must be an array of at most 5 uploaded files.', 'INVALID_EVIDENCE');
  }
  const validated: any[] = [];
  for (const path of paths) {
    if (typeof path !== 'string' || !/^uploads\/dispute-evidence\/[a-f0-9]+\.(jpg|png|webp)$/.test(path)) {
      throw new ApiError(400, 'Upload evidence first (POST /api/disputes/evidence/:jobId).', 'INVALID_EVIDENCE');
    }
    const snap = await fb.db.collection('uploads').where('path', '==', path).limit(1).get();
    if (snap.empty) throw new ApiError(400, 'Evidence file not found. Upload it first.', 'EVIDENCE_NOT_FOUND');
    const upload = snap.docs[0].data();
    if (upload.jobId !== jobId || upload.kind !== 'dispute-evidence' || (upload.uid !== uid && !isAdmin)) {
      throw new ApiError(403, 'This evidence file does not belong to this job.', 'PERMISSION_DENIED');
    }
    validated.push({ path, uploadedBy: uid, at: new Date().toISOString() });
  }
  return validated;
}

function flattenEvidence(d: any): any[] {
  const items = [...(d.evidence || [])];
  for (const r of d.responses || []) items.push(...(r.evidence || []));
  return items;
}

function disputeView(id: string, d: DocData, context: any = null): DocData {
  const evidence = flattenEvidence(d).map((e: any, index: number) => ({
    index,
    uploaded_by: e.uploadedBy,
    at: e.at || null,
    url: signFilePath(`/api/disputes/${id}/evidence/${index}`),
  }));
  return {
    id,
    job_id: d.jobId, jobId: d.jobId,
    client_id: d.clientId, artisan_id: d.artisanId,
    opened_by: d.openedBy, opened_by_role: d.openedByRole,
    reason_category: d.reasonCategory,
    description: d.description,
    status: d.status,
    responses: (d.responses || []).map((r: any) => ({
      uid: r.uid, role: r.role, message: r.message, at: r.at,
      evidence_count: (r.evidence || []).length,
    })),
    evidence,
    decision: d.decision || null,
    execution_error: d.executionError || null,
    audit: d.audit || [],
    money: context,
    created_at: toIso(d.createdAt),
    updated_at: toIso(d.updatedAt),
    resolved_at: toIso(d.resolvedAt),
  };
}

async function contextFor(d: any): Promise<any> {
  try {
    const { job, payment } = await loadJobPayment(d.jobId);
    const money = await moneyContext(d.jobId, payment);
    const proformasSnap = await fb.db.collection('proformas').where('jobId', '==', d.jobId).get();
    return {
      ...money,
      job: jobView(d.jobId, job),
      proformas: proformasSnap.docs.map((doc: any) => ({
        id: doc.id,
        supplier_name: doc.data().supplier_name || '',
        total_amount: Number(doc.data().total_amount || 0),
        status: doc.data().status,
        payout_status: doc.data().payoutStatus,
      })),
    };
  } catch {
    return null;
  }
}

function assertParticipant(d: any, user: any, isAdmin: any): void {
  if (d.clientId !== user.uid && d.artisanId !== user.uid && !isAdmin) {
    throw new ApiError(403, 'You are not a participant in this dispute.', 'PERMISSION_DENIED');
  }
}

async function loadDispute(id: any): Promise<any> {
  const ref = fb.db.collection('disputes').doc(id);
  const snap = await ref.get();
  if (!snap.exists) throw new ApiError(404, 'Dispute not found', 'DISPUTE_NOT_FOUND');
  return { ref, dispute: snap.data() };
}

const DisputeService: Record<string, any> = {
  OPEN_STATES,
  CATEGORIES,
  disputeView,

  async open({ jobId, uid, isAdmin, body }: any) {
    const category = String(body.reason_category || body.reasonCategory || '').trim();
    const description = String(body.description || '').trim();
    if (!CATEGORIES.includes(category)) {
      throw new ApiError(400, `reason_category must be one of: ${CATEGORIES.join(', ')}`, 'INVALID_CATEGORY');
    }
    if (description.length < 10) throw new ApiError(400, 'Please describe the problem (at least 10 characters).', 'DESCRIPTION_REQUIRED');
    const evidence = await validateEvidencePaths(body.evidence_paths || body.evidencePaths, { jobId, uid, isAdmin });

    const { jobRef, payRef } = await loadJobPayment(jobId);
    const disputeId = `dsp_${crypto.randomBytes(12).toString('hex')}`;
    const disputeRef = fb.db.collection('disputes').doc(disputeId);
    let created: any = null;

    await fb.db.runTransaction(async (tx: any) => {
      const [jobSnap, paySnap] = await Promise.all([tx.get(jobRef), tx.get(payRef)]);
      const job = jobSnap.data(); const payment = paySnap.data();
      const role = job.clientId === uid ? 'client' : (job.artisanId === uid ? 'artisan' : null);
      if (!role) throw new ApiError(403, 'Only the client or assigned artisan can open a dispute on this job.', 'PERMISSION_DENIED');
      if (job.openDisputeId) throw new ApiError(409, 'A dispute is already open on this job.', 'DISPUTE_ALREADY_OPEN');
      if (payment.status !== 'paid' || !EscrowService.HELD_STATES.includes(payment.escrowStatus)) {
        throw new ApiError(409, `Escrow is ${payment.escrowStatus}; disputes require funds held in escrow.`, 'ESCROW_NOT_HELD');
      }
      if (payment.disbursementInFlight) {
        throw new ApiError(409, 'A supplier disbursement is in progress; retry in a moment.', 'DISBURSEMENT_IN_FLIGHT');
      }
      if (['refunded', 'cancelled'].includes(job.status)) {
        throw new ApiError(409, `Job is ${job.status}; a dispute cannot be opened.`, 'JOB_CLOSED');
      }
      created = {
        jobId, clientId: job.clientId, artisanId: job.artisanId,
        paymentReference: job.paymentReference,
        openedBy: uid, openedByRole: role,
        reasonCategory: category, description: description.slice(0, 5000),
        evidence, responses: [], status: 'open',
        decision: null, execution: null, executionError: null,
        audit: [auditEntry(uid, 'opened', category)],
        createdAt: now(), updatedAt: now(),
      };
      tx.set(disputeRef, created);
      tx.update(jobRef, { openDisputeId: disputeId, disputeStatus: 'open', updatedAt: now() });
    });

    const counterparty = created.openedByRole === 'client' ? created.artisanId : created.clientId;
    const money = await moneyContext(jobId, (await payRef.get()).data()).catch(() => null);
    await NotificationService.notifyUser({
      uid: counterparty, event: 'dispute_opened', jobId, entityId: disputeId,
      amount: money?.distributable ?? null, dedupeState: 'opened',
      message: 'A dispute was opened on your job. Funds are frozen until Artiva reviews it — please respond with your side and any evidence.',
      extra: { disputeId },
    });
    if (process.env.ADMIN_UID && process.env.ADMIN_UID !== uid) {
      await NotificationService.notifyUser({
        uid: process.env.ADMIN_UID, event: 'dispute_opened_admin', jobId, entityId: disputeId,
        dedupeState: 'opened',
        message: `New dispute ${disputeId} opened on job ${jobId} (${category}). Funds frozen.`,
        extra: { disputeId },
      });
    }
    // An open dispute counts toward the artisan's dispute rate immediately.
    await require('./trust').recomputeQuietly(created.artisanId, 'dispute_opened');
    Logger.info(`Dispute ${disputeId} opened on job ${jobId} by ${created.openedByRole}`);
    return disputeView(disputeId, created, await contextFor(created));
  },

  async get(id: any, user: any, isAdmin: any) {
    const { dispute } = await loadDispute(id);
    assertParticipant(dispute, user, isAdmin);
    return disputeView(id, dispute, await contextFor(dispute));
  },

  async listMine(user: any) {
    const [asClient, asArtisan] = await Promise.all([
      fb.db.collection('disputes').where('clientId', '==', user.uid).get(),
      fb.db.collection('disputes').where('artisanId', '==', user.uid).get(),
    ]);
    const byId = new Map<string, any>();
    [...asClient.docs, ...asArtisan.docs].forEach((d: any) => byId.set(d.id, d));
    const disputes = [...byId.values()].map((d: any) => disputeView(d.id, d.data()));
    disputes.sort((a: any, b: any) => String(b.created_at).localeCompare(String(a.created_at)));
    return disputes;
  },

  async forJob(jobId: any, user: any, isAdmin: any) {
    const jobSnap = await fb.db.collection('jobs').doc(jobId).get();
    if (!jobSnap.exists) throw new ApiError(404, 'Job not found', 'JOB_NOT_FOUND');
    const job = jobSnap.data();
    if (job.clientId !== user.uid && job.artisanId !== user.uid && !isAdmin) {
      throw new ApiError(403, 'You are not a participant in this job.', 'PERMISSION_DENIED');
    }
    const snap = await fb.db.collection('disputes').where('jobId', '==', jobId).get();
    const disputes: any[] = [];
    for (const doc of snap.docs) disputes.push(disputeView(doc.id, doc.data(), await contextFor(doc.data())));
    disputes.sort((a: any, b: any) => String(b.created_at).localeCompare(String(a.created_at)));
    return disputes;
  },

  async respond(id: any, user: any, isAdmin: any, body: any) {
    const message = String(body.message || '').trim();
    if (message.length < 2) throw new ApiError(400, 'A response message is required.', 'MESSAGE_REQUIRED');
    const { ref, dispute } = await loadDispute(id);
    assertParticipant(dispute, user, isAdmin);
    const evidence = await validateEvidencePaths(body.evidence_paths || body.evidencePaths, {
      jobId: dispute.jobId, uid: user.uid, isAdmin,
    });
    let updated: any = null;
    await fb.db.runTransaction(async (tx: any) => {
      const snap = await tx.get(ref);
      const d = snap.data();
      if (!['open', 'under_review'].includes(d.status)) {
        throw new ApiError(409, `Dispute is ${d.status}; responses are closed.`, 'DISPUTE_CLOSED');
      }
      const role = d.clientId === user.uid ? 'client' : (d.artisanId === user.uid ? 'artisan' : 'admin');
      updated = {
        ...d,
        responses: [...(d.responses || []), {
          uid: user.uid, role, message: message.slice(0, 5000), evidence,
          at: new Date().toISOString(),
        }],
        audit: [...(d.audit || []), auditEntry(user.uid, 'responded')],
        updatedAt: now(),
      };
      tx.update(ref, { responses: updated.responses, audit: updated.audit, updatedAt: now() });
    });
    const other = dispute.clientId === user.uid ? dispute.artisanId : dispute.clientId;
    if (other && other !== user.uid) {
      await NotificationService.notifyUser({
        uid: other, event: 'dispute_response', jobId: dispute.jobId, entityId: id,
        dedupeState: `response_${updated.responses.length}`,
        message: 'The other party responded to the dispute on your job.',
        extra: { disputeId: id },
      });
    }
    return disputeView(id, updated, await contextFor(updated));
  },

  async withdraw(id: any, user: any) {
    const { ref, dispute } = await loadDispute(id);
    if (dispute.openedBy !== user.uid) {
      throw new ApiError(403, 'Only the person who opened the dispute can withdraw it.', 'PERMISSION_DENIED');
    }
    return this._closeWithoutMoney(ref, dispute, {
      status: 'withdrawn', actorUid: user.uid, action: 'withdrawn',
      reason: 'Withdrawn by opener',
    });
  },

  async review(id: any, adminUid: any) {
    const { ref, dispute } = await loadDispute(id);
    if (dispute.clientId === adminUid || dispute.artisanId === adminUid) {
      throw new ApiError(403, 'You cannot review a dispute on a job you are party to.', 'PERMISSION_DENIED');
    }
    let updated: any = null;
    await fb.db.runTransaction(async (tx: any) => {
      const snap = await tx.get(ref);
      const d = snap.data();
      if (d.status === 'under_review') { updated = d; return; }
      if (d.status !== 'open') throw new ApiError(409, `Dispute is ${d.status}; it cannot move to review.`, 'DISPUTE_NOT_OPEN');
      updated = { ...d, status: 'under_review', audit: [...(d.audit || []), auditEntry(adminUid, 'under_review')] };
      tx.update(ref, { status: 'under_review', audit: updated.audit, updatedAt: now() });
      tx.update(fb.db.collection('jobs').doc(d.jobId), { disputeStatus: 'under_review', updatedAt: now() });
    });
    return disputeView(id, updated, await contextFor(updated));
  },

  async reject(id: any, adminUid: any, reason: any) {
    const { ref, dispute } = await loadDispute(id);
    if (dispute.clientId === adminUid || dispute.artisanId === adminUid) {
      throw new ApiError(403, 'You cannot decide a dispute on a job you are party to.', 'PERMISSION_DENIED');
    }
    if (!String(reason || '').trim()) throw new ApiError(400, 'A reason is required to dismiss a dispute.', 'REASON_REQUIRED');
    return this._closeWithoutMoney(ref, dispute, {
      status: 'rejected', actorUid: adminUid, action: 'rejected', reason: String(reason).trim(),
    });
  },

  /** Withdraw/reject: unfreeze, no money moves, notify both parties. */
  async _closeWithoutMoney(ref: any, _dispute: any, { status, actorUid, action, reason }: any) {
    let updated: any = null;
    await fb.db.runTransaction(async (tx: any) => {
      const snap = await tx.get(ref);
      const d = snap.data();
      if (!['open', 'under_review'].includes(d.status)) {
        throw new ApiError(409, `Dispute is ${d.status}; it cannot be ${action}.`, 'DISPUTE_NOT_OPEN');
      }
      updated = {
        ...d, status,
        decision: { outcome: status, reason, decidedBy: actorUid, decidedAt: new Date().toISOString() },
        audit: [...(d.audit || []), auditEntry(actorUid, action, reason)],
      };
      tx.update(ref, {
        status, decision: updated.decision, audit: updated.audit,
        resolvedAt: now(), updatedAt: now(),
      });
      const jobRef = fb.db.collection('jobs').doc(d.jobId);
      const jobSnap = await tx.get(jobRef);
      const jobUpdate: DocData = {
        openDisputeId: fb.FieldValue.delete(), disputeStatus: status, updatedAt: now(),
      };
      // If the no-response deadline passed while frozen, restart the clock so
      // unfreezing does not instantly auto-refund.
      const deadline = jobSnap.data()?.noResponseDeadline;
      const deadlineDate = deadline?.toDate ? deadline.toDate() : (deadline ? new Date(deadline) : null);
      if (deadlineDate && deadlineDate <= new Date()) {
        jobUpdate.noResponseDeadline = require('./scheduling').noResponseDeadlineFor(jobSnap.data() || {});
        jobUpdate.noResponseWarningSentAt = fb.FieldValue.delete();
      }
      tx.update(jobRef, jobUpdate);
    });
    const money = await contextFor(updated);
    for (const uid of [updated.clientId, updated.artisanId]) {
      await NotificationService.notifyUser({
        uid, event: 'dispute_resolved', jobId: updated.jobId, entityId: ref.id,
        amount: money?.distributable ?? null, outcome: status === 'rejected' ? 'dismissed' : 'withdrawn',
        dedupeState: status,
        message: status === 'rejected'
          ? `The dispute on your job was dismissed: ${reason}. Escrow funds are unfrozen.`
          : 'The dispute on your job was withdrawn. Escrow funds are unfrozen.',
        extra: { disputeId: ref.id },
      });
    }
    // Dismissed/withdrawn disputes stop counting against the artisan.
    await require('./trust').recomputeQuietly(updated.artisanId, 'dispute_closed');
    return disputeView(ref.id, updated, money);
  },

  async adminQueue() {
    const snap = await fb.db.collection('disputes').where('status', 'in', OPEN_STATES).get();
    const rows: any[] = [];
    for (const doc of snap.docs) {
      rows.push({ id: doc.id, data: doc.data(), view: disputeView(doc.id, doc.data(), await contextFor(doc.data())) });
    }
    rows.sort((a: any, b: any) => String(a.view.created_at).localeCompare(String(b.view.created_at)));
    return rows.map((r: any) => r.view);
  },

  /**
   * Admin decision: release | refund | split. Claimed into pending_execution
   * with exact kobo amounts; provider steps recorded individually; calling
   * again with the same outcome resumes/retries, never double-pays.
   */
  async decide(id: any, adminUid: any, body: any) {
    const outcome = String(body.outcome || '').trim();
    const reason = String(body.reason || '').trim();
    if (!OUTCOMES.includes(outcome)) throw new ApiError(400, `outcome must be one of: ${OUTCOMES.join(', ')}`, 'INVALID_OUTCOME');
    if (!reason) throw new ApiError(400, 'A decision reason is required.', 'REASON_REQUIRED');
    const { ref, dispute } = await loadDispute(id);
    if (dispute.clientId === adminUid || dispute.artisanId === adminUid) {
      throw new ApiError(403, 'You cannot decide a dispute on a job you are party to.', 'PERMISSION_DENIED');
    }
    const { jobRef, payRef } = await loadJobPayment(dispute.jobId);
    const money0 = await moneyContext(dispute.jobId, (await payRef.get()).data());

    // Compute the split before claiming so bounds fail fast.
    let artisanKobo: any; let clientKobo: any;
    if (outcome === 'release') { artisanKobo = money0.distributableKobo; clientKobo = 0; }
    else if (outcome === 'refund') { artisanKobo = 0; clientKobo = money0.maxRefundKobo; }
    else {
      const hasAmount = body.artisan_amount !== undefined && body.artisan_amount !== null;
      const hasPercent = body.artisan_percent !== undefined && body.artisan_percent !== null;
      if (hasAmount === hasPercent) {
        throw new ApiError(400, 'Provide exactly one of artisan_amount or artisan_percent for a split.', 'SPLIT_INPUT_REQUIRED');
      }
      if (hasPercent) {
        const pct = Number(body.artisan_percent);
        if (!Number.isFinite(pct) || pct < 0 || pct > 100) throw new ApiError(400, 'artisan_percent must be between 0 and 100.', 'INVALID_SPLIT');
        artisanKobo = Math.round((money0.distributableKobo * pct) / 100);
      } else {
        artisanKobo = kobo(Number(body.artisan_amount));
        if (!Number.isFinite(artisanKobo) || artisanKobo < 0 || artisanKobo > money0.distributableKobo) {
          throw new ApiError(400, `artisan_amount must be between ₦0 and ₦${money0.distributable} (distributable).`, 'INVALID_SPLIT');
        }
      }
      clientKobo = money0.distributableKobo - artisanKobo;
    }

    let plan: any = null;
    await fb.db.runTransaction(async (tx: any) => {
      const [dSnap, jobSnap, paySnap] = await Promise.all([tx.get(ref), tx.get(jobRef), tx.get(payRef)]);
      const d = dSnap.data(); const job = jobSnap.data(); const payment = paySnap.data();
      if (d.status.startsWith('resolved_')) { plan = { alreadyResolved: true, dispute: d }; return; }
      if (d.status === 'pending_execution') {
        if (d.decision?.outcome !== outcome) {
          throw new ApiError(409, `A ${d.decision?.outcome} decision is already executing; it cannot be changed. Retry it to completion.`, 'DECISION_LOCKED');
        }
        plan = { dispute: d, job, payment, resume: true };
        return;
      }
      if (!['open', 'under_review'].includes(d.status)) {
        throw new ApiError(409, `Dispute is ${d.status}; it cannot be decided.`, 'DISPUTE_NOT_OPEN');
      }
      if (job.openDisputeId !== id) throw new ApiError(409, 'This dispute no longer freezes the job.', 'DISPUTE_NOT_OPEN');
      if (payment.status !== 'paid' || !EscrowService.HELD_STATES.includes(payment.escrowStatus)) {
        throw new ApiError(409, `Escrow is ${payment.escrowStatus}; decision cannot execute.`, 'ESCROW_NOT_HELD');
      }
      const decision = {
        outcome, reason, decidedBy: adminUid, decidedAt: new Date().toISOString(),
        artisanAmount: naira(artisanKobo), artisanAmountKobo: artisanKobo,
        clientAmount: naira(clientKobo), clientAmountKobo: clientKobo,
        distributable: money0.distributable, proformaDisbursed: money0.proformaDisbursed,
        commission: money0.commission, platformFee: money0.platformFee,
        commissionPercent: money0.commissionPercent, commissionPlan: money0.commissionPlan,
        promoDiscountKobo: money0.promoDiscountKobo,
        walletAppliedKobo: money0.walletAppliedKobo,
        guaranteeLevyKobo: money0.guaranteeLevyKobo,
      };
      const allocation = EscrowService.refundAllocation(payment, {
        outcome, clientAmountKobo: clientKobo,
        disbursedKobo: kobo(money0.proformaDisbursed),
        guaranteeLevyRetainedKobo: money0.guaranteeLevyRetainedKobo,
      });
      const execution = {
        artisanTransferDone: artisanKobo === 0,
        clientRefundDone: clientKobo === 0,
        clientCashRefundKobo: allocation.cashRefundKobo,
        clientWalletRefundKobo: allocation.walletRefundKobo,
        promoExtinguishedKobo: allocation.promoExtinguishedKobo,
        guaranteeLevyRefundedKobo: allocation.guaranteeLevyRefundedKobo,
        guaranteeLevyRetainedKobo: allocation.guaranteeLevyRetainedKobo,
        transferReference: `dispute_${id}_release`,
        refundNote: `Artiva dispute ${id} ${outcome} refund for job ${d.jobId}`,
      };
      const audit = [...(d.audit || []), auditEntry(adminUid, `decision_${outcome}`, reason)];
      tx.update(ref, {
        status: 'pending_execution', decision, execution, executionError: null,
        audit, updatedAt: now(),
      });
      tx.update(jobRef, { disputeStatus: 'pending_execution', updatedAt: now() });
      plan = { dispute: { ...d, status: 'pending_execution', decision, execution, audit }, job, payment };
    });

    if (plan.alreadyResolved) {
      return disputeView(id, plan.dispute, await contextFor(plan.dispute));
    }

    const d = plan.dispute;
    const { decision } = d;
    let execution = { ...d.execution };
    const recordStep = async (patch: any) => {
      execution = { ...execution, ...patch };
      await ref.update({ execution, updatedAt: now() });
    };

    try {
      if (!execution.artisanTransferDone) {
        const recipientCode = await EscrowService.artisanRecipientCode(d.artisanId);
        const transfer = await PaystackService.initiateTransfer({
          amountInKobo: decision.artisanAmountKobo,
          recipientCode,
          reason: `Artiva dispute ${outcome} payout for job ${d.jobId}`,
          reference: execution.transferReference,
        });
        await recordStep({
          artisanTransferDone: true,
          transfer: { status: transfer.status, transfer_code: transfer.transfer_code || null },
        });
      }
      if (!execution.clientRefundDone) {
        // Split the client amount across funding sources. Legacy executions
        // claimed before wallet/promo have no stored allocation: derive it.
        let { clientCashRefundKobo, clientWalletRefundKobo } = execution;
        if (clientCashRefundKobo === undefined || clientWalletRefundKobo === undefined) {
          const payment = (await payRef.get()).data();
          const allocation = EscrowService.refundAllocation(
            { reference: d.paymentReference, ...payment },
            {
              outcome, clientAmountKobo: decision.clientAmountKobo,
              disbursedKobo: kobo(decision.proformaDisbursed || 0),
              guaranteeLevyRetainedKobo: await GuaranteeService.hasClaimForJob(d.jobId)
                ? Math.max(Number(payment.guaranteeLevyKobo || 0), 0) : 0,
            },
          );
          execution.guaranteeLevyRefundedKobo = allocation.guaranteeLevyRefundedKobo;
          execution.guaranteeLevyRetainedKobo = allocation.guaranteeLevyRetainedKobo;
          clientCashRefundKobo = allocation.cashRefundKobo;
          clientWalletRefundKobo = allocation.walletRefundKobo;
          execution = {
            ...execution, clientCashRefundKobo, clientWalletRefundKobo,
            promoExtinguishedKobo: allocation.promoExtinguishedKobo,
          };
        }
        // Wallet re-credit first (idempotent): if the cash refund then fails,
        // retrying never double-credits or double-refunds cash.
        if (clientWalletRefundKobo > 0) {
          await WalletService.grantCredit({
            uid: d.clientId,
            amountKobo: clientWalletRefundKobo,
            reason: `Dispute ${outcome} refund to wallet for job ${d.jobId}`,
            source: 'refund',
            refType: 'dispute',
            refId: id,
            idempotencyKey: `dispute_${id}_client_refund`,
          });
        }
        if (clientCashRefundKobo > 0) {
          const mixedFunding = Number(decision.promoDiscountKobo || 0) > 0
            || Number(decision.walletAppliedKobo || 0) > 0
            || Number(execution.guaranteeLevyRetainedKobo || 0) > 0;
          await PaystackService.refundTransaction({
            reference: d.paymentReference,
            // Legacy all-cash full refund omits amount (whole transaction);
            // partial/split/mixed refunds send the exact cash kobo.
            amountInKobo: outcome === 'refund' && decision.proformaDisbursed === 0 && !mixedFunding
              ? undefined : clientCashRefundKobo,
            merchantNote: execution.refundNote,
          });
        }
        await recordStep({
          clientRefundDone: true, clientCashRefundKobo, clientWalletRefundKobo,
          promoExtinguishedKobo: execution.promoExtinguishedKobo || 0,
        });
      }
    } catch (err: any) {
      await ref.update({ executionError: err.message, updatedAt: now() }).catch(() => {});
      throw err instanceof ApiError ? err
        : new ApiError(502, `Dispute decision execution failed and can be retried: ${err.message}`, 'DECISION_EXECUTION_FAILED');
    }

    const finalStatus = `resolved_${outcome}`;
    let finalDispute: any = null;
    await fb.db.runTransaction(async (tx: any) => {
      const dSnap = await tx.get(ref);
      const current = dSnap.data();
      if (current.status === finalStatus) { finalDispute = current; return; }
      if (current.status !== 'pending_execution') {
        throw new ApiError(409, `Dispute is ${current.status}; execution cannot finalize.`, 'DISPUTE_NOT_OPEN');
      }
      const audit = [...(current.audit || []), auditEntry(adminUid, 'decision_executed', outcome)];
      finalDispute = {
        ...current, status: finalStatus, execution, audit, executionError: null,
      };
      tx.update(ref, {
        status: finalStatus, execution, audit, executionError: null,
        resolvedAt: now(), updatedAt: now(),
      });
      const escrowStatus = outcome === 'release' ? 'RELEASED'
        : outcome === 'refund' ? 'REFUNDED' : 'SPLIT_SETTLED';
      if (outcome === 'refund') {
        GuaranteeService.applyLevyRefundInTx(
          tx, { reference: current.paymentReference, jobId: current.jobId },
          execution.guaranteeLevyRefundedKobo || 0,
        );
      }
      tx.update(payRef, {
        escrowStatus,
        ...(outcome === 'refund' ? { status: 'refunded', refundedAt: now(), refundReason: `dispute_${id}` } : {}),
        ...(outcome === 'release' ? { releasedAt: now(), artisanNetLabor: decision.artisanAmount } : {}),
        refundCashKobo: execution.clientCashRefundKobo || 0,
        refundWalletKobo: execution.clientWalletRefundKobo || 0,
        promoExtinguishedKobo: execution.promoExtinguishedKobo || 0,
        guaranteeLevyRefundedKobo: execution.guaranteeLevyRefundedKobo || 0,
        guaranteeLevyRetainedKobo: execution.guaranteeLevyRetainedKobo || 0,
        disputeSettlement: {
          disputeId: id, ...decision,
          clientCashRefundKobo: execution.clientCashRefundKobo || 0,
          clientWalletRefundKobo: execution.clientWalletRefundKobo || 0,
          promoExtinguishedKobo: execution.promoExtinguishedKobo || 0,
        },
        updatedAt: now(),
      });
      tx.update(jobRef, {
        status: outcome === 'refund' ? 'refunded' : 'completed',
        escrowStatus, escrow_status: escrowStatus,
        openDisputeId: fb.FieldValue.delete(), disputeStatus: finalStatus,
        noResponseDeadline: fb.FieldValue.delete(),
        ...(outcome !== 'refund' ? { completedAt: now() } : {}),
        updatedAt: now(),
      });
    });

    // Referral tracking: a release/split settlement can qualify the
    // client's referral (first completed paid job); refund never does.
    if (outcome !== 'refund') {
      await require('./referrals').maybeQualifyReferral(d.clientId, d.jobId).catch(() => {});
    }
    const outcomeLabel = outcome === 'release' ? 'released to the artisan'
      : outcome === 'refund' ? 'refunded to the client' : 'split between both parties';
    await Promise.all([
      NotificationService.notifyUser({
        uid: d.artisanId, event: 'dispute_resolved', jobId: d.jobId, entityId: id,
        amount: decision.artisanAmount, outcome: outcomeLabel, dedupeState: finalStatus,
        message: `The dispute on your job was resolved (${outcomeLabel}). Your amount: ₦${decision.artisanAmount}. Reason: ${decision.reason}`,
        extra: { disputeId: id },
      }),
      NotificationService.notifyUser({
        uid: d.clientId, event: 'dispute_resolved', jobId: d.jobId, entityId: id,
        amount: decision.clientAmount, outcome: outcomeLabel, dedupeState: finalStatus,
        message: `The dispute on your job was resolved (${outcomeLabel}). Your amount: ₦${decision.clientAmount}. Reason: ${decision.reason}`,
        extra: { disputeId: id },
      }),
    ]);
    // Dispute resolution (and possible completion) can move trust tiers.
    await require('./trust').recomputeQuietly(d.artisanId, 'dispute_resolved');
    Logger.info(`Dispute ${id} ${finalStatus}: artisan ₦${decision.artisanAmount}, client ₦${decision.clientAmount}`);
    return disputeView(id, finalDispute, await contextFor(finalDispute));
  },

  /** Evidence file path for an index, after participant/admin check (or signed link). */
  async evidencePath(id: any, index: any, user: any, isAdmin: any, signedLink: any) {
    const { dispute } = await loadDispute(id);
    if (!signedLink) assertParticipant(dispute, user, isAdmin);
    const items = flattenEvidence(dispute);
    const item = items[Number(index)];
    if (!item) throw new ApiError(404, 'Evidence file not found', 'FILE_NOT_FOUND');
    return item.path;
  },
};

export { DisputeService, OPEN_STATES, CATEGORIES };
