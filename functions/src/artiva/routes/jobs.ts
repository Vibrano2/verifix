/** Ported from Artiva backend routes/jobs.js (contract preserved). */
import express from 'express';
const router = express.Router();
import { fb } from '../db';
import { requireAuth } from '../auth';
import { MatchingService, normalizeTrade } from '../services/matching';
import { EscrowService } from '../services/escrow';
import { ApiError, asyncHandler } from '../errors';
import { Logger } from '../logger';
import { jobView, publicArtisan, isAdminUser, notify, analytics, requirePositiveAmount } from '../helpers';
import * as Scheduling from '../services/scheduling';
import * as Quotes from '../services/quotes';
import * as Catalogue from '../services/catalogue';
import * as Safety from '../services/safety';
import * as Organizations from '../services/organizations';

const now = () => fb.FieldValue.serverTimestamp();
const matchIdFor = (jobId: any, artisanId: any) => `${jobId}_${artisanId}`;

async function loadJob(id: any) {
  const ref = fb.db.collection('jobs').doc(id);
  const snap = await ref.get();
  if (!snap.exists) throw new ApiError(404, 'Job not found', 'JOB_NOT_FOUND');
  return { ref, job: snap.data() };
}

function assertParticipant(job: any, user: any) {
  if (job.clientId !== user.uid && job.artisanId !== user.uid && !isAdminUser(user)) {
    throw new ApiError(403, 'You are not a participant in this job.', 'PERMISSION_DENIED');
  }
}

/** Read access: participants, admin, or any active member of the job's org. */
async function assertCanViewJob(job: any, user: any) {
  if (job.clientId === user.uid || job.artisanId === user.uid || isAdminUser(user)) return;
  if (await Organizations.isOrgMemberOfJob(job, user.uid)) return;
  throw new ApiError(403, 'You are not a participant in this job.', 'PERMISSION_DENIED');
}

async function storeMatches(jobId: any, job: any, matches: any) {
  const stored = [];
  for (const match of matches) {
    const matchId = matchIdFor(jobId, match.artisan.uid);
    const ref = fb.db.collection('matches').doc(matchId);
    const existing = await ref.get();
    const status = existing.exists && existing.data().status === 'accepted' ? 'accepted' : 'proposed';
    await ref.set({
      matchId, jobId, clientId: job.clientId, artisanId: match.artisan.uid,
      status, score: match.score, updatedAt: now(),
      createdAt: existing.exists ? existing.data().createdAt : now(),
    }, { merge: true });
    stored.push({ match_id: matchId, status, score: match.score, distance_km: null, preferred: Boolean(match.preferred), artisan: match.artisan });
  }
  return stored;
}

router.post('/', requireAuth, asyncHandler(async (req, res) => {
  await Safety.assertNotSuspended(req.user.uid);
  const body = req.body || {};
  const trade = String(body.trade_needed || body.trade || '').trim();
  const description = String(body.description || '').trim();
  if (!trade) throw new ApiError(400, 'trade_needed is required');
  if (!description) throw new ApiError(400, 'description is required');
  const budget = requirePositiveAmount(body.budget ?? body.job_value, 'budget');
  if (budget > 100_000_000) throw new ApiError(400, 'budget exceeds the maximum supported job value');
  const location = body.location_details || body.location || null;
  const schedule = Scheduling.parseSchedule(body);
  const quoteReq = Quotes.parseQuoteRequest(body, schedule);
  const photos = (Array.isArray(body.photos) ? body.photos : [])
    .filter((p: any) => typeof p === 'string' && p.startsWith('https://')).slice(0, 10);
  // Org booking (optional): property address becomes the job location;
  // over-limit bookings create an approval request and NO job (202).
  const amountKobo = Math.round(budget * 100);
  const orgContext = await Organizations.resolveBookingContext(req.user.uid, body, {
    mode: quoteReq.mode, amountKobo,
  });
  if (orgContext?.approvalRequired) {
    return res.status(202).json({
      success: true,
      message: 'This booking is over your organisation spend limit, so it needs owner/admin approval first. No job has been created yet.',
      data: { approval_required: true, approval: orgContext.approval },
    });
  }
  const jobLocation = orgContext ? orgContext.location : location;

  const newJob = {
    clientId: req.user.uid, client_id: req.user.uid,
    artisanId: null, artisan_id: null,
    trade, trade_needed: trade,
    title: String(body.title || `${trade} service request`).trim().slice(0, 100),
    description: description.slice(0, 5000),
    location: jobLocation, location_details: jobLocation,
    ...Organizations.jobStamp(orgContext, amountKobo),
    urgency: schedule.scheduledFor ? 'Scheduled' : String(body.urgency || body.timing || 'Today'),
    scheduledFor: schedule.scheduledFor, scheduled_for: schedule.scheduledFor,
    scheduledLocal: schedule.scheduledLocal,
    durationMinutes: schedule.durationMinutes,
    budget, job_value: budget, locked_job_value: null,
    photos,
    status: 'open',
    // Multi-quote mode: budget is the client's target guidance; the agreed
    // price is locked only when a quote is accepted.
    mode: quoteReq.mode,
    quoteStatus: quoteReq.mode === 'quotes' ? 'open' : null,
    quoteDeadline: quoteReq.mode === 'quotes' ? quoteReq.quoteDeadline : null,
    quote_deadline: quoteReq.mode === 'quotes' ? quoteReq.quoteDeadline : null,
    quoteInviteLimit: quoteReq.mode === 'quotes' ? Quotes.quoteInviteLimit() : null,
    quoteExtended: false,
    acceptedQuoteId: null,
    escrowStatus: 'unfunded', escrow_status: 'unfunded',
    tracking_state: 'awaiting_departure',
    createdAt: now(), updatedAt: now(),
  };
  const docRef = await fb.db.collection('jobs').add(newJob);
  await Organizations.markApprovalConsumed(orgContext, docRef.id);
  await analytics('job_posted', req.user.uid, { jobId: docRef.id, trade, mode: quoteReq.mode });
  Logger.info(`Job created: ${docRef.id} by client ${req.user.uid} (${trade}, mode ${quoteReq.mode})`);
  const view = jobView(docRef.id, newJob);
  if (quoteReq.mode !== 'quotes') {
    return res.status(201).json({ success: true, data: { job: view, ...view } });
  }
  let invitedCount = 0;
  let inviteRejected: any[] = [];
  let inviteError = null;
  try {
    const result = await Quotes.inviteForNewJob(docRef.id, newJob, quoteReq.specificIds);
    invitedCount = result.invited.length;
    inviteRejected = result.rejected;
  } catch (err: any) {
    // The job/round exist; surface the invite failure honestly instead of
    // failing a creation that already happened. Client can invite favorites
    // via POST /:id/quotes/invite.
    Logger.error(`Quote invites failed for job ${docRef.id}: ${err.message}`);
    inviteError = 'Invitations could not be sent automatically; invite favorites from the job page.';
  }
  return res.status(201).json({
    success: true,
    data: {
      job: view, ...view,
      invited_count: invitedCount, invite_rejected: inviteRejected,
      ...(inviteError ? { invite_error: inviteError } : {}),
    },
  });
}));

/** Own jobs only (as client or assigned artisan); admin sees all. */
router.get('/', requireAuth, asyncHandler(async (req, res) => {
  const uid = req.user.uid;
  let docs;
  if (isAdminUser(req.user)) {
    docs = (await fb.db.collection('jobs').get()).docs;
  } else {
    const [asClient, asArtisan] = await Promise.all([
      fb.db.collection('jobs').where('clientId', '==', uid).get(),
      fb.db.collection('jobs').where('artisanId', '==', uid).get(),
    ]);
    const byId = new Map();
    [...asClient.docs, ...asArtisan.docs].forEach((d: any) => byId.set(d.id, d));
    docs = [...byId.values()];
  }
  let jobs = docs.map((d: any) => jobView(d.id, d.data()));
  const { trade, location, status, urgency } = req.query;
  if (status) jobs = jobs.filter((j: any) => j.status === status);
  if (trade) jobs = jobs.filter((j: any) => normalizeTrade(j.trade) === normalizeTrade(trade));
  if (urgency) jobs = jobs.filter((j: any) => j.urgency === urgency);
  if (location) jobs = jobs.filter((j: any) => JSON.stringify(j.location || '').toLowerCase().includes(String(location).toLowerCase().split('(')[0].trim()));
  const offset = Math.max(Number(req.query.offset) || 0, 0);
  const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 100);
  const page = jobs.slice(offset, offset + limit);
  return res.json({ success: true, count: jobs.length, data: { jobs: page } });
}));

router.get('/:id', requireAuth, asyncHandler(async (req, res) => {
  const { job } = await loadJob(req.params.id);
  await assertCanViewJob(job, req.user);
  const view = jobView(req.params.id, job);
  return res.json({ success: true, data: { job: view, ...view } });
}));

/** Run matching and store match records. Client owner or admin. */
router.post('/:id/match', requireAuth, asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { job } = await loadJob(id);
  if (job.clientId !== req.user.uid && !isAdminUser(req.user)) {
    throw new ApiError(403, 'Only the job owner can run matching.', 'PERMISSION_DENIED');
  }
  if (['completed', 'refunded', 'cancelled'].includes(job.status)) {
    throw new ApiError(409, `Job is ${job.status}; matching is closed.`, 'JOB_CLOSED');
  }
  if (job.quoteStatus === 'open') {
    throw new ApiError(409, 'This job has an open quote round. Accept a quote, or close/convert the round before matching.', 'QUOTE_ROUND_OPEN');
  }
  if (job.catalogueStatus === 'open') {
    throw new ApiError(409, 'This is a fixed-price catalogue booking awaiting an artisan accept. Wait for an accept, or cancel/convert it before matching.', 'CATALOGUE_OPEN');
  }
  const matches = await storeMatches(id, job, await MatchingService.getMatchingArtisans(id));
  await analytics('artisan_matched', req.user.uid, { jobId: id, matchCount: matches.length });
  return res.json({ success: true, count: matches.length, data: { matches } });
}));

router.get('/:id/matches', requireAuth, asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { job } = await loadJob(id);
  await assertCanViewJob(job, req.user);
  const snap = await fb.db.collection('matches').where('jobId', '==', id).get();
  const matches = [];
  for (const doc of snap.docs) {
    const m = doc.data();
    const profileSnap = await fb.db.collection('artisanProfiles').doc(m.artisanId).get();
    if (!profileSnap.exists) continue;
    matches.push({
      match_id: doc.id, status: m.status, score: m.score, distance_km: null,
      artisan: publicArtisan(m.artisanId, profileSnap.data()),
    });
  }
  matches.sort((a: any, b: any) => (b.score || 0) - (a.score || 0));
  return res.json({ success: true, count: matches.length, data: { matches } });
}));

/** Select artisan. Pre-payment only: no reassignment or price change after payment. */
router.post('/:id/select-artisan', requireAuth, asyncHandler(async (req, res) => {
  const { id } = req.params;
  const artisanId = req.body.artisan_id || req.body.artisanId;
  if (!artisanId) throw new ApiError(400, 'artisan_id is required');
  const { ref, job } = await loadJob(id);
  if (job.clientId !== req.user.uid) throw new ApiError(403, 'Only the client can select an artisan', 'PERMISSION_DENIED');
  if (job.quoteStatus === 'open') {
    throw new ApiError(409, 'This job has an open quote round. Accept a quote, or close/convert the round before selecting an artisan.', 'QUOTE_ROUND_OPEN');
  }
  if (job.catalogueStatus === 'open') {
    throw new ApiError(409, 'This is a fixed-price catalogue booking awaiting an artisan accept. Wait for an accept, or cancel/convert it before matching.', 'CATALOGUE_OPEN');
  }
  if (!['open', 'matched'].includes(job.status) || !['unfunded', 'pending'].includes(job.escrowStatus || 'unfunded')) {
    throw new ApiError(409, 'Artisan cannot be changed after payment or once work has started.', 'JOB_LOCKED');
  }
  let agreedPrice = null;
  const rawPrice = req.body.agreed_price ?? req.body.agreedPrice;
  if (rawPrice !== undefined && rawPrice !== null) agreedPrice = requirePositiveAmount(rawPrice, 'agreed_price');

  const profileSnap = await fb.db.collection('artisanProfiles').doc(artisanId).get();
  if (!profileSnap.exists) throw new ApiError(404, 'Artisan not found', 'ARTISAN_NOT_FOUND');
  const profile = profileSnap.data();
  if (await Safety.isBlockedPair(req.user.uid, artisanId)) {
    throw new ApiError(403, 'You cannot select this artisan because one of you has blocked the other. Unblock them in the Safety Centre first.', 'BLOCKED');
  }
  if (profile.suspended === true) throw new ApiError(409, 'This artisan is currently unavailable.', 'ARTISAN_UNAVAILABLE');
  if (!(profile.isVerified || profile.verified)) throw new ApiError(409, 'This artisan is not verified yet.', 'ARTISAN_NOT_VERIFIED');
  const scheduledFor = Scheduling.toDate(job.scheduledFor || job.scheduled_for);
  if (scheduledFor) {
    await Scheduling.assertArtisanSlot(artisanId, scheduledFor, Number(job.durationMinutes) || 120, { excludeJobId: id });
  }

  const price = agreedPrice ?? Number(job.locked_job_value ?? job.budget ?? job.job_value);
  if (!Number.isFinite(price) || price <= 0) throw new ApiError(400, 'A valid agreed price is required.', 'INVALID_AMOUNT');
  // Org jobs: an agreed price over the booker's limit needs approval first;
  // the artisan is not selected (and cannot be paid) until it is approved
  // and the selection is completed with the approval id.
  let orgContext: any = null;
  if (job.orgId) {
    orgContext = await Organizations.resolveBookingContext(req.user.uid, {
      org_id: job.orgId, property_id: job.propertyId,
      approval_request_id: req.body.approval_request_id ?? req.body.approvalRequestId,
      job_id: id, artisan_id: artisanId, agreed_price: price,
    }, {
      mode: 'select_artisan', amountKobo: Math.round(price * 100),
      committedAdjustmentKobo: Math.round(Number(job.budget ?? job.job_value ?? 0) * 100),
    });
    if (orgContext?.approvalRequired) {
      return res.status(202).json({
        success: true,
        message: 'This agreed price is over your organisation spend limit, so it needs owner/admin approval first. The artisan has not been selected yet.',
        data: { approval_required: true, approval: orgContext.approval },
      });
    }
  }

  const matchId = matchIdFor(id, artisanId);
  await Promise.all([
    ref.update({
      artisanId, artisan_id: artisanId, status: 'matched',
      budget: price, job_value: price, locked_job_value: price,
      ...(job.orgId ? { budgetKobo: Math.round(price * 100) } : {}),
      updatedAt: now(),
    }),
    fb.db.collection('matches').doc(matchId).set({
      matchId, jobId: id, clientId: req.user.uid, artisanId, status: 'accepted',
      score: null, createdAt: now(), updatedAt: now(),
    }, { merge: true }),
  ]);
  await Organizations.markApprovalConsumed(orgContext, id);
  await notify(artisanId, {
    type: 'job_assigned',
    message: `You have been selected for a ${job.trade} job.`,
    jobId: id, amount: price, trade: job.trade,
  }).catch(() => {});
  const data = { match_id: matchId, status: 'accepted', job_id: id, artisan_id: artisanId, agreed_price: price };
  return res.json({ success: true, message: 'Artisan selected for job', match_id: matchId, data });
}));

router.post('/:id/accept', requireAuth, asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { ref, job } = await loadJob(id);
  if (job.artisanId !== req.user.uid) throw new ApiError(403, 'You are not the assigned artisan for this job', 'PERMISSION_DENIED');
  if (job.status === 'in_progress') return res.json({ success: true, message: 'Job already accepted', data: { status: 'in_progress' } });
  if (job.status !== 'matched') throw new ApiError(409, `Job is ${job.status}; it cannot be accepted.`, 'JOB_NOT_ACCEPTABLE');
  const scheduledFor = Scheduling.toDate(job.scheduledFor || job.scheduled_for);
  if (scheduledFor) {
    await Scheduling.assertArtisanSlot(req.user.uid, scheduledFor, Number(job.durationMinutes) || 120, { excludeJobId: id });
  }
  await ref.update({
    status: 'in_progress', artisanAcceptedAt: now(),
    noResponseDeadline: fb.FieldValue.delete(), updatedAt: now(),
  });
  await notify(job.clientId, { type: 'job_accepted', message: 'The artisan has accepted your job and will begin shortly.', jobId: id }).catch(() => {});
  return res.json({ success: true, message: 'Job accepted by artisan', data: { status: 'in_progress' } });
}));

router.post('/:id/progress', requireAuth, asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { ref, job } = await loadJob(id);
  assertParticipant(job, req.user);
  if (!['matched', 'in_progress'].includes(job.status)) {
    throw new ApiError(409, `Job is ${job.status}; progress cannot be updated.`, 'JOB_NOT_ACTIVE');
  }
  const allowed = ['materials_purchased', 'work_started', 'in_progress', 'work_done'];
  const progressStatus = req.body.progress_status || req.body.progressStatus || 'in_progress';
  if (!allowed.includes(progressStatus)) throw new ApiError(400, `progress_status must be one of: ${allowed.join(', ')}`);
  await ref.update({
    progressStatus, progress_status: progressStatus,
    lastProgressNote: String(req.body.note || '').slice(0, 1000),
    ...(progressStatus === 'work_done' ? { workDoneAt: now() } : {}),
    updatedAt: now(),
  });
  if (progressStatus === 'work_done') {
    await Safety.recordCheckoutEvent(id, 'work_done', req.user.uid);
    await notify(job.clientId, {
      type: 'job_completed_awaiting_confirmation',
      message: 'The artisan has marked your job done. Please confirm completion to release payment.',
      jobId: id, trade: job.trade,
    }).catch(() => {});
  }
  return res.json({ success: true, message: 'Progress updated', data: { progress_status: progressStatus } });
}));

async function trackingTransition(req: any, res: any, target: any) {
  const { id } = req.params;
  const { ref, job } = await loadJob(id);
  if (job.artisanId !== req.user.uid) throw new ApiError(403, 'Only the assigned artisan can update tracking.', 'PERMISSION_DENIED');
  if (!['matched', 'in_progress'].includes(job.status)) {
    throw new ApiError(409, `Job is ${job.status}; tracking cannot be updated.`, 'JOB_NOT_ACTIVE');
  }
  const current = job.tracking_state || 'awaiting_departure';
  if (target === 'en_route' && current === 'arrived') throw new ApiError(409, 'Artisan has already arrived.', 'TRACKING_STATE');
  const update: Record<string, any> = { tracking_state: target, updatedAt: now(), noResponseDeadline: fb.FieldValue.delete() };
  if (target === 'en_route') update.trackingStartedAt = now();
  if (target === 'arrived') { update.trackingArrivedAt = now(); update.status = 'in_progress'; }
  await ref.update(update);
  if (target === 'arrived') await Safety.recordSafetyEvent(id, 'artisan_arrived', req.user.uid);
  await notify(job.clientId, {
    type: target === 'arrived' ? 'artisan_arrived' : 'artisan_en_route',
    message: target === 'arrived' ? 'The artisan has arrived.' : 'The artisan is on the way.',
    jobId: id, trade: job.trade,
  }).catch(() => {});
  return res.json({ success: true, data: { job_id: id, tracking_state: target, status: target } });
}

router.post('/:id/tracking/start', requireAuth, asyncHandler((req, res) => trackingTransition(req, res, 'en_route')));
router.post('/:id/tracking/arrive', requireAuth, asyncHandler((req, res) => trackingTransition(req, res, 'arrived')));

/**
 * Complete + release escrow (+ optional rating, as the frontend sends both).
 * Release pays the artisan; failure surfaces and the job stays unreleased.
 */
router.post('/:id/complete', requireAuth, asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { job } = await loadJob(id);
  const result = await EscrowService.releaseEscrowPayout(
    id, { uid: req.user.uid, isAdmin: isAdminUser(req.user) }, { completeTransition: true },
  );

  let ratingRecorded = false;
  const rating = req.body.rating !== undefined ? Number(req.body.rating) : null;
  if (rating !== null) {
    if (!Number.isFinite(rating) || rating < 1 || rating > 5) throw new ApiError(400, 'Rating must be between 1 and 5');
    const ratingRef = fb.db.collection('ratings').doc(id);
    if (!(await ratingRef.get()).exists && job.artisanId) {
      await ratingRef.set({
        ratingId: id, jobId: id, artisanId: job.artisanId, clientId: req.user.uid,
        score: rating, review: String(req.body.review || '').slice(0, 2000), createdAt: now(),
      });
      await fb.db.collection('jobs').doc(id).update({ rating, review: String(req.body.review || '').slice(0, 2000), ratedAt: now() });
      await MatchingService.recalcReputation(job.artisanId).catch(() => {});
      ratingRecorded = true;
    }
  }
  await Safety.recordCheckoutEvent(id, 'client_confirmed_completion', req.user.uid);
  await analytics('job_completed', req.user.uid, { jobId: id, artisanNetLabor: result.artisanNetLabor });
  return res.json({
    success: true, message: 'Job marked complete and escrow payout released',
    data: { ...result, rating_recorded: ratingRecorded },
  });
}));

router.post('/:id/rating', requireAuth, asyncHandler(async (req, res) => {
  const { id } = req.params;
  const score = Number(req.body.score ?? req.body.rating);
  if (!Number.isFinite(score) || score < 1 || score > 5) throw new ApiError(400, 'Score must be a number between 1 and 5');
  const { ref, job } = await loadJob(id);
  if (job.clientId !== req.user.uid) throw new ApiError(403, 'Only the job owner can submit a rating', 'PERMISSION_DENIED');
  if (job.status !== 'completed') throw new ApiError(409, 'Only a completed job can be rated.', 'JOB_NOT_COMPLETED');
  const ratingRef = fb.db.collection('ratings').doc(id);
  if ((await ratingRef.get()).exists) throw new ApiError(409, 'A rating has already been submitted for this job', 'RATING_ALREADY_EXISTS');
  const review = String(req.body.review || '').slice(0, 2000);
  const ratingData = { ratingId: id, jobId: id, artisanId: job.artisanId, clientId: req.user.uid, score, review, createdAt: now() };
  await ratingRef.set(ratingData);
  await ref.update({ rating: score, review, ratedAt: now() });
  if (job.artisanId) await MatchingService.recalcReputation(job.artisanId).catch(() => {});
  return res.status(201).json({ success: true, message: 'Rating recorded successfully', data: { job_id: id, score, review } });
}));

/**
 * Repeat booking: new job prefilled from a completed, settled job, directly
 * matched to the same artisan when still verified + available. The new job
 * goes through the normal payment/escrow flow — no payment is copied.
 * If the artisan is unavailable/unverified: honest 409 (with reason) unless
 * the client passes open_job: true to post it as an open job instead.
 */
router.post('/:id/rebook', requireAuth, asyncHandler(async (req, res) => {
  const { id } = req.params;
  const body = req.body || {};
  const { job: original } = await loadJob(id);
  if (original.clientId !== req.user.uid) {
    throw new ApiError(403, 'Only the client who booked the original job can rebook it.', 'PERMISSION_DENIED');
  }
  const escrow = original.escrowStatus || original.escrow_status || 'unfunded';
  if (original.status !== 'completed' || !['RELEASED', 'SPLIT_SETTLED'].includes(escrow)) {
    throw new ApiError(409, 'Only a completed job with settled payment can be rebooked.', 'JOB_NOT_REBOOKABLE');
  }
  if (!original.artisanId) throw new ApiError(409, 'The original job has no artisan to rebook.', 'JOB_NOT_REBOOKABLE');

  // Client overrides, validated the same way as a fresh job post.
  const budget = requirePositiveAmount(
    body.budget ?? body.job_value ?? original.locked_job_value ?? original.budget ?? original.job_value,
    'budget',
  );
  if (budget > 100_000_000) throw new ApiError(400, 'budget exceeds the maximum supported job value');
  const description = String(body.description ?? original.description ?? '').trim();
  if (!description) throw new ApiError(400, 'description is required');
  const trade = String(body.trade_needed || body.trade || original.trade || original.trade_needed || '').trim();
  if (!trade) throw new ApiError(400, 'trade_needed is required');
  const location = body.location_details ?? body.location ?? original.location_details ?? original.location ?? null;
  const urgency = String(body.urgency || body.timing || original.urgency || 'Today').slice(0, 50);
  const schedule = Scheduling.parseSchedule(body);
  const scheduledFor = schedule.scheduledFor;
  const photos = (Array.isArray(body.photos) ? body.photos : (original.photos || []))
    .filter((p: any) => typeof p === 'string' && p.startsWith('https://')).slice(0, 10);
  const postAsOpen = body.open_job === true || body.openJob === true;

  const profileSnap = await fb.db.collection('artisanProfiles').doc(original.artisanId).get();
  const profile = profileSnap.exists ? profileSnap.data() : null;
  const verified = Boolean(profile && (profile.isVerified || profile.verified));
  const blockedPair = await Safety.isBlockedPair(req.user.uid, original.artisanId);
  const available = Boolean(profile && (profile.is_available ?? profile.available))
    && !blockedPair && profile?.suspended !== true;
  let slotCheck: any = { ok: true };
  if (profile && verified && available && scheduledFor) {
    slotCheck = await Scheduling.checkArtisanSlot(
      original.artisanId, scheduledFor, schedule.durationMinutes || 120,
    );
  }
  const artisanReady = Boolean(profile && verified && available && slotCheck.ok);
  if (!artisanReady && !postAsOpen) {
    const reason = !profile ? 'artisan_not_found'
      : blockedPair ? 'blocked'
        : !verified ? 'artisan_not_verified'
          : !available ? 'artisan_unavailable' : slotCheck.reason;
    throw new ApiError(
      409,
      slotCheck.ok === false
        ? `${slotCheck.message} You can post this as an open job instead.`
        : reason === 'artisan_unavailable'
          ? 'This artisan is currently unavailable. You can post this as an open job instead.'
          : 'This artisan is no longer verified. You can post this as an open job instead.',
      'ARTISAN_UNAVAILABLE',
      { reason, artisan_id: original.artisanId, can_post_open_job: true },
    );
  }

  const matched = artisanReady && !postAsOpen;
  const rebookBody = { ...((body.org_id || body.orgId || !original.orgId) ? body : {
    ...body, org_id: original.orgId, property_id: original.propertyId,
  }), rebook_job_id: id };
  const amountKobo = Math.round(budget * 100);
  const orgContext = await Organizations.resolveBookingContext(req.user.uid, rebookBody, {
    mode: 'match', amountKobo,
  });
  if (orgContext?.approvalRequired) {
    return res.status(202).json({
      success: true,
      message: 'This rebooking is over your organisation spend limit, so it needs owner/admin approval first. No job has been created yet.',
      data: { approval_required: true, approval: orgContext.approval },
    });
  }
  const newJob = {
    clientId: req.user.uid, client_id: req.user.uid,
    artisanId: matched ? original.artisanId : null,
    artisan_id: matched ? original.artisanId : null,
    trade, trade_needed: trade,
    title: String(body.title || original.title || `${trade} service request`).trim().slice(0, 100),
    description: description.slice(0, 5000),
    location: orgContext ? orgContext.location : location,
    location_details: orgContext ? orgContext.location : location,
    ...Organizations.jobStamp(orgContext, amountKobo),
    urgency: scheduledFor ? 'Scheduled' : urgency,
    scheduledFor, scheduled_for: scheduledFor,
    scheduledLocal: schedule.scheduledLocal, durationMinutes: schedule.durationMinutes,
    budget, job_value: budget,
    locked_job_value: matched ? budget : null,
    photos,
    status: matched ? 'matched' : 'open',
    mode: 'match', quoteStatus: null, quoteDeadline: null, quote_deadline: null,
    quoteInviteLimit: null, quoteExtended: false, acceptedQuoteId: null,
    escrowStatus: 'unfunded', escrow_status: 'unfunded',
    tracking_state: 'awaiting_departure',
    rebookedFromJobId: id,
    createdAt: now(), updatedAt: now(),
  };
  const docRef = await fb.db.collection('jobs').add(newJob);
  await Organizations.markApprovalConsumed(orgContext, docRef.id);
  let matchId = null;
  if (matched) {
    matchId = matchIdFor(docRef.id, original.artisanId);
    await fb.db.collection('matches').doc(matchId).set({
      matchId, jobId: docRef.id, clientId: req.user.uid, artisanId: original.artisanId,
      status: 'accepted', score: null, rebookedFromJobId: id, createdAt: now(), updatedAt: now(),
    }, { merge: true });
    await notify(original.artisanId, {
      type: 'job_assigned',
      message: `A previous client rebooked you for a ${trade} job.`,
      jobId: docRef.id, amount: budget, trade,
    }).catch(() => {});
  }
  await analytics('job_rebooked', req.user.uid, { jobId: docRef.id, rebookedFromJobId: id, matched });
  Logger.info(`Job rebooked: ${id} -> ${docRef.id} (${matched ? 'direct match' : 'open job'})`);
  const view = jobView(docRef.id, newJob);
  return res.status(201).json({
    success: true,
    message: matched ? 'Rebooked with the same artisan' : 'Posted as an open job',
    data: { job: view, ...view, match_id: matchId, matched },
  });
}));


/**
 * Reschedule by agreement: either participant proposes, the other accepts
 * or declines. The scheduled time never changes silently.
 */
router.post('/:id/reschedule', requireAuth, asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { ref, job } = await loadJob(id);
  assertParticipant(job, req.user);
  if (['completed', 'refunded', 'cancelled'].includes(job.status)) {
    throw new ApiError(409, `Job is ${job.status}; it cannot be rescheduled.`, 'JOB_CLOSED');
  }
  if (job.openDisputeId) throw new ApiError(409, 'This job is frozen by an open dispute.', 'DISPUTE_FROZEN');
  const schedule = Scheduling.parseSchedule(req.body || {});
  if (!schedule.scheduledFor) throw new ApiError(400, 'scheduled_for (or scheduled_date + scheduled_time) is required');
  if (job.artisanId) {
    await Scheduling.assertArtisanSlot(job.artisanId, schedule.scheduledFor, schedule.durationMinutes || 120, { excludeJobId: id });
  }
  const proposal = {
    proposedBy: req.user.uid,
    proposedFor: schedule.scheduledFor,
    durationMinutes: schedule.durationMinutes,
    scheduledLocal: schedule.scheduledLocal,
    status: 'pending',
    createdAt: new Date().toISOString(),
  };
  await ref.update({ rescheduleProposal: proposal, updatedAt: now() });
  const other = req.user.uid === job.clientId ? job.artisanId : job.clientId;
  if (other) {
    await notify(other, {
      type: 'reschedule_proposed',
      message: `A new time was proposed for your ${job.trade} job: ${Scheduling.formatLagos(schedule.scheduledFor)}. Accept or decline in the app.`,
      jobId: id, trade: job.trade, dedupeState: schedule.scheduledFor.toISOString(),
    }).catch(() => {});
  }
  const view = jobView(id, { ...job, rescheduleProposal: proposal });
  return res.json({ success: true, message: 'Reschedule proposed; waiting for the other party.', data: { job: view, ...view } });
}));

router.post('/:id/reschedule/respond', requireAuth, asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { ref, job } = await loadJob(id);
  assertParticipant(job, req.user);
  const proposal = job.rescheduleProposal;
  if (!proposal || proposal.status !== 'pending') {
    throw new ApiError(409, 'There is no pending reschedule proposal for this job.', 'NO_RESCHEDULE_PROPOSAL');
  }
  if (proposal.proposedBy === req.user.uid) {
    throw new ApiError(403, 'You proposed this time; the other party must respond.', 'PERMISSION_DENIED');
  }
  const accept = req.body?.accept === true;
  if (!accept) {
    await ref.update({ rescheduleProposal: { ...proposal, status: 'declined' }, updatedAt: now() });
    await notify(proposal.proposedBy, {
      type: 'reschedule_declined',
      message: `Your proposed new time for the ${job.trade} job was declined. The original time stands.`,
      jobId: id, trade: job.trade, dedupeState: String(proposal.proposedFor),
    }).catch(() => {});
    const view = jobView(id, { ...job, rescheduleProposal: { ...proposal, status: 'declined' } });
    return res.json({ success: true, message: 'Reschedule declined; original time stands.', data: { job: view, ...view } });
  }
  const scheduledFor = Scheduling.toDate(proposal.proposedFor);
  if (!scheduledFor || scheduledFor.getTime() < Date.now() - 60_000) {
    throw new ApiError(409, 'The proposed time has already passed. Propose a new time.', 'RESCHEDULE_EXPIRED');
  }
  if (job.artisanId) {
    await Scheduling.assertArtisanSlot(job.artisanId, scheduledFor, Number(proposal.durationMinutes) || 120, { excludeJobId: id });
  }
  const update: Record<string, any> = {
    scheduledFor, scheduled_for: scheduledFor,
    scheduledLocal: proposal.scheduledLocal || {
      date: Scheduling.lagosDateStr(scheduledFor), time: Scheduling.lagosTimeStr(scheduledFor), timezone: 'Africa/Lagos',
    },
    durationMinutes: Number(proposal.durationMinutes) || 120,
    urgency: 'Scheduled',
    rescheduleProposal: { ...proposal, status: 'accepted' },
    updatedAt: now(),
  };
  // A held job's no-response clock follows the new slot.
  if (['HELD'].includes(job.escrowStatus) && job.noResponseDeadline) {
    update.noResponseDeadline = Scheduling.noResponseDeadlineFor({ scheduledFor });
    update.noResponseWarningSentAt = fb.FieldValue.delete();
  }
  await ref.update(update);
  // Arrival code is derived from the scheduled slot, so it rotates with
  // the reschedule; clear any failed attempts against the old code.
  await fb.db.collection('safetyJobs').doc(id).set(
    { jobId: id, codeAttempts: 0, codeLockedUntil: null, updatedAt: now() }, { merge: true },
  ).catch(() => {});
  await Safety.recordSafetyEvent(id, 'job_rescheduled', req.user.uid);
  await notify(proposal.proposedBy, {
    type: 'reschedule_accepted',
    message: `Your ${job.trade} job was rescheduled to ${Scheduling.formatLagos(scheduledFor)}.`,
    jobId: id, trade: job.trade, dedupeState: scheduledFor.toISOString(),
  }).catch(() => {});
  const view = jobView(id, { ...job, ...update });
  return res.json({ success: true, message: 'Job rescheduled.', data: { job: view, ...view } });
}));

/**
 * Cancel before payment is free. Once escrow is HELD, cancellation follows
 * the existing refund/dispute rules — no cancellation fee is invented here
 * (owner policy decision pending).
 */
router.post('/:id/cancel', requireAuth, asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { ref, job } = await loadJob(id);
  assertParticipant(job, req.user);
  if (job.status === 'cancelled') return res.json({ success: true, message: 'Job already cancelled', data: { status: 'cancelled' } });
  if (['completed', 'refunded'].includes(job.status)) {
    throw new ApiError(409, `Job is ${job.status}; it cannot be cancelled.`, 'JOB_CLOSED');
  }
  if (job.openDisputeId) throw new ApiError(409, 'This job is frozen by an open dispute.', 'DISPUTE_FROZEN');
  const escrow = job.escrowStatus || 'unfunded';
  if (!['unfunded', 'pending'].includes(escrow)) {
    throw new ApiError(
      409,
      'Payment is already held in escrow for this job. Cancellation now follows the refund/dispute process — contact support or open a dispute.',
      'CANCEL_REQUIRES_REFUND_FLOW',
      { escrow_status: escrow },
    );
  }
  await ref.update({
    status: 'cancelled', cancelReason: String(req.body?.reason || 'cancelled_by_participant').slice(0, 200),
    cancelledBy: req.user.uid, noResponseDeadline: fb.FieldValue.delete(), updatedAt: now(),
  });
  // Cancelling a quote-round job closes the round: active quotes declined,
  // invitations closed, invited artisans notified in-app.
  if (['open', 'expired'].includes(job.quoteStatus)) {
    await Quotes.closeRound(id, job, {
      action: 'cancel', actorUid: req.user.uid, jobAlreadyCancelled: true,
    }).catch((err: any) => Logger.error(`Quote round close on cancel failed for job ${id}: ${err.message}`));
  }
  // Cancelling an unaccepted catalogue booking closes its invitations.
  if (['open', 'expired'].includes(job.catalogueStatus)) {
    await Catalogue.closeForCancel(id, job, req.user.uid)
      .catch((err: any) => Logger.error(`Catalogue close on cancel failed for job ${id}: ${err.message}`));
  }
  const other = req.user.uid === job.clientId ? job.artisanId : job.clientId;
  if (other) {
    await notify(other, {
      type: 'job_cancelled',
      message: `The ${job.trade} job was cancelled before payment. No funds were held.`,
      jobId: id, trade: job.trade,
    }).catch(() => {});
  }
  return res.json({ success: true, message: 'Job cancelled. No funds were held.', data: { status: 'cancelled' } });
}));

export default router;
