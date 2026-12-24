/** Guarantee fund ported from Artiva backend services/guarantee (docs/GUARANTEE.md). */
import * as crypto from 'crypto';
import { fb, DocData } from '../db';
import { ApiError } from '../errors';
import { Logger } from '../logger';
import { round2, toIso } from '../helpers';
import { signFilePath } from '../fileLinks';
import * as NotificationService from './notifications';
import { WalletService, withLock } from './wallet';

/**
 * Guarantee fund.
 *
 * Funding decision: when the owner enables it, the levy is an explicit
 * CLIENT line item at checkout (job value + ₦500 fee + guarantee levy),
 * shown in the breakdown and on the receipt — it is NOT deducted from the
 * platform fee/commission and never reduces the artisan payout. It only
 * exists when GUARANTEE_LEVY_PERCENT > 0 (default 0 = OFF: no levy line,
 * no coverage promised, no claim eligibility). The percent/cap/window are
 * SNAPSHOTTED onto each payment at checkout initialization (the amount
 * actually charged), so later env changes never alter a paid job's terms.
 *
 * Money: integer kobo everywhere. The levy is credited to the fund ledger
 * when escrow funding confirms (HELD), in full regardless of funding mix
 * (cash/wallet/promo — a promo discount is platform-funded as before).
 * A full job refund returns the levy to the client (ledger reversal) when
 * no guarantee claim has been made on the job; if a claim exists the levy
 * stays in the fund. Release/split settlement keeps the levy in the fund
 * and the claim window runs from job completion.
 *
 * Fund ledger (`guaranteeFundLedger`) is append-only: levy_in (+),
 * levy_refund (−), claim_payout (−), admin_adjustment (±, reason required).
 * Balance is always derived by summing signedKobo — never stored. A claim
 * payout may not exceed the derived balance unless the admin passes an
 * explicit override flag + reason (recorded on the claim and the ledger
 * entry; the balance may then go negative and the dashboard shows it).
 *
 * Claims (`guaranteeClaims`): client-only, only for jobs whose payment
 * snapshot carries a paid levy > 0, after completion + escrow settlement
 * (RELEASED/SPLIT_SETTLED), within the snapshotted window. Claimed amount
 * must be <= the snapshotted cap and <= job value; cumulative approved/paid
 * amounts across claims on a job may not exceed the cap. One open claim
 * per job (job.openGuaranteeClaimId lock). Payout is recorded honestly:
 * a manual transfer the admin actually made (reference + date) or a wallet
 * credit granted in-app. There is no automatic bank payment.
 * (Via the db adapter, `payments` is the legacy `transactions` collection.)
 */

export const CATEGORIES = ['damage', 'incomplete', 'theft', 'other'];
export const OPEN_STATES = ['open', 'under_review', 'approved', 'partially_approved'];
export const TERMINAL_STATES = ['rejected', 'paid', 'withdrawn'];
const SETTLED_ESCROW = ['RELEASED', 'SPLIT_SETTLED'];
const QUERY_LIMIT = 5000;
const DAY_MS = 24 * 60 * 60 * 1000;

// Defaults that apply ONLY once the owner sets a positive levy percent.
// Review them before enabling (docs/GUARANTEE.md). A set-but-invalid value
// fails closed: the guarantee is inactive rather than silently defaulting.
const DEFAULT_CAP_KOBO = 5_000_000; // ₦50,000 per job
const DEFAULT_WINDOW_DAYS = 30;

const now = (): any => fb.FieldValue.serverTimestamp();
const nairaOf = (kobo: number): number => round2(kobo / 100);
const auditEntry = (actorUid: string, action: string, reason: string | null = null): DocData => ({
  actorUid, action, reason: reason || null, at: new Date().toISOString(),
});

function dateOf(value: any): Date | null {
  const iso = toIso(value);
  if (!iso || typeof iso !== 'string') return null;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d;
}

export interface GuaranteeConfig {
  active: boolean;
  levyPercent: number;
  capKobo: number;
  windowDays: number;
  configValid: boolean;
}

/**
 * Live configuration from env. Active only when percent > 0 and cap/window
 * are valid. Invalid env fails closed (inactive, no levy, no coverage).
 */
function config(): GuaranteeConfig {
  const rawPercent = process.env.GUARANTEE_LEVY_PERCENT;
  const percent = rawPercent === undefined || rawPercent === '' ? 0 : Number(rawPercent);
  const rawCap = process.env.GUARANTEE_CAP_KOBO;
  const capKobo = rawCap === undefined || rawCap === '' ? DEFAULT_CAP_KOBO : Number(rawCap);
  const rawWindow = process.env.GUARANTEE_CLAIM_WINDOW_DAYS;
  const windowDays = rawWindow === undefined || rawWindow === '' ? DEFAULT_WINDOW_DAYS : Number(rawWindow);
  const percentValid = Number.isFinite(percent) && percent >= 0 && percent <= 100;
  const capValid = Number.isInteger(capKobo) && capKobo > 0;
  const windowValid = Number.isInteger(windowDays) && windowDays > 0 && windowDays <= 3650;
  const active = percentValid && percent > 0 && capValid && windowValid;
  return {
    active,
    levyPercent: percentValid ? percent : 0,
    capKobo: capValid ? capKobo : 0,
    windowDays: windowValid ? windowDays : 0,
    configValid: percentValid && capValid && windowValid,
  };
}

/** Levy kobo for a job value under a config (0 when inactive). */
function levyKoboFor(jobValueKobo: number, cfg: GuaranteeConfig = config()): number {
  if (!cfg.active) return 0;
  return Math.round((Math.max(Number(jobValueKobo) || 0, 0) * cfg.levyPercent) / 100);
}

/**
 * Snapshot frozen onto a payment at checkout initialization. When the
 * guarantee is off every field is zero/false so no line is ever shown.
 * A levy that rounds to 0 kobo (tiny job / tiny percent) buys no coverage:
 * eligibility requires guaranteeLevyKobo > 0 actually paid.
 */
function snapshotFor(jobValueKobo: number, cfg: GuaranteeConfig = config()): DocData {
  const levyKobo = levyKoboFor(jobValueKobo, cfg);
  if (!cfg.active || levyKobo <= 0) {
    return {
      guaranteeActive: false,
      guaranteeLevyPercent: 0,
      guaranteeLevyKobo: 0,
      guaranteeCapKobo: 0,
      guaranteeWindowDays: 0,
    };
  }
  return {
    guaranteeActive: true,
    guaranteeLevyPercent: cfg.levyPercent,
    guaranteeLevyKobo: levyKobo,
    guaranteeCapKobo: cfg.capKobo,
    guaranteeWindowDays: cfg.windowDays,
  };
}

/** Snapshot stored on a payment doc (legacy payments: all zero). */
function snapshotOfPayment(payment: DocData = {}): DocData {
  const levyKobo = Math.max(Number(payment.guaranteeLevyKobo || 0), 0);
  return {
    guaranteeActive: levyKobo > 0,
    guaranteeLevyPercent: Number(payment.guaranteeLevyPercent || 0),
    guaranteeLevyKobo: levyKobo,
    guaranteeCapKobo: Math.max(Number(payment.guaranteeCapKobo || 0), 0),
    guaranteeWindowDays: Math.max(Number(payment.guaranteeWindowDays || 0), 0),
  };
}

/** Public guarantee state: coverage is claimed ONLY when the levy is active. */
function publicState(cfg: GuaranteeConfig = config()): DocData {
  if (!cfg.active) {
    return {
      active: false,
      levy_percent: 0,
      cap_kobo: null,
      cap_naira: null,
      claim_window_days: null,
      headline: 'The Artiva guarantee is not currently active.',
      summary: 'No guarantee levy is charged at checkout and no guarantee coverage is promised for jobs booked now. Escrow protection still applies as described in the help centre: payment is held until completion is confirmed or a dispute is decided.',
      exclusions: [],
    };
  }
  return {
    active: true,
    levy_percent: cfg.levyPercent,
    cap_kobo: cfg.capKobo,
    cap_naira: nairaOf(cfg.capKobo),
    claim_window_days: cfg.windowDays,
    headline: 'Artiva guarantee fund',
    summary: `Jobs whose checkout shows a guarantee levy line (${cfg.levyPercent}% of the job value, paid by the client) are covered by the guarantee fund for eligible damage, incomplete work or theft connected to that job, up to ₦${nairaOf(cfg.capKobo).toLocaleString('en-NG')} per job and no more than the job value. Claims must be made within ${cfg.windowDays} days after the job is completed, with photo evidence. Each claim is reviewed by Artiva; approval is not automatic. Jobs without a levy line on their receipt have no guarantee coverage.`,
    exclusions: [
      'Jobs where no guarantee levy was paid (no levy line on the receipt).',
      'Claims made after the claim window shown on the job receipt.',
      'Losses above the per-job cap or above the job value.',
      'Pre-existing damage, normal wear, and work outside the agreed job scope.',
      'Cash or valuables not connected to the job, and losses already refunded through a dispute or another claim.',
      'Claims without evidence, or where the evidence does not show the loss was caused by the job.',
    ],
  };
}

/* ---------------- fund ledger ---------------- */

function ledgerEntryView(id: string, e: DocData): DocData {
  return {
    id,
    type: e.type,
    signed_kobo: Number(e.signedKobo || 0),
    signed_naira: nairaOf(Number(e.signedKobo || 0)),
    amount_kobo: Math.abs(Number(e.signedKobo || 0)),
    job_id: e.jobId || null,
    payment_reference: e.paymentReference || null,
    claim_id: e.claimId || null,
    reason: e.reason || null,
    actor_uid: e.actorUid || null,
    override: e.override === true,
    override_reason: e.overrideReason || null,
    created_at: toIso(e.createdAt),
  };
}

async function loadLedger(): Promise<{ entries: DocData[]; truncated: boolean }> {
  const snap = await fb.db.collection('guaranteeFundLedger').limit(QUERY_LIMIT).get();
  const entries = snap.docs.map((d: any) => ({ id: d.id, ...d.data() }));
  entries.sort((a: DocData, b: DocData) => String(toIso(a.createdAt)).localeCompare(String(toIso(b.createdAt))));
  return { entries, truncated: snap.size >= QUERY_LIMIT };
}

function balanceOf(entries: DocData[]): number {
  return entries.reduce((sum, e) => sum + Number(e.signedKobo || 0), 0);
}

async function fundBalanceKobo(): Promise<number> {
  const { entries } = await loadLedger();
  return balanceOf(entries);
}

/**
 * Append the levy credit inside the escrow-funding transaction.
 * Deterministic id: a replayed confirmation can never double-credit.
 */
function applyLevyInTx(tx: any, payment: DocData): boolean {
  const snap = snapshotOfPayment(payment);
  if (snap.guaranteeLevyKobo <= 0) return false;
  const ref = fb.db.collection('guaranteeFundLedger').doc(`levy_${payment.reference}`);
  tx.set(ref, {
    type: 'levy_in',
    signedKobo: snap.guaranteeLevyKobo,
    jobId: payment.jobId || null,
    paymentReference: payment.reference,
    claimId: null,
    reason: `Guarantee levy ${snap.guaranteeLevyPercent}% of job value`,
    actorUid: null,
    createdAt: now(),
  });
  return true;
}

/**
 * Append the levy reversal inside a refund-finalize transaction.
 * Deterministic id: a retried refund can never double-reverse.
 */
function applyLevyRefundInTx(tx: any, payment: DocData, levyRefundedKobo: number): boolean {
  const amount = Math.max(Number(levyRefundedKobo) || 0, 0);
  if (amount <= 0) return false;
  const ref = fb.db.collection('guaranteeFundLedger').doc(`levy_refund_${payment.reference}`);
  tx.set(ref, {
    type: 'levy_refund',
    signedKobo: -amount,
    jobId: payment.jobId || null,
    paymentReference: payment.reference,
    claimId: null,
    reason: 'Job refunded and no guarantee claim was made; levy returned to client',
    actorUid: null,
    createdAt: now(),
  });
  return true;
}

/** Any guarantee claim ever made on this job (levy then stays in the fund). */
async function hasClaimForJob(jobId: string): Promise<boolean> {
  const snap = await fb.db.collection('guaranteeClaims').where('jobId', '==', jobId).limit(1).get();
  return !snap.empty;
}

/* ---------------- claims ---------------- */

function flattenEvidence(c: DocData): DocData[] {
  const items = [...(c.evidence || [])];
  for (const r of c.responses || []) items.push(...(r.evidence || []));
  return items;
}

function claimView(id: string, c: DocData): DocData {
  return {
    id,
    job_id: c.jobId, jobId: c.jobId,
    payment_reference: c.paymentReference || null,
    client_id: c.clientId, artisan_id: c.artisanId,
    category: c.category,
    description: c.description,
    status: c.status,
    claimed_amount_kobo: c.claimedAmountKobo,
    claimed_amount_naira: nairaOf(c.claimedAmountKobo),
    job_value_kobo: c.jobValueKobo,
    cap_kobo: c.capKobo,
    levy_kobo: c.levyKobo,
    levy_percent: c.levyPercent,
    window_days: c.windowDays,
    completed_at: c.completedAt || null,
    claim_deadline: c.claimDeadline || null,
    evidence: flattenEvidence(c).map((e, index) => ({
      index,
      uploaded_by: e.uploadedBy,
      at: e.at || null,
      url: signFilePath(`/api/guarantee/claims/${id}/evidence/${index}`),
    })),
    responses: (c.responses || []).map((r: DocData) => ({
      uid: r.uid, role: r.role, message: r.message, at: r.at,
      evidence_count: (r.evidence || []).length,
    })),
    decision: c.decision || null,
    payout: c.payout || null,
    audit: c.audit || [],
    timeline: c.audit || [],
    created_at: toIso(c.createdAt),
    updated_at: toIso(c.updatedAt),
    resolved_at: toIso(c.resolvedAt),
  };
}

async function loadClaim(id: string): Promise<{ ref: any; claim: DocData }> {
  const ref = fb.db.collection('guaranteeClaims').doc(id);
  const snap = await ref.get();
  if (!snap.exists) throw new ApiError(404, 'Guarantee claim not found', 'CLAIM_NOT_FOUND');
  return { ref, claim: snap.data() };
}

function assertParticipant(c: DocData, user: DocData, isAdmin: boolean): void {
  if (c.clientId !== user.uid && c.artisanId !== user.uid && !isAdmin) {
    throw new ApiError(403, 'You are not a participant in this claim.', 'PERMISSION_DENIED');
  }
}

async function validateEvidencePaths(
  paths: any, { jobId, uid, isAdmin, required }: DocData,
): Promise<DocData[]> {
  if (paths === undefined || paths === null) paths = [];
  if (!Array.isArray(paths) || paths.length > 5) {
    throw new ApiError(400, 'evidence_paths must be an array of at most 5 uploaded files.', 'INVALID_EVIDENCE');
  }
  if (required && paths.length === 0) {
    throw new ApiError(400, 'At least one evidence photo is required for a guarantee claim. Upload it first (POST /api/guarantee/evidence/:jobId).', 'EVIDENCE_REQUIRED');
  }
  const validated: DocData[] = [];
  for (const path of paths) {
    if (typeof path !== 'string' || !/^uploads\/guarantee-evidence\/[a-f0-9]+\.(jpg|png|webp)$/.test(path)) {
      throw new ApiError(400, 'Upload evidence first (POST /api/guarantee/evidence/:jobId).', 'INVALID_EVIDENCE');
    }
    const snap = await fb.db.collection('uploads').where('path', '==', path).limit(1).get();
    if (snap.empty) throw new ApiError(400, 'Evidence file not found. Upload it first.', 'EVIDENCE_NOT_FOUND');
    const upload = snap.docs[0].data();
    if (upload.jobId !== jobId || upload.kind !== 'guarantee-evidence' || (upload.uid !== uid && !isAdmin)) {
      throw new ApiError(403, 'This evidence file does not belong to this job.', 'PERMISSION_DENIED');
    }
    validated.push({ path, uploadedBy: uid, at: new Date().toISOString() });
  }
  return validated;
}

/**
 * Eligibility of a job for a new claim by its client, with honest reasons.
 * Returns the money/window context the claim form needs. `at` is injectable
 * for tests.
 */
async function eligibility(
  jobId: string, uid: string, { at = new Date() }: { at?: Date } = {},
): Promise<DocData> {
  const jobSnap = await fb.db.collection('jobs').doc(jobId).get();
  if (!jobSnap.exists) throw new ApiError(404, 'Job not found', 'JOB_NOT_FOUND');
  const job = jobSnap.data();
  if (job.clientId !== uid) {
    throw new ApiError(403, 'Only the client who booked this job can claim on it.', 'PERMISSION_DENIED');
  }
  const reasons: string[] = [];
  let payment: DocData | null = null;
  if (job.paymentReference) {
    const paySnap = await fb.db.collection('payments').doc(job.paymentReference).get();
    if (paySnap.exists) payment = { reference: job.paymentReference, ...paySnap.data() };
  }
  const snap = snapshotOfPayment(payment || {});
  const jobValueKobo = payment ? Math.round(Number(payment.jobValue || 0) * 100) : 0;
  const completedAt = dateOf(job.completedAt);
  const windowDays = snap.guaranteeWindowDays;
  const deadline = completedAt && windowDays > 0
    ? new Date(completedAt.getTime() + windowDays * DAY_MS) : null;

  const claimsSnap = await fb.db.collection('guaranteeClaims').where('jobId', '==', jobId).get();
  let approvedOrPaidKobo = 0;
  let openClaimId = job.openGuaranteeClaimId || null;
  claimsSnap.forEach((doc: any) => {
    const c = doc.data();
    if (['approved', 'partially_approved', 'paid'].includes(c.status)) {
      approvedOrPaidKobo += Number(c.decision?.approvedAmountKobo || 0);
    }
    if (OPEN_STATES.includes(c.status)) openClaimId = doc.id;
  });

  if (!payment || snap.guaranteeLevyKobo <= 0) {
    reasons.push('No guarantee levy was paid for this job, so it has no guarantee coverage.');
  }
  if (job.status !== 'completed' || !completedAt) {
    reasons.push('The job is not completed yet. Guarantee claims open after completion.');
  }
  if (payment && !SETTLED_ESCROW.includes(payment.escrowStatus)) {
    reasons.push('Escrow for this job has not settled yet. Use a dispute while funds are held; guarantee claims open after settlement.');
  }
  if (deadline && at > deadline) {
    reasons.push(`The ${windowDays}-day claim window for this job ended on ${deadline.toISOString().slice(0, 10)}.`);
  }
  if (openClaimId) reasons.push('A guarantee claim is already open on this job.');
  const capKobo = snap.guaranteeCapKobo;
  const maxClaimKobo = Math.max(Math.min(capKobo, jobValueKobo) - approvedOrPaidKobo, 0);
  if (snap.guaranteeLevyKobo > 0 && maxClaimKobo <= 0 && !openClaimId) {
    reasons.push('The guarantee cap for this job has already been used by an earlier claim.');
  }
  return {
    eligible: reasons.length === 0,
    reasons,
    job_id: jobId,
    levy_kobo: snap.guaranteeLevyKobo,
    levy_percent: snap.guaranteeLevyPercent,
    cap_kobo: capKobo,
    window_days: windowDays,
    job_value_kobo: jobValueKobo,
    max_claim_kobo: maxClaimKobo,
    already_approved_or_paid_kobo: approvedOrPaidKobo,
    completed_at: completedAt ? completedAt.toISOString() : null,
    claim_deadline: deadline ? deadline.toISOString() : null,
    open_claim_id: openClaimId,
    categories: CATEGORIES,
  };
}

async function notifyClaim(
  c: DocData, claimId: string,
  { statusLabel, message, amountKobo = null, dedupeState }: DocData,
): Promise<void> {
  const amount = amountKobo === null ? null : nairaOf(amountKobo);
  for (const uid of [c.clientId, c.artisanId]) {
    if (!uid) continue;
    await NotificationService.notifyUser({
      uid, event: 'guarantee_claim_update', jobId: c.jobId, entityId: claimId,
      amount, outcome: statusLabel, reference: claimId, dedupeState,
      message, extra: { guaranteeClaimId: claimId },
    });
  }
}

export const GuaranteeService: Record<string, any> = {
  CATEGORIES,
  OPEN_STATES,
  TERMINAL_STATES,
  config,
  levyKoboFor,
  snapshotFor,
  snapshotOfPayment,
  publicState,
  applyLevyInTx,
  applyLevyRefundInTx,
  hasClaimForJob,
  eligibility,
  claimView,
  fundBalanceKobo,

  async createClaim({ jobId, uid, isAdmin, body, at = new Date() }: DocData): Promise<DocData> {
    const category = String(body.category || '').trim();
    const description = String(body.description || '').trim();
    if (!CATEGORIES.includes(category)) {
      throw new ApiError(400, `category must be one of: ${CATEGORIES.join(', ')}`, 'INVALID_CATEGORY');
    }
    if (description.length < 10) {
      throw new ApiError(400, 'Please describe the loss (at least 10 characters).', 'DESCRIPTION_REQUIRED');
    }
    const claimedAmountKobo = Number(body.claimed_amount_kobo ?? body.claimedAmountKobo);
    if (!Number.isInteger(claimedAmountKobo) || claimedAmountKobo <= 0) {
      throw new ApiError(400, 'claimed_amount_kobo must be a positive integer number of kobo.', 'INVALID_AMOUNT');
    }
    const evidence = await validateEvidencePaths(body.evidence_paths || body.evidencePaths, {
      jobId, uid, isAdmin, required: true,
    });
    const elig = await eligibility(jobId, uid, { at });
    if (!elig.eligible) {
      throw new ApiError(409, elig.reasons[0], 'GUARANTEE_NOT_ELIGIBLE', { reasons: elig.reasons });
    }
    if (claimedAmountKobo > elig.cap_kobo) {
      throw new ApiError(400, `Claimed amount exceeds the guarantee cap for this job (₦${nairaOf(elig.cap_kobo).toLocaleString('en-NG')}).`, 'CLAIM_EXCEEDS_CAP', { cap_kobo: elig.cap_kobo });
    }
    if (claimedAmountKobo > elig.job_value_kobo) {
      throw new ApiError(400, 'Claimed amount cannot exceed the job value.', 'CLAIM_EXCEEDS_JOB_VALUE', { job_value_kobo: elig.job_value_kobo });
    }
    if (claimedAmountKobo > elig.max_claim_kobo) {
      throw new ApiError(400, 'Claimed amount exceeds the remaining guarantee cap for this job after earlier claims.', 'CLAIM_EXCEEDS_CAP', { max_claim_kobo: elig.max_claim_kobo });
    }

    const jobRef = fb.db.collection('jobs').doc(jobId);
    const claimId = `gcl_${crypto.randomBytes(12).toString('hex')}`;
    const claimRef = fb.db.collection('guaranteeClaims').doc(claimId);
    let created: any = null;
    await fb.db.runTransaction(async (tx: any) => {
      const jobSnap = await tx.get(jobRef);
      const job = jobSnap.data();
      if (!job || job.clientId !== uid) throw new ApiError(403, 'Only the client who booked this job can claim on it.', 'PERMISSION_DENIED');
      if (job.openGuaranteeClaimId) throw new ApiError(409, 'A guarantee claim is already open on this job.', 'CLAIM_ALREADY_OPEN');
      created = {
        jobId,
        paymentReference: job.paymentReference || null,
        clientId: job.clientId,
        artisanId: job.artisanId,
        category,
        description: description.slice(0, 5000),
        claimedAmountKobo,
        jobValueKobo: elig.job_value_kobo,
        capKobo: elig.cap_kobo,
        levyKobo: elig.levy_kobo,
        levyPercent: elig.levy_percent,
        windowDays: elig.window_days,
        completedAt: elig.completed_at,
        claimDeadline: elig.claim_deadline,
        evidence,
        responses: [],
        status: 'open',
        decision: null,
        payout: null,
        audit: [auditEntry(uid, 'opened', category)],
        createdAt: now(), updatedAt: now(),
      };
      tx.set(claimRef, created);
      tx.update(jobRef, { openGuaranteeClaimId: claimId, guaranteeClaimStatus: 'open', updatedAt: now() });
    });
    const claim: DocData = created;
    await NotificationService.notifyUser({
      uid: claim.artisanId, event: 'guarantee_claim_update', jobId, entityId: claimId,
      amount: nairaOf(claimedAmountKobo), outcome: 'opened', reference: claimId,
      dedupeState: 'opened',
      message: `A guarantee claim (${category}, ₦${nairaOf(claimedAmountKobo).toLocaleString('en-NG')}) was opened on your completed job. Please respond with your side and any evidence.`,
      extra: { guaranteeClaimId: claimId },
    });
    if (process.env.ADMIN_UID && process.env.ADMIN_UID !== uid) {
      await NotificationService.notifyUser({
        uid: process.env.ADMIN_UID, event: 'guarantee_claim_admin', jobId, entityId: claimId,
        dedupeState: 'opened',
        message: `New guarantee claim ${claimId} on job ${jobId} (${category}, ₦${nairaOf(claimedAmountKobo).toLocaleString('en-NG')}).`,
        extra: { guaranteeClaimId: claimId },
      });
    }
    Logger.info(`Guarantee claim ${claimId} opened on job ${jobId} (${category}, ${claimedAmountKobo}k)`);
    return claimView(claimId, claim);
  },

  async getClaim(id: string, user: DocData, isAdmin: boolean): Promise<DocData> {
    const { claim } = await loadClaim(id);
    assertParticipant(claim, user, isAdmin);
    return claimView(id, claim);
  },

  async listMine(user: DocData): Promise<DocData[]> {
    const [asClient, asArtisan] = await Promise.all([
      fb.db.collection('guaranteeClaims').where('clientId', '==', user.uid).get(),
      fb.db.collection('guaranteeClaims').where('artisanId', '==', user.uid).get(),
    ]);
    const byId = new Map<string, any>();
    [...asClient.docs, ...asArtisan.docs].forEach((d: any) => byId.set(d.id, d));
    const claims = [...byId.values()].map((d: any) => claimView(d.id, d.data()));
    claims.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
    return claims;
  },

  async forJob(jobId: string, user: DocData, isAdmin: boolean): Promise<DocData[]> {
    const jobSnap = await fb.db.collection('jobs').doc(jobId).get();
    if (!jobSnap.exists) throw new ApiError(404, 'Job not found', 'JOB_NOT_FOUND');
    const job = jobSnap.data();
    if (job.clientId !== user.uid && job.artisanId !== user.uid && !isAdmin) {
      throw new ApiError(403, 'You are not a participant in this job.', 'PERMISSION_DENIED');
    }
    const snap = await fb.db.collection('guaranteeClaims').where('jobId', '==', jobId).get();
    const claims = snap.docs.map((d: any) => claimView(d.id, d.data()));
    claims.sort((a: DocData, b: DocData) => String(b.created_at).localeCompare(String(a.created_at)));
    return claims;
  },

  async respond(id: string, user: DocData, isAdmin: boolean, body: DocData): Promise<DocData> {
    const message = String(body.message || '').trim();
    if (message.length < 2) throw new ApiError(400, 'A response message is required.', 'MESSAGE_REQUIRED');
    const { ref, claim } = await loadClaim(id);
    assertParticipant(claim, user, isAdmin);
    const evidence = await validateEvidencePaths(body.evidence_paths || body.evidencePaths, {
      jobId: claim.jobId, uid: user.uid, isAdmin, required: false,
    });
    let updated: any = null;
    await fb.db.runTransaction(async (tx: any) => {
      const snap = await tx.get(ref);
      const c = snap.data();
      if (!['open', 'under_review'].includes(c.status)) {
        throw new ApiError(409, `Claim is ${c.status}; responses are closed.`, 'CLAIM_CLOSED');
      }
      const role = c.clientId === user.uid ? 'client' : (c.artisanId === user.uid ? 'artisan' : 'admin');
      updated = {
        ...c,
        responses: [...(c.responses || []), {
          uid: user.uid, role, message: message.slice(0, 5000), evidence,
          at: new Date().toISOString(),
        }],
        audit: [...(c.audit || []), auditEntry(user.uid, 'responded')],
      };
      tx.update(ref, { responses: updated.responses, audit: updated.audit, updatedAt: now() });
    });
    const other = claim.clientId === user.uid ? claim.artisanId : claim.clientId;
    if (other && other !== user.uid) {
      await NotificationService.notifyUser({
        uid: other, event: 'guarantee_claim_update', jobId: claim.jobId, entityId: id,
        outcome: 'response received', reference: id,
        dedupeState: `response_${updated.responses.length}`,
        message: 'The other party responded to the guarantee claim on your job.',
        extra: { guaranteeClaimId: id },
      });
    }
    return claimView(id, updated);
  },

  async withdraw(id: string, user: DocData): Promise<DocData> {
    const { ref, claim } = await loadClaim(id);
    if (claim.clientId !== user.uid) {
      throw new ApiError(403, 'Only the client who opened the claim can withdraw it.', 'PERMISSION_DENIED');
    }
    let updated: any = null;
    await fb.db.runTransaction(async (tx: any) => {
      const snap = await tx.get(ref);
      const c = snap.data();
      if (!['open', 'under_review'].includes(c.status)) {
        throw new ApiError(409, `Claim is ${c.status}; it cannot be withdrawn.`, 'CLAIM_CLOSED');
      }
      updated = {
        ...c, status: 'withdrawn',
        audit: [...(c.audit || []), auditEntry(user.uid, 'withdrawn')],
      };
      tx.update(ref, {
        status: 'withdrawn', audit: updated.audit, resolvedAt: now(), updatedAt: now(),
      });
      tx.update(fb.db.collection('jobs').doc(c.jobId), {
        openGuaranteeClaimId: fb.FieldValue.delete(),
        guaranteeClaimStatus: 'withdrawn', updatedAt: now(),
      });
    });
    await notifyClaim(updated, id, {
      statusLabel: 'withdrawn', dedupeState: 'withdrawn',
      message: 'The guarantee claim on your job was withdrawn by the client.',
    });
    return claimView(id, updated);
  },

  async review(id: string, adminUid: string): Promise<DocData> {
    const { ref, claim } = await loadClaim(id);
    if (claim.clientId === adminUid || claim.artisanId === adminUid) {
      throw new ApiError(403, 'You cannot review a claim on a job you are party to.', 'PERMISSION_DENIED');
    }
    let updated: any = null;
    await fb.db.runTransaction(async (tx: any) => {
      const snap = await tx.get(ref);
      const c = snap.data();
      if (c.status === 'under_review') { updated = c; return; }
      if (c.status !== 'open') throw new ApiError(409, `Claim is ${c.status}; it cannot move to review.`, 'CLAIM_NOT_OPEN');
      updated = { ...c, status: 'under_review', audit: [...(c.audit || []), auditEntry(adminUid, 'under_review')] };
      tx.update(ref, { status: 'under_review', audit: updated.audit, updatedAt: now() });
      tx.update(fb.db.collection('jobs').doc(c.jobId), { guaranteeClaimStatus: 'under_review', updatedAt: now() });
    });
    return claimView(id, updated);
  },

  /**
   * Admin decision: approve_full | approve_partial | reject. Reason and
   * audit are mandatory; approval only records the approved amount — money
   * moves (and is recorded) in recordPayout, never automatically here.
   */
  async decide(id: string, adminUid: string, body: DocData): Promise<DocData> {
    const outcome = String(body.outcome || '').trim();
    const reason = String(body.reason || '').trim();
    if (!['approve_full', 'approve_partial', 'reject'].includes(outcome)) {
      throw new ApiError(400, 'outcome must be one of: approve_full, approve_partial, reject', 'INVALID_OUTCOME');
    }
    if (!reason) throw new ApiError(400, 'A decision reason is required.', 'REASON_REQUIRED');
    const { ref, claim } = await loadClaim(id);
    if (claim.clientId === adminUid || claim.artisanId === adminUid) {
      throw new ApiError(403, 'You cannot decide a claim on a job you are party to.', 'PERMISSION_DENIED');
    }
    let approvedAmountKobo = 0;
    if (outcome === 'approve_full') approvedAmountKobo = claim.claimedAmountKobo;
    if (outcome === 'approve_partial') {
      approvedAmountKobo = Number(body.approved_amount_kobo ?? body.approvedAmountKobo);
      if (!Number.isInteger(approvedAmountKobo) || approvedAmountKobo <= 0) {
        throw new ApiError(400, 'approved_amount_kobo must be a positive integer number of kobo.', 'INVALID_AMOUNT');
      }
      if (approvedAmountKobo >= claim.claimedAmountKobo) {
        throw new ApiError(400, 'A partial approval must be less than the claimed amount; use approve_full for the full amount.', 'INVALID_AMOUNT');
      }
    }
    let updated: any = null;
    await fb.db.runTransaction(async (tx: any) => {
      const snap = await tx.get(ref);
      const c = snap.data();
      if (!['open', 'under_review'].includes(c.status)) {
        throw new ApiError(409, `Claim is ${c.status}; it cannot be decided.`, 'CLAIM_NOT_OPEN');
      }
      const status = outcome === 'reject' ? 'rejected'
        : outcome === 'approve_full' ? 'approved' : 'partially_approved';
      const decision = {
        outcome, approvedAmountKobo, reason,
        decidedBy: adminUid, decidedAt: new Date().toISOString(),
      };
      updated = {
        ...c, status, decision,
        audit: [...(c.audit || []), auditEntry(adminUid, `decision_${outcome}`, reason)],
      };
      tx.update(ref, {
        status, decision, audit: updated.audit, updatedAt: now(),
        ...(status === 'rejected' ? { resolvedAt: now() } : {}),
      });
      const jobUpdate: DocData = { guaranteeClaimStatus: status, updatedAt: now() };
      if (status === 'rejected') jobUpdate.openGuaranteeClaimId = fb.FieldValue.delete();
      tx.update(fb.db.collection('jobs').doc(c.jobId), jobUpdate);
    });
    const label = outcome === 'reject' ? 'rejected'
      : outcome === 'approve_full' ? 'approved in full' : 'partially approved';
    await notifyClaim(updated, id, {
      statusLabel: label, dedupeState: `decision_${outcome}`,
      amountKobo: approvedAmountKobo || claim.claimedAmountKobo,
      message: outcome === 'reject'
        ? `Your guarantee claim was rejected: ${reason}`
        : `Your guarantee claim was ${label} for ₦${nairaOf(approvedAmountKobo).toLocaleString('en-NG')}. Payout is recorded by Artiva admin — you will be notified when it is paid. Reason: ${reason}`,
    });
    Logger.info(`Guarantee claim ${id} ${outcome} (${approvedAmountKobo}k)`);
    return claimView(id, updated);
  },

  /**
   * Record payout of an approved claim. Manual transfer: admin states the
   * reference/date of a transfer they actually made (nothing is sent by
   * the system). Wallet credit: granted in-app, idempotent per claim.
   * Balance guard: payout > derived fund balance needs override + reason.
   */
  async recordPayout(id: string, adminUid: string, body: DocData): Promise<DocData> {
    const method = String(body.method || '').trim();
    if (!['manual_transfer', 'wallet_credit'].includes(method)) {
      throw new ApiError(400, 'method must be one of: manual_transfer, wallet_credit', 'INVALID_METHOD');
    }
    const override = body.override === true;
    const overrideReason = String(body.override_reason || body.overrideReason || '').trim();
    let manualReference: string | null = null;
    let manualDate: string | null = null;
    if (method === 'manual_transfer') {
      manualReference = String(body.reference || '').trim();
      manualDate = String(body.date || body.paid_at || '').trim();
      if (!manualReference) {
        throw new ApiError(400, 'A transfer reference is required to record a manual payout.', 'REFERENCE_REQUIRED');
      }
      const parsed = new Date(manualDate);
      if (!manualDate || Number.isNaN(parsed.getTime())) {
        throw new ApiError(400, 'A valid payout date is required to record a manual payout.', 'DATE_REQUIRED');
      }
      if (parsed.getTime() > Date.now() + DAY_MS) {
        throw new ApiError(400, 'Payout date cannot be in the future.', 'INVALID_DATE');
      }
      manualDate = parsed.toISOString();
    }
    const { ref, claim } = await loadClaim(id);
    if (claim.clientId === adminUid || claim.artisanId === adminUid) {
      throw new ApiError(403, 'You cannot pay a claim on a job you are party to.', 'PERMISSION_DENIED');
    }
    if (!['approved', 'partially_approved'].includes(claim.status)) {
      throw new ApiError(409, `Claim is ${claim.status}; only an approved claim can be paid.`, 'CLAIM_NOT_APPROVED');
    }
    const amountKobo = Number(claim.decision?.approvedAmountKobo || 0);
    if (amountKobo <= 0) throw new ApiError(409, 'Approved amount is missing on this claim.', 'CLAIM_NOT_APPROVED');

    return withLock('guarantee-fund', async () => {
      const balanceKobo = await fundBalanceKobo();
      if (amountKobo > balanceKobo && !override) {
        throw new ApiError(
          409,
          `Guarantee fund balance (₦${nairaOf(balanceKobo).toLocaleString('en-NG')}) is below the approved payout (₦${nairaOf(amountKobo).toLocaleString('en-NG')}). Top up the fund with an admin adjustment, or record the payout with an explicit override and reason.`,
          'GUARANTEE_FUND_INSUFFICIENT',
          { balance_kobo: balanceKobo, payout_kobo: amountKobo },
        );
      }
      if (amountKobo > balanceKobo && override && !overrideReason) {
        throw new ApiError(400, 'An override reason is required to pay beyond the fund balance.', 'OVERRIDE_REASON_REQUIRED');
      }
      let walletLotId: string | null = null;
      if (method === 'wallet_credit') {
        const grant = await WalletService.grantCredit({
          uid: claim.clientId,
          amountKobo,
          reason: `Guarantee claim ${id} payout`,
          source: 'guarantee_claim',
          refType: 'guarantee_claim',
          refId: id,
          actorUid: adminUid,
          idempotencyKey: `guarantee_claim_${id}`,
        });
        walletLotId = grant.lot?.id || null;
      }
      const payout = {
        method,
        amountKobo,
        reference: method === 'manual_transfer' ? manualReference : walletLotId,
        date: method === 'manual_transfer' ? manualDate : new Date().toISOString(),
        recordedBy: adminUid,
        recordedAt: new Date().toISOString(),
        override: amountKobo > balanceKobo,
        overrideReason: amountKobo > balanceKobo ? overrideReason : null,
        fundBalanceBeforeKobo: balanceKobo,
      };
      let updated: any = null;
      await fb.db.runTransaction(async (tx: any) => {
        const snap = await tx.get(ref);
        const c = snap.data();
        if (c.status === 'paid') { updated = c; return; }
        if (!['approved', 'partially_approved'].includes(c.status)) {
          throw new ApiError(409, `Claim is ${c.status}; only an approved claim can be paid.`, 'CLAIM_NOT_APPROVED');
        }
        updated = {
          ...c, status: 'paid', payout,
          audit: [...(c.audit || []), auditEntry(adminUid, 'payout_recorded', `${method} ${payout.reference || ''}`.trim())],
        };
        tx.update(ref, {
          status: 'paid', payout, audit: updated.audit,
          resolvedAt: now(), updatedAt: now(),
        });
        tx.set(fb.db.collection('guaranteeFundLedger').doc(`claim_payout_${id}`), {
          type: 'claim_payout',
          signedKobo: -amountKobo,
          jobId: c.jobId,
          paymentReference: c.paymentReference || null,
          claimId: id,
          reason: `Guarantee claim payout (${method})`,
          actorUid: adminUid,
          override: payout.override,
          overrideReason: payout.overrideReason,
          createdAt: now(),
        });
        tx.update(fb.db.collection('jobs').doc(c.jobId), {
          openGuaranteeClaimId: fb.FieldValue.delete(),
          guaranteeClaimStatus: 'paid', updatedAt: now(),
        });
      });
      await notifyClaim(updated, id, {
        statusLabel: 'paid', dedupeState: 'paid', amountKobo,
        message: method === 'wallet_credit'
          ? `Your guarantee claim payout of ₦${nairaOf(amountKobo).toLocaleString('en-NG')} was credited to your Artiva wallet.`
          : `Your guarantee claim payout of ₦${nairaOf(amountKobo).toLocaleString('en-NG')} was sent by manual transfer (reference ${manualReference}).`,
      });
      Logger.info(`Guarantee claim ${id} paid ${amountKobo}k via ${method}${payout.override ? ' (balance override)' : ''}`);
      return claimView(id, updated);
    });
  },

  /** Admin fund adjustment (top-up or correction), append-only, reason required. */
  async adjustFund(adminUid: string, body: DocData): Promise<DocData> {
    const amountKobo = Number(body.amount_kobo ?? body.amountKobo);
    const reason = String(body.reason || '').trim();
    if (!Number.isInteger(amountKobo) || amountKobo === 0) {
      throw new ApiError(400, 'amount_kobo must be a non-zero integer (negative for a correction).', 'INVALID_AMOUNT');
    }
    if (!reason) throw new ApiError(400, 'A reason is required for a fund adjustment.', 'REASON_REQUIRED');
    return withLock('guarantee-fund', async () => {
      const entryId = `adjustment_${crypto.randomBytes(12).toString('hex')}`;
      await fb.db.collection('guaranteeFundLedger').doc(entryId).set({
        type: 'admin_adjustment',
        signedKobo: amountKobo,
        jobId: null, paymentReference: null, claimId: null,
        reason, actorUid: adminUid, createdAt: now(),
      });
      Logger.info(`Guarantee fund adjustment ${amountKobo}k by ${adminUid}: ${reason}`);
      return {
        entry: ledgerEntryView(entryId, {
          type: 'admin_adjustment', signedKobo: amountKobo, reason, actorUid: adminUid,
          createdAt: new Date(),
        }),
        balance_kobo: await fundBalanceKobo(),
      };
    });
  },

  /** Admin dashboard: balance, flows, liability, claim rate, queue, ledger. */
  async adminDashboard({ ledgerLimit = 100 }: { ledgerLimit?: number } = {}): Promise<DocData> {
    const [{ entries, truncated }, claimsSnap, paymentsSnap] = await Promise.all([
      loadLedger(),
      fb.db.collection('guaranteeClaims').limit(QUERY_LIMIT).get(),
      fb.db.collection('payments').limit(QUERY_LIMIT).get(),
    ]);
    const claims = claimsSnap.docs.map((d: any) => ({ id: d.id, ...d.data() }));
    const summary = summarize(entries, claims, paymentsSnap.docs.map((d: any) => d.data()));
    const queue = claims
      .filter((c: DocData) => OPEN_STATES.includes(c.status))
      .sort((a: DocData, b: DocData) => String(toIso(a.createdAt)).localeCompare(String(toIso(b.createdAt))))
      .map((c: DocData) => claimView(c.id, c));
    const ledger = [...entries].reverse().slice(0, Math.min(Math.max(ledgerLimit, 1), 500))
      .map((e) => ledgerEntryView(e.id, e));
    return {
      config: {
        active: config().active,
        levy_percent: config().levyPercent,
        cap_kobo: config().capKobo,
        claim_window_days: config().windowDays,
      },
      ...summary,
      queue,
      ledger,
      truncated,
    };
  },

  async evidencePath(
    id: string, index: string | number, user: DocData, isAdmin: boolean, signedLink: boolean,
  ): Promise<string> {
    const { claim } = await loadClaim(id);
    if (!signedLink) assertParticipant(claim, user, isAdmin);
    const item = flattenEvidence(claim)[Number(index)];
    if (!item) throw new ApiError(404, 'Evidence file not found', 'FILE_NOT_FOUND');
    return item.path;
  },
};

/**
 * Fund summary from raw ledger/claim/payment docs. `range` optionally
 * scopes flow KPIs (levies/claims in period); balance/liability/claim
 * rate denominators are always all-time/current. Used by admin analytics.
 */
export function summarize(
  ledgerEntries: DocData[], claims: DocData[], payments: DocData[] = [],
  range: { start: Date; end: Date } | null = null,
): DocData {
  const inRange = (value: any): boolean => {
    if (!range) return true;
    const d = dateOf(value);
    return Boolean(d) && (d as Date) >= range.start && (d as Date) < range.end;
  };
  let leviesInKobo = 0; let levyCount = 0;
  let levyRefundsKobo = 0; let levyRefundCount = 0;
  let claimsPaidKobo = 0; let claimsPaidCount = 0;
  let adjustmentsKobo = 0; let adjustmentCount = 0;
  for (const e of ledgerEntries) {
    const signed = Number(e.signedKobo || 0);
    if (!inRange(e.createdAt)) continue;
    if (e.type === 'levy_in') { leviesInKobo += signed; levyCount += 1; }
    else if (e.type === 'levy_refund') { levyRefundsKobo += -signed; levyRefundCount += 1; }
    else if (e.type === 'claim_payout') { claimsPaidKobo += -signed; claimsPaidCount += 1; }
    else if (e.type === 'admin_adjustment') { adjustmentsKobo += signed; adjustmentCount += 1; }
  }
  const balanceKobo = balanceOf(ledgerEntries);
  let liabilityKobo = 0; let openClaims = 0;
  let claimsCreated = 0; let claimsApproved = 0; let claimsRejected = 0;
  for (const c of claims) {
    if (OPEN_STATES.includes(c.status)) {
      openClaims += 1;
      // Exposure: approved-but-unpaid at approved amount, undecided at claimed.
      liabilityKobo += ['approved', 'partially_approved'].includes(c.status)
        ? Number(c.decision?.approvedAmountKobo || 0)
        : Number(c.claimedAmountKobo || 0);
    }
    if (inRange(c.createdAt)) {
      claimsCreated += 1;
      if (['approved', 'partially_approved', 'paid'].includes(c.status)) claimsApproved += 1;
      if (c.status === 'rejected') claimsRejected += 1;
    }
  }
  const levyPaidJobs = payments.filter((p) => Number(p.guaranteeLevyKobo || 0) > 0
    && p.status === 'paid').length;
  const totalClaims = claims.length;
  return {
    balance_kobo: balanceKobo,
    balance_naira: nairaOf(balanceKobo),
    levies_in_kobo: leviesInKobo,
    levies_in_naira: nairaOf(leviesInKobo),
    levy_count: levyCount,
    levy_refunds_kobo: levyRefundsKobo,
    levy_refund_count: levyRefundCount,
    claims_paid_kobo: claimsPaidKobo,
    claims_paid_naira: nairaOf(claimsPaidKobo),
    claims_paid_count: claimsPaidCount,
    adjustments_kobo: adjustmentsKobo,
    adjustment_count: adjustmentCount,
    liability_kobo: liabilityKobo,
    liability_naira: nairaOf(liabilityKobo),
    open_claims: openClaims,
    claims_created: claimsCreated,
    claims_approved: claimsApproved,
    claims_rejected: claimsRejected,
    total_claims: totalClaims,
    levy_paid_jobs: levyPaidJobs,
    // Claims per levy-paid job (all-time); 0 when no levy was ever paid.
    claim_rate: levyPaidJobs > 0 ? Math.round((totalClaims / levyPaidJobs) * 10000) / 10000 : 0,
  };
}

export default GuaranteeService;
