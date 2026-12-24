import { fb, DocData } from '../db';
import { ApiError } from '../errors';
import { Logger } from '../logger';
import { jobView, publicArtisan, toIso, round2, notify, analytics } from '../helpers';
import { MatchingService, normalizeTrade } from './matching';
import { favoriteIds } from './favorites';
import * as Scheduling from './scheduling';
import * as Safety from './safety';
import * as ArtivaPro from './artivaPro';
import * as Organizations from './organizations';

/**
 * Multi-quote ("get quotes") mode.
 *
 * A client posts a job with mode 'quotes' and a target budget. Up to
 * QUOTE_INVITE_LIMIT (default 5) eligible artisans are invited — specific
 * favorites first, then other favorites in the trade, then matching rank.
 * Artiva Pro: up to ARTIVA_PRO_EXTRA_INVITES (default 2) ADDITIONAL slots
 * beyond the base cap may be filled, but only by Pro-entitled artisans
 * (docs/ARTIVA_PRO.md). Eligibility rules are never overridden.
 * Quotes are SEALED: an artisan only ever sees their own quote; the client
 * (or admin) sees all. Accepting one quote transactionally matches the job
 * at that price and declines the rest.
 *
 * Collections:
 * - quoteInvites/{jobId}_{artisanId} {jobId, artisanId, clientId, status
 *   invited|quoted|declined|expired|closed,
 *   source favorite|system|specific|preferred_pool}
 * Org jobs: the organisation's preferred artisan pool is invited first
 * (after explicit specific picks), before favorites/system rank; pool
 * members may also be named specifically without being favorites.
 * Eligibility (verified/available/trade/slot/blocked) is unchanged.
 * - quotes/{jobId}_{artisanId} {jobId, artisanId, clientId, price (naira),
 *   priceKobo (integer), message, estimatedDurationMinutes,
 *   earliestAvailability, status active|withdrawn|accepted|declined|expired}
 *
 * Job fields: mode 'match'|'quotes', quoteStatus
 * null|open|accepted|closed|expired|converted, quoteDeadline,
 * quoteInviteLimit, quoteExtended, acceptedQuoteId.
 *
 * Expiry decision: when the deadline passes the round expires
 * (quoteStatus 'expired', active quotes/invites 'expired') but the job stays
 * 'open' in quotes mode. Accept/submit/invite/extend are then 409; the
 * client closes (cancel job) or converts to normal matching to proceed.
 * Select-artisan/match stay blocked only while a round is 'open' — after
 * expiry the client must still convert/close first so the round state is
 * never ambiguous (convert is one tap and keeps the same job).
 */

const nowTs = (): any => fb.FieldValue.serverTimestamp();
const HOUR_MS = 60 * 60 * 1000;
const inviteIdFor = (jobId: string, artisanId: string): string => `${jobId}_${artisanId}`;
const quoteIdFor = (jobId: string, artisanId: string): string => `${jobId}_${artisanId}`;

function quoteInviteLimit(): number {
  const n = Number(process.env.QUOTE_INVITE_LIMIT);
  return Number.isInteger(n) && n >= 1 && n <= 50 ? n : 5;
}

const isVerified = (p: DocData | null | undefined): boolean => Boolean(p && (p.isVerified || p.verified || p.is_verified));
const isAvailable = (p: DocData | null | undefined): boolean => Boolean(p && (p.is_available ?? p.available) === true);
const deadlineOf = (job: DocData): any => Scheduling.toDate(job.quoteDeadline || job.quote_deadline);
const scheduledOf = (job: DocData): any => Scheduling.toDate(job.scheduledFor || job.scheduled_for);

/* ---------------- Creation-time parsing ---------------- */

/**
 * Validate mode + deadline from a job-create body. Returns
 * { mode:'match' } or { mode:'quotes', quoteDeadline:Date, specificIds:[] }.
 * Scheduled jobs: deadline is capped at scheduledFor - 2h so the client
 * still has time to pay/prepare; explicit deadlines beyond the cap are 400,
 * an implicit default is clamped to the cap.
 */
function parseQuoteRequest(body: DocData = {}, schedule: DocData = {}, nowDate: Date = new Date()): DocData {
  const mode = String(body.mode || 'match').trim().toLowerCase();
  if (!['match', 'quotes'].includes(mode)) {
    throw new ApiError(400, "mode must be 'match' or 'quotes'", 'INVALID_MODE');
  }
  if (mode === 'match') return { mode };

  const scheduledFor = schedule.scheduledFor || null;
  const cap = scheduledFor ? new Date(scheduledFor.getTime() - 2 * HOUR_MS) : null;
  if (cap && cap.getTime() < nowDate.getTime() + HOUR_MS) {
    throw new ApiError(
      400,
      'This job is scheduled too soon for a quote round (quotes need at least 1 hour and must close 2 hours before the scheduled time). Schedule it later or use match mode.',
      'QUOTE_DEADLINE_TOO_SOON',
    );
  }

  let deadline: Date | null = null;
  let explicit = false;
  if (body.quote_deadline_hours !== undefined && body.quote_deadline_hours !== null && body.quote_deadline_hours !== '') {
    const hours = Number(body.quote_deadline_hours);
    if (!Number.isFinite(hours) || hours < 1 || hours > 72) {
      throw new ApiError(400, 'quote_deadline_hours must be between 1 and 72', 'INVALID_QUOTE_DEADLINE');
    }
    deadline = new Date(nowDate.getTime() + hours * HOUR_MS);
    explicit = true;
  } else if (body.quote_deadline || body.quoteDeadline) {
    deadline = new Date(body.quote_deadline || body.quoteDeadline);
    if (Number.isNaN(deadline.getTime())) {
      throw new ApiError(400, 'quote_deadline must be a valid date/time', 'INVALID_QUOTE_DEADLINE');
    }
    explicit = true;
    const hours = (deadline.getTime() - nowDate.getTime()) / HOUR_MS;
    if (hours < 1 || hours > 72) {
      throw new ApiError(400, 'quote_deadline must be between 1 and 72 hours from now', 'INVALID_QUOTE_DEADLINE');
    }
  } else {
    deadline = new Date(nowDate.getTime() + 24 * HOUR_MS);
  }
  if (cap && deadline > cap) {
    if (explicit) {
      throw new ApiError(
        400,
        `quote deadline must be at least 2 hours before the scheduled time (latest: ${Scheduling.formatLagos(cap)}).`,
        'QUOTE_DEADLINE_BEYOND_CAP',
      );
    }
    deadline = cap;
  }

  const rawIds = body.invite_artisan_ids ?? body.inviteArtisanIds ?? [];
  if (!Array.isArray(rawIds)) throw new ApiError(400, 'invite_artisan_ids must be an array');
  if (rawIds.length > 20) throw new ApiError(400, 'invite_artisan_ids can list at most 20 artisans');
  const specificIds = [...new Set(rawIds.map((id) => String(id || '').trim()).filter(Boolean))];
  return { mode, quoteDeadline: deadline, specificIds };
}

/* ---------------- Eligibility + invites ---------------- */

/**
 * Why an artisan cannot be invited, or null when eligible.
 * Reasons: self | artisan_not_found | not_verified | unavailable |
 * wrong_trade | slot_unavailable.
 */
async function inviteIneligibility(jobId: string, job: DocData, artisanId: string): Promise<string | null> {
  if (artisanId === job.clientId) return 'self';
  if (await Safety.isBlockedPair(job.clientId, artisanId)) return 'blocked';
  const snap = await fb.db.collection('artisanProfiles').doc(artisanId).get();
  if (!snap.exists) return 'artisan_not_found';
  const profile = snap.data();
  if (profile.suspended === true) return 'suspended';
  if (!isVerified(profile)) return 'not_verified';
  if (!isAvailable(profile)) return 'unavailable';
  if (normalizeTrade(profile.trade) !== normalizeTrade(job.trade || job.trade_needed)) return 'wrong_trade';
  const scheduledFor = scheduledOf(job);
  if (scheduledFor) {
    const slot = await Scheduling.checkArtisanSlot(
      artisanId, scheduledFor, Number(job.durationMinutes) || 120, { excludeJobId: jobId },
    ).catch(() => ({ ok: false }));
    if (!slot.ok) return 'slot_unavailable';
  }
  return null;
}

/** Pro entitlement from the profile mirror, cached per invite round. */
async function isProArtisan(artisanId: string, cache: Map<string, boolean>): Promise<boolean> {
  if (cache.has(artisanId)) return cache.get(artisanId) as boolean;
  const snap = await fb.db.collection('artisanProfiles').doc(artisanId).get().catch(() => null);
  const entitled = snap && snap.exists ? ArtivaPro.profileProEntitled(snap.data()) : false;
  cache.set(artisanId, entitled);
  return entitled;
}

async function writeInvite(jobId: string, job: DocData, artisanId: string, source: string): Promise<boolean> {
  const ref = fb.db.collection('quoteInvites').doc(inviteIdFor(jobId, artisanId));
  const existing = await ref.get();
  if (existing.exists && ['invited', 'quoted'].includes(existing.data().status)) return false;
  await ref.set({
    jobId, artisanId, clientId: job.clientId,
    status: 'invited', source,
    createdAt: existing.exists ? existing.data().createdAt : nowTs(),
    updatedAt: nowTs(),
  }, { merge: true });
  const deadline = deadlineOf(job);
  await notify(artisanId, {
    type: 'quote_invited',
    message: `You are invited to quote for a ${job.trade} job on Artiva (target budget ₦${Number(job.budget).toLocaleString('en-NG')}). Quotes close ${deadline ? Scheduling.formatLagos(deadline) : 'soon'}.`,
    jobId, amount: Number(job.budget), trade: job.trade,
    when: deadline ? Scheduling.formatLagos(deadline) : 'soon',
  }).catch(() => {});
  return true;
}

/**
 * Fill a fresh quote round up to the invite cap: specific favorites (in the
 * client's given order), then other favorites in the trade, then matching
 * rank. Ineligible specific ids are reported, never fatal.
 */
async function inviteForNewJob(jobId: string, job: DocData, specificIds: string[] = []): Promise<{ invited: string[]; rejected: Array<{ artisan_id: string; reason: string }> }> {
  const cap = Number(job.quoteInviteLimit) || quoteInviteLimit();
  const hardCap = cap + ArtivaPro.extraInvites();
  const proCache = new Map<string, boolean>();
  const invited: string[] = [];
  const rejected: Array<{ artisan_id: string; reason: string }> = [];
  const seen = new Set<string>();
  const favorites = new Set(await favoriteIds(job.clientId).catch(() => []));
  const pool: Set<any> = job.orgId
    ? await Organizations.preferredArtisanIds(job.orgId).catch(() => new Set())
    : new Set();

  for (const artisanId of specificIds) {
    if (seen.has(artisanId)) continue;
    seen.add(artisanId);
    if (invited.length >= hardCap) { rejected.push({ artisan_id: artisanId, reason: 'invite_limit_reached' }); continue; }
    if (artisanId !== job.clientId && !favorites.has(artisanId) && !pool.has(artisanId)) {
      rejected.push({ artisan_id: artisanId, reason: 'not_favorite' });
      continue;
    }
    // Beyond the base cap, only Pro artisans may take the extra slots.
    if (invited.length >= cap && !(await isProArtisan(artisanId, proCache))) {
      rejected.push({ artisan_id: artisanId, reason: 'invite_limit_reached' });
      continue;
    }
    const reason = await inviteIneligibility(jobId, job, artisanId);
    if (reason) { rejected.push({ artisan_id: artisanId, reason }); continue; }
    if (await writeInvite(jobId, job, artisanId, 'specific')) invited.push(artisanId);
  }

  // Favorites in trade next, then matching rank. Matching already filters
  // verified + available + trade + scheduled slot; favorites are checked
  // explicitly so a favorite missing from matching (e.g. slot conflict) is
  // still correctly excluded.
  const matches = await MatchingService.getMatchingArtisans(jobId).catch(() => []);
  const matchRank = new Map<string, number>(matches.map((m: any, i: number): [string, number] => [m.artisan.uid, i]));
  const poolCandidates = [...pool]
    .filter((id: any) => !seen.has(id) && id !== job.clientId)
    .sort((a: any, b: any) => (matchRank.get(a) ?? Number.MAX_SAFE_INTEGER) - (matchRank.get(b) ?? Number.MAX_SAFE_INTEGER));
  for (const artisanId of poolCandidates) {
    if (invited.length >= hardCap) break;
    seen.add(artisanId);
    if (invited.length >= cap && !(await isProArtisan(artisanId, proCache))) continue;
    const reason = await inviteIneligibility(jobId, job, artisanId);
    if (reason) continue;
    if (await writeInvite(jobId, job, artisanId, 'preferred_pool')) invited.push(artisanId);
  }
  const favoriteCandidates = [...favorites]
    .filter((id) => !seen.has(id) && id !== job.clientId)
    .sort((a, b) => (matchRank.get(a) ?? Number.MAX_SAFE_INTEGER) - (matchRank.get(b) ?? Number.MAX_SAFE_INTEGER));
  for (const artisanId of favoriteCandidates) {
    if (invited.length >= hardCap) break;
    seen.add(artisanId);
    if (invited.length >= cap && !(await isProArtisan(artisanId, proCache))) continue;
    const reason = await inviteIneligibility(jobId, job, artisanId);
    if (reason) continue;
    if (await writeInvite(jobId, job, artisanId, 'favorite')) invited.push(artisanId);
  }
  for (const match of matches) {
    if (invited.length >= hardCap) break;
    const artisanId = match.artisan.uid;
    if (seen.has(artisanId) || artisanId === job.clientId) continue;
    seen.add(artisanId);
    if (invited.length >= cap && !match.artisan.is_pro) continue;
    if (await writeInvite(jobId, job, artisanId, 'system')) invited.push(artisanId);
  }
  Logger.info(`Quote invites for job ${jobId}: ${invited.length} invited, ${rejected.length} specific rejected`);
  return { invited, rejected };
}

/** Client adds more favorite invitees to an open round, respecting the cap. */
async function inviteMore(jobId: string, job: DocData, rawIds: any): Promise<DocData> {
  if (!Array.isArray(rawIds) || rawIds.length === 0) {
    throw new ApiError(400, 'artisan_ids must be a non-empty array');
  }
  if (rawIds.length > 20) throw new ApiError(400, 'artisan_ids can list at most 20 artisans');
  const ids = [...new Set(rawIds.map((id) => String(id || '').trim()).filter(Boolean))];
  const cap = Number(job.quoteInviteLimit) || quoteInviteLimit();
  const hardCap = cap + ArtivaPro.extraInvites();
  const proCache = new Map<string, boolean>();
  const existingSnap = await fb.db.collection('quoteInvites').where('jobId', '==', jobId).get();
  const activeInvites = existingSnap.docs.filter((d: any) => ['invited', 'quoted'].includes(d.data().status));
  let total = activeInvites.length;
  const already = new Set(activeInvites.map((d: any) => d.data().artisanId));
  const favorites = new Set(await favoriteIds(job.clientId).catch(() => []));
  const pool: Set<any> = job.orgId
    ? await Organizations.preferredArtisanIds(job.orgId).catch(() => new Set())
    : new Set();
  const added: string[] = [];
  const rejected: Array<{ artisan_id: string; reason: string }> = [];
  for (const artisanId of ids) {
    if (already.has(artisanId)) { rejected.push({ artisan_id: artisanId, reason: 'already_invited' }); continue; }
    if (total >= hardCap) { rejected.push({ artisan_id: artisanId, reason: 'invite_limit_reached' }); continue; }
    if (artisanId !== job.clientId && !favorites.has(artisanId) && !pool.has(artisanId)) {
      rejected.push({ artisan_id: artisanId, reason: 'not_favorite' });
      continue;
    }
    if (total >= cap && !(await isProArtisan(artisanId, proCache))) {
      rejected.push({ artisan_id: artisanId, reason: 'invite_limit_reached' });
      continue;
    }
    const reason = await inviteIneligibility(jobId, job, artisanId);
    if (reason) { rejected.push({ artisan_id: artisanId, reason }); continue; }
    if (await writeInvite(jobId, job, artisanId, 'specific')) { added.push(artisanId); total++; already.add(artisanId); }
  }
  return { invited_count: total, added, rejected, invite_cap: cap, pro_extra_invites: ArtivaPro.extraInvites() };
}

/* ---------------- Views ---------------- */

function quoteView(id: string, q: DocData = {}, artisan: any = undefined): DocData {
  return {
    id, quote_id: id,
    job_id: q.jobId, artisan_id: q.artisanId,
    price: q.price != null ? Number(q.price) : null,
    price_kobo: q.priceKobo != null ? Number(q.priceKobo) : null,
    message: q.message || '',
    estimated_duration_minutes: q.estimatedDurationMinutes ?? null,
    earliest_availability: toIso(q.earliestAvailability),
    status: q.status || 'active',
    distance_km: null, // not measured; never fabricated
    ...(artisan !== undefined ? { artisan } : {}),
    created_at: toIso(q.createdAt),
    updated_at: toIso(q.updatedAt),
  };
}

function inviteView(id: string, inv: DocData = {}): DocData {
  return {
    id, invite_id: id, job_id: inv.jobId, artisan_id: inv.artisanId,
    status: inv.status, source: inv.source,
    created_at: toIso(inv.createdAt), updated_at: toIso(inv.updatedAt),
  };
}

/* ---------------- Guards ---------------- */

async function loadJob(id: string): Promise<{ ref: any; job: DocData }> {
  const ref = fb.db.collection('jobs').doc(id);
  const snap = await ref.get();
  if (!snap.exists) throw new ApiError(404, 'Job not found', 'JOB_NOT_FOUND');
  return { ref, job: snap.data() };
}

function assertRoundOpen(job: DocData, nowDate: Date = new Date()): void {
  if (job.mode !== 'quotes' || job.quoteStatus !== 'open') {
    throw new ApiError(
      409,
      job.quoteStatus === 'expired'
        ? 'The quote round for this job has expired.'
        : 'This job does not have an open quote round.',
      job.quoteStatus === 'expired' ? 'QUOTE_ROUND_EXPIRED' : 'QUOTE_ROUND_NOT_OPEN',
    );
  }
  const deadline = deadlineOf(job);
  if (deadline && nowDate >= deadline) {
    throw new ApiError(409, 'The quote deadline for this job has passed.', 'QUOTE_ROUND_EXPIRED');
  }
  if (job.status !== 'open') {
    throw new ApiError(409, `Job is ${job.status}; quotes are closed.`, 'JOB_CLOSED');
  }
}

/* ---------------- Quote submit / edit / withdraw ---------------- */

const CONTACT_PATTERNS = [
  /[^\s@]+@[^\s@]+\.[^\s@]{2,}/, // email
  /(https?:\/\/|www\.)[^\s]+/i, // URL
  /\b(wa\.me|whatsapp|t\.me|telegram|instagram|facebook\.com|bit\.ly)\b/i,
  /(?:\+?234|0)[\s\-.]?[789]\d{2}[\s\-.]?\d{3}[\s\-.]?\d{4}\b/, // NG phone, local/intl
  /\b[789]\d{9}\b/, // bare NG mobile without leading 0
  /(?:\d[\s\-]){9,}\d/, // spaced-out digit runs (obfuscated number)
];

function assertNoContactInfo(message: string): void {
  if (CONTACT_PATTERNS.some((re) => re.test(message))) {
    throw new ApiError(
      400,
      'Please keep contact details out of your quote — phone numbers, emails and links are blocked so both sides stay protected by Artiva escrow. You can exchange details in chat after your quote is accepted.',
      'CONTACT_INFO_BLOCKED',
    );
  }
}

function parseQuoteFields(body: DocData = {}, job: DocData, existing: DocData | null = null, nowDate: Date = new Date()): DocData {
  const budget = Number(job.budget ?? job.job_value);
  const budgetKobo = Math.round(budget * 100);

  let priceKobo: any = existing ? Number(existing.priceKobo) : null;
  const hasKobo = body.price_kobo !== undefined && body.price_kobo !== null && body.price_kobo !== '';
  const hasPrice = body.price !== undefined && body.price !== null && body.price !== '';
  if (hasKobo) {
    priceKobo = Number(body.price_kobo);
    if (!Number.isInteger(priceKobo) || priceKobo <= 0) {
      throw new ApiError(400, 'price_kobo must be a positive whole number of kobo', 'INVALID_AMOUNT');
    }
  }
  if (hasPrice) {
    const price = Number(body.price);
    if (!Number.isFinite(price) || price <= 0) {
      throw new ApiError(400, 'price must be a positive number (naira)', 'INVALID_AMOUNT');
    }
    const fromPrice = Math.round(round2(price) * 100);
    if (hasKobo && Math.abs(fromPrice - priceKobo) > 1) {
      throw new ApiError(400, 'price and price_kobo do not match', 'INVALID_AMOUNT');
    }
    if (!hasKobo) priceKobo = fromPrice;
  }
  if (priceKobo === null) throw new ApiError(400, 'price (naira) or price_kobo is required', 'INVALID_AMOUNT');
  const minKobo = Math.max(50_000, Math.ceil(budgetKobo * 0.10)); // >= ₦500 and >= 10% of budget
  const maxKobo = Math.floor(budgetKobo * 3); // <= 300% of budget
  if (priceKobo < minKobo || priceKobo > maxKobo) {
    throw new ApiError(
      400,
      `Quote price must be between ₦${(minKobo / 100).toLocaleString('en-NG')} and ₦${(maxKobo / 100).toLocaleString('en-NG')} for this job (10%–300% of the target budget, minimum ₦500).`,
      'QUOTE_PRICE_OUT_OF_BOUNDS',
      { min_price: minKobo / 100, max_price: maxKobo / 100 },
    );
  }

  const message = body.message !== undefined ? String(body.message).trim()
    : (existing ? String(existing.message || '') : '');
  if (!message) throw new ApiError(400, 'message is required');
  if (message.length > 1000) throw new ApiError(400, 'message must be at most 1000 characters');
  assertNoContactInfo(message);

  let duration: any = existing ? (existing.estimatedDurationMinutes ?? null) : null;
  const rawDuration = body.estimated_duration_minutes ?? body.estimatedDurationMinutes;
  if (rawDuration !== undefined) {
    if (rawDuration === null || rawDuration === '') duration = null;
    else {
      duration = Number(rawDuration);
      if (!Number.isInteger(duration) || duration < 15 || duration > 1440) {
        throw new ApiError(400, 'estimated_duration_minutes must be a whole number between 15 and 1440');
      }
    }
  }

  let earliest: any = existing ? (Scheduling.toDate(existing.earliestAvailability) || null) : null;
  const rawEarliest = body.earliest_availability ?? body.earliestAvailability;
  if (rawEarliest !== undefined) {
    if (rawEarliest === null || rawEarliest === '') earliest = null;
    else {
      earliest = new Date(rawEarliest);
      if (Number.isNaN(earliest.getTime())) throw new ApiError(400, 'earliest_availability must be a valid date/time');
    }
  }
  if (earliest) {
    if (earliest.getTime() < nowDate.getTime() - HOUR_MS) {
      throw new ApiError(400, 'earliest_availability cannot be in the past');
    }
    const scheduledFor = scheduledOf(job);
    if (scheduledFor && earliest > scheduledFor) {
      throw new ApiError(400, 'earliest_availability must be on or before the scheduled job time');
    }
  }

  return {
    price: round2(priceKobo / 100), priceKobo,
    message, estimatedDurationMinutes: duration,
    earliestAvailability: earliest,
  };
}

async function assertCanQuote(jobId: string, job: DocData, uid: string): Promise<void> {
  if (job.clientId === uid) {
    throw new ApiError(403, 'You cannot quote on your own job.', 'OWN_JOB');
  }
  assertRoundOpen(job);
  const inviteSnap = await fb.db.collection('quoteInvites').doc(inviteIdFor(jobId, uid)).get();
  if (!inviteSnap.exists || !['invited', 'quoted'].includes(inviteSnap.data().status)) {
    throw new ApiError(403, 'You were not invited to quote on this job.', 'NOT_INVITED');
  }
  if (await Safety.isBlockedPair(job.clientId, uid)) {
    throw new ApiError(403, 'You cannot quote on this job.', 'BLOCKED');
  }
  const profileSnap = await fb.db.collection('artisanProfiles').doc(uid).get();
  if (!profileSnap.exists || !isVerified(profileSnap.data())) {
    throw new ApiError(409, 'Only verified artisans can submit quotes.', 'ARTISAN_NOT_VERIFIED');
  }
  if (profileSnap.data().suspended === true) {
    throw new ApiError(403, 'Your account is suspended. Contact Artiva support.', 'ACCOUNT_SUSPENDED');
  }
  const scheduledFor = scheduledOf(job);
  if (scheduledFor) {
    await Scheduling.assertArtisanSlot(uid, scheduledFor, Number(job.durationMinutes) || 120, { excludeJobId: jobId });
  }
}

async function submitQuote(jobId: string, job: DocData, uid: string, body: DocData): Promise<DocData> {
  await assertCanQuote(jobId, job, uid);
  const fields = parseQuoteFields(body, job);
  const quoteId = quoteIdFor(jobId, uid);
  const ref = fb.db.collection('quotes').doc(quoteId);
  const [existingSnap, allQuotesSnap] = await Promise.all([
    ref.get(),
    fb.db.collection('quotes').where('jobId', '==', jobId).get(),
  ]);
  const existing = existingSnap.exists ? existingSnap.data() : null;
  if (existing && existing.status === 'active') {
    throw new ApiError(409, 'You already have an active quote on this job. Edit it with PATCH /quotes/mine or withdraw it first.', 'QUOTE_EXISTS');
  }
  if (existing && !['withdrawn'].includes(existing.status)) {
    throw new ApiError(409, `Your quote on this job is ${existing.status} and cannot be resubmitted.`, 'QUOTE_CLOSED');
  }
  const isFirstQuote = allQuotesSnap.empty;
  const data = {
    jobId, artisanId: uid, clientId: job.clientId,
    ...fields, status: 'active',
    createdAt: existing ? existing.createdAt : nowTs(),
    submittedAt: nowTs(), updatedAt: nowTs(),
  };
  await ref.set(data, { merge: true });
  await fb.db.collection('quoteInvites').doc(inviteIdFor(jobId, uid))
    .update({ status: 'quoted', updatedAt: nowTs() }).catch(() => {});
  await analytics('quote_submitted', uid, { jobId, priceKobo: fields.priceKobo });

  // First quote gets the WhatsApp template; later quotes are in-app only
  // (separate event with no template, so WhatsApp can never re-fire).
  if (isFirstQuote) {
    await notify(job.clientId, {
      type: 'quote_received',
      message: `You received your first quote for your ${job.trade} job: ₦${fields.price.toLocaleString('en-NG')}. Compare quotes in the app before the deadline.`,
      jobId, amount: fields.price, trade: job.trade, dedupeState: 'first',
    }).catch(() => {});
  } else {
    await notify(job.clientId, {
      type: 'quote_received_update',
      message: `A new quote arrived for your ${job.trade} job: ₦${fields.price.toLocaleString('en-NG')}.`,
      jobId, trade: job.trade, dedupeState: `${quoteId}|${new Date().toISOString()}`,
    }).catch(() => {});
  }
  return quoteView(quoteId, data);
}

async function editQuote(jobId: string, job: DocData, uid: string, body: DocData): Promise<DocData> {
  await assertCanQuote(jobId, job, uid);
  const quoteId = quoteIdFor(jobId, uid);
  const ref = fb.db.collection('quotes').doc(quoteId);
  const snap = await ref.get();
  if (!snap.exists || snap.data().status !== 'active') {
    throw new ApiError(404, 'You have no active quote on this job to edit.', 'QUOTE_NOT_FOUND');
  }
  const fields = parseQuoteFields(body, job, snap.data());
  const data = { ...snap.data(), ...fields, updatedAt: nowTs() };
  await ref.update({ ...fields, updatedAt: nowTs() });
  await notify(job.clientId, {
    type: 'quote_received_update',
    message: `An artisan updated their quote for your ${job.trade} job: ₦${fields.price.toLocaleString('en-NG')}.`,
    jobId, trade: job.trade, dedupeState: `${quoteId}|${new Date().toISOString()}`,
  }).catch(() => {});
  return quoteView(quoteId, data);
}

async function withdrawQuote(jobId: string, job: DocData, uid: string): Promise<DocData> {
  if (job.clientId === uid) throw new ApiError(403, 'You cannot quote on your own job.', 'OWN_JOB');
  const quoteId = quoteIdFor(jobId, uid);
  const ref = fb.db.collection('quotes').doc(quoteId);
  const snap = await ref.get();
  if (!snap.exists) throw new ApiError(404, 'You have no quote on this job.', 'QUOTE_NOT_FOUND');
  const quote = snap.data();
  if (quote.status === 'withdrawn') return quoteView(quoteId, quote); // idempotent
  if (quote.status !== 'active') {
    throw new ApiError(409, `Your quote is ${quote.status} and cannot be withdrawn.`, 'QUOTE_CLOSED');
  }
  await ref.update({ status: 'withdrawn', updatedAt: nowTs() });
  // Invitation stays usable so the artisan can resubmit while round is open.
  await fb.db.collection('quoteInvites').doc(inviteIdFor(jobId, uid))
    .update({ status: 'invited', updatedAt: nowTs() }).catch(() => {});
  return quoteView(quoteId, { ...quote, status: 'withdrawn' });
}

/* ---------------- Read models (sealed) ---------------- */

async function listQuotesForClient(jobId: string, job: DocData): Promise<DocData> {
  const [quotesSnap, invitesSnap] = await Promise.all([
    fb.db.collection('quotes').where('jobId', '==', jobId).get(),
    fb.db.collection('quoteInvites').where('jobId', '==', jobId).get(),
  ]);
  const quotes: DocData[] = [];
  for (const doc of quotesSnap.docs) {
    const q = doc.data();
    const profileSnap = await fb.db.collection('artisanProfiles').doc(q.artisanId).get();
    const artisan = profileSnap.exists ? publicArtisan(q.artisanId, profileSnap.data()) : null;
    quotes.push(quoteView(doc.id, q, artisan));
  }
  const rank = (s: string): number => (s === 'active' ? 0 : s === 'accepted' ? 1 : 2);
  quotes.sort((a, b) => rank(a.status) - rank(b.status) || (a.price_kobo ?? 0) - (b.price_kobo ?? 0));
  return {
    job: jobView(jobId, job),
    quotes,
    invited_count: invitesSnap.size,
    quote_deadline: toIso(deadlineOf(job)),
    quote_status: job.quoteStatus || null,
  };
}

async function myQuote(jobId: string, uid: string): Promise<DocData> {
  const [quoteSnap, inviteSnap] = await Promise.all([
    fb.db.collection('quotes').doc(quoteIdFor(jobId, uid)).get(),
    fb.db.collection('quoteInvites').doc(inviteIdFor(jobId, uid)).get(),
  ]);
  return {
    quote: quoteSnap.exists ? quoteView(quoteSnap.id, quoteSnap.data()) : null,
    invited: inviteSnap.exists,
    invite_status: inviteSnap.exists ? inviteSnap.data().status : null,
  };
}

/** Artisan inbox: own invitations + own quote only. Never others' quotes. */
async function inbox(uid: string): Promise<DocData[]> {
  const snap = await fb.db.collection('quoteInvites').where('artisanId', '==', uid).limit(200).get();
  const rows: DocData[] = [];
  for (const doc of snap.docs) {
    const inv = doc.data();
    const jobSnap = await fb.db.collection('jobs').doc(inv.jobId).get();
    if (!jobSnap.exists) continue;
    const job = jobSnap.data();
    const quoteSnap = await fb.db.collection('quotes').doc(quoteIdFor(inv.jobId, uid)).get();
    rows.push({
      ...inviteView(doc.id, inv),
      job: jobView(inv.jobId, job), // jobView carries no client contact info
      my_quote: quoteSnap.exists ? quoteView(quoteSnap.id, quoteSnap.data()) : null,
      quote_deadline: toIso(deadlineOf(job)),
      quote_status: job.quoteStatus || null,
    });
  }
  rows.sort((a, b) => String(a.quote_deadline || '9999').localeCompare(String(b.quote_deadline || '9999')));
  return rows;
}

/* ---------------- Accept / close / extend ---------------- */

async function acceptQuote(jobId: string, quoteId: string, uid: string, body: DocData = {}): Promise<DocData> {
  const { ref: jobRef, job } = await loadJob(jobId);
  if (job.clientId !== uid) throw new ApiError(403, 'Only the client can accept a quote.', 'PERMISSION_DENIED');
  const quoteRef = fb.db.collection('quotes').doc(quoteId);
  const quoteSnap = await quoteRef.get();
  if (!quoteSnap.exists || quoteSnap.data().jobId !== jobId) {
    throw new ApiError(404, 'Quote not found for this job', 'QUOTE_NOT_FOUND');
  }
  if (job.quoteStatus === 'accepted') {
    throw new ApiError(409, 'A quote has already been accepted for this job.', 'QUOTE_ALREADY_ACCEPTED');
  }
  assertRoundOpen(job);
  if (!['unfunded', 'pending'].includes(job.escrowStatus || 'unfunded')) {
    throw new ApiError(409, 'Payment is already held for this job; quotes can no longer be accepted.', 'JOB_LOCKED');
  }
  const winner = quoteSnap.data();
  if (winner.status !== 'active') {
    throw new ApiError(409, `This quote is ${winner.status} and cannot be accepted.`, 'QUOTE_NOT_ACTIVE');
  }
  if (await Safety.isBlockedPair(uid, winner.artisanId)) {
    throw new ApiError(403, 'You have blocked this artisan (or they blocked you), so this quote cannot be accepted. Unblock them in the Safety Centre first.', 'BLOCKED');
  }
  const profileSnap = await fb.db.collection('artisanProfiles').doc(winner.artisanId).get();
  if (!profileSnap.exists || !isVerified(profileSnap.data())) {
    throw new ApiError(409, 'This artisan is no longer verified.', 'ARTISAN_NOT_VERIFIED');
  }
  const scheduledFor = scheduledOf(job);
  if (scheduledFor) {
    await Scheduling.assertArtisanSlot(winner.artisanId, scheduledFor, Number(job.durationMinutes) || 120, { excludeJobId: jobId });
  }
  const price = round2(winner.priceKobo / 100);
  // Org jobs: accepting a quote above the booker's limit needs approval
  // first; the round stays open and nobody is matched until approved and
  // the accept is completed with the approval id.
  let orgContext: DocData | null = null;
  if (job.orgId) {
    orgContext = await Organizations.resolveBookingContext(uid, {
      org_id: job.orgId, property_id: job.propertyId,
      approval_request_id: body.approval_request_id ?? body.approvalRequestId,
      job_id: jobId, quote_id: quoteId,
    }, {
      mode: 'quote_accept', amountKobo: winner.priceKobo,
      committedAdjustmentKobo: Math.round(Number(job.budget ?? job.job_value ?? 0) * 100),
    });
    if (orgContext?.approvalRequired) {
      return { approval_required: true, approval: orgContext.approval };
    }
  }
  const [quotesSnap, invitesSnap] = await Promise.all([
    fb.db.collection('quotes').where('jobId', '==', jobId).get(),
    fb.db.collection('quoteInvites').where('jobId', '==', jobId).get(),
  ]);
  const losers = quotesSnap.docs.filter((d: any) => d.id !== quoteId && d.data().status === 'active');
  const matchId = `${jobId}_${winner.artisanId}`;

  // Single winner: the transaction re-reads job + winning quote, so a
  // concurrent/double accept sees quoteStatus 'accepted' and 409s.
  await fb.db.runTransaction(async (tx: any) => {
    const freshJobSnap = await tx.get(jobRef);
    const freshJob = freshJobSnap.data();
    if (freshJob.quoteStatus === 'accepted') {
      throw new ApiError(409, 'A quote has already been accepted for this job.', 'QUOTE_ALREADY_ACCEPTED');
    }
    assertRoundOpen(freshJob);
    const freshQuoteSnap = await tx.get(quoteRef);
    if (!freshQuoteSnap.exists || freshQuoteSnap.data().status !== 'active') {
      throw new ApiError(409, 'This quote is no longer active.', 'QUOTE_NOT_ACTIVE');
    }
    tx.update(jobRef, {
      artisanId: winner.artisanId, artisan_id: winner.artisanId,
      status: 'matched',
      budget: price, job_value: price, locked_job_value: price,
      ...(freshJob.orgId ? { budgetKobo: winner.priceKobo } : {}),
      mode: 'quotes', quoteStatus: 'accepted', acceptedQuoteId: quoteId,
      updatedAt: nowTs(),
    });
    tx.update(quoteRef, { status: 'accepted', updatedAt: nowTs() });
    losers.forEach((d: any) => tx.update(d.ref, { status: 'declined', updatedAt: nowTs() }));
    invitesSnap.docs.forEach((d: any) => {
      const inv = d.data();
      if (inv.artisanId === winner.artisanId) return; // stays 'quoted'
      if (['invited', 'quoted'].includes(inv.status)) {
        tx.update(d.ref, { status: 'closed', updatedAt: nowTs() });
      }
    });
    tx.set(fb.db.collection('matches').doc(matchId), {
      matchId, jobId, clientId: uid, artisanId: winner.artisanId,
      status: 'accepted', score: null, quoteId, agreedPrice: price,
      createdAt: nowTs(), updatedAt: nowTs(),
    }, { merge: true });
  });

  // Winner: quote_accepted only (no second job_assigned WhatsApp).
  await notify(winner.artisanId, {
    type: 'quote_accepted',
    message: `Your quote of ₦${price.toLocaleString('en-NG')} for the ${job.trade} job was accepted. Open the app to message the client.`,
    jobId, amount: price, trade: job.trade,
  }).catch(() => {});
  await Promise.all(losers.map((d: any) => notify(d.data().artisanId, {
    type: 'quote_declined',
    message: `The client accepted another quote for the ${job.trade} job. Thank you for quoting.`,
    jobId, trade: job.trade,
  }).catch(() => {})));
  await Organizations.markApprovalConsumed(orgContext, jobId);
  await analytics('quote_accepted', uid, { jobId, quoteId, priceKobo: winner.priceKobo });

  const updatedJob = {
    ...job, artisanId: winner.artisanId, artisan_id: winner.artisanId,
    status: 'matched', budget: price, job_value: price, locked_job_value: price,
    quoteStatus: 'accepted', acceptedQuoteId: quoteId,
  };
  return {
    job: jobView(jobId, updatedJob),
    match_id: matchId,
    agreed_price: price,
    quote: quoteView(quoteId, { ...winner, status: 'accepted' }),
  };
}

/**
 * Close a round without accepting: cancel the job, or convert it to normal
 * matching. Allowed from 'open' and 'expired'. Also used by the generic
 * cancel endpoint (action 'cancel', round already being closed by caller
 * job update — pass jobAlreadyCancelled to only sweep quotes/invites).
 */
async function closeRound(jobId: string, job: DocData, { action, actorUid, jobAlreadyCancelled = false }: { action: string; actorUid: string; jobAlreadyCancelled?: boolean }): Promise<DocData> {
  const [quotesSnap, invitesSnap] = await Promise.all([
    fb.db.collection('quotes').where('jobId', '==', jobId).get(),
    fb.db.collection('quoteInvites').where('jobId', '==', jobId).get(),
  ]);
  const activeQuotes = quotesSnap.docs.filter((d: any) => d.data().status === 'active');
  const openInvites = invitesSnap.docs.filter((d: any) => ['invited', 'quoted'].includes(d.data().status));
  const notifyUids: string[] = [...new Set<string>(openInvites.map((d: any) => d.data().artisanId))];

  const jobUpdate = action === 'cancel'
    ? {
      ...(jobAlreadyCancelled ? {} : {
        status: 'cancelled', cancelReason: 'quote_round_closed',
        cancelledBy: actorUid, noResponseDeadline: fb.FieldValue.delete(),
      }),
      quoteStatus: 'closed', updatedAt: nowTs(),
    }
    : { mode: 'match', quoteStatus: 'converted', status: 'open', updatedAt: nowTs() };

  await fb.db.runTransaction(async (tx: any) => {
    const fresh = (await tx.get(fb.db.collection('jobs').doc(jobId))).data();
    if (!['open', 'expired'].includes(fresh.quoteStatus)) {
      throw new ApiError(409, 'This quote round is already closed.', 'QUOTE_ROUND_NOT_OPEN');
    }
    tx.update(fb.db.collection('jobs').doc(jobId), jobUpdate);
    activeQuotes.forEach((d: any) => tx.update(d.ref, { status: 'declined', updatedAt: nowTs() }));
    openInvites.forEach((d: any) => tx.update(d.ref, { status: 'closed', updatedAt: nowTs() }));
  });

  await Promise.all(notifyUids.map((artisanId) => notify(artisanId, {
    type: 'quote_closed',
    message: action === 'cancel'
      ? `The quote round for the ${job.trade} job was closed and the job cancelled.`
      : `The quote round for the ${job.trade} job was closed; the client will choose through normal matching.`,
    jobId, trade: job.trade, dedupeState: action,
  }).catch(() => {})));
  await analytics('quote_round_closed', actorUid, { jobId, action });
  return { ...job, ...jobUpdate };
}

async function extendRound(jobId: string, job: DocData, uid: string, rawHours: any): Promise<Date> {
  if (job.clientId !== uid) throw new ApiError(403, 'Only the client can extend the quote deadline.', 'PERMISSION_DENIED');
  const hours = Number(rawHours);
  if (!Number.isInteger(hours) || hours < 1 || hours > 48) {
    throw new ApiError(400, 'hours must be a whole number between 1 and 48');
  }
  assertRoundOpen(job);
  if (job.quoteExtended) {
    throw new ApiError(409, 'The quote deadline has already been extended once.', 'QUOTE_ALREADY_EXTENDED');
  }
  const current = deadlineOf(job);
  const next = new Date(current.getTime() + hours * HOUR_MS);
  const scheduledFor = scheduledOf(job);
  if (scheduledFor && next > new Date(scheduledFor.getTime() - 2 * HOUR_MS)) {
    throw new ApiError(
      400,
      `The extended deadline must stay at least 2 hours before the scheduled time (latest: ${Scheduling.formatLagos(new Date(scheduledFor.getTime() - 2 * HOUR_MS))}).`,
      'QUOTE_DEADLINE_BEYOND_CAP',
    );
  }
  await fb.db.runTransaction(async (tx: any) => {
    const fresh = (await tx.get(fb.db.collection('jobs').doc(jobId))).data();
    assertRoundOpen(fresh);
    if (fresh.quoteExtended) {
      throw new ApiError(409, 'The quote deadline has already been extended once.', 'QUOTE_ALREADY_EXTENDED');
    }
    tx.update(fb.db.collection('jobs').doc(jobId), {
      quoteDeadline: next, quote_deadline: next, quoteExtended: true, updatedAt: nowTs(),
    });
  });
  const invitesSnap = await fb.db.collection('quoteInvites').where('jobId', '==', jobId).get();
  await Promise.all(invitesSnap.docs
    .filter((d: any) => ['invited', 'quoted'].includes(d.data().status))
    .map((d: any) => notify(d.data().artisanId, {
      type: 'quote_extended',
      message: `The quote deadline for the ${job.trade} job was extended to ${Scheduling.formatLagos(next)}.`,
      jobId, trade: job.trade, dedupeState: next.toISOString(),
    }).catch(() => {})));
  return next;
}

/* ---------------- Cron ---------------- */

/**
 * Expire rounds past deadline + remind clients inside the last 2 hours.
 * Idempotent: expiry is guarded by re-reading quoteStatus in a transaction;
 * reminders dedupe per deadline + quote presence.
 */
async function runQuoteTasks(nowDate: Date = new Date()): Promise<{ expired: number; reminded: number; errors: Array<{ jobId: string; error: string }> }> {
  const snap = await fb.db.collection('jobs').where('quoteStatus', '==', 'open').limit(500).get();
  let expired = 0;
  let reminded = 0;
  const errors: Array<{ jobId: string; error: string }> = [];
  for (const jobDoc of snap.docs) {
    const job = jobDoc.data();
    const jobId = jobDoc.id;
    try {
      const deadline = deadlineOf(job);
      if (!deadline) continue;
      if (deadline <= nowDate) {
        let claimed = false;
        await fb.db.runTransaction(async (tx: any) => {
          const fresh = (await tx.get(jobDoc.ref)).data();
          if (fresh.quoteStatus !== 'open') return;
          const freshDeadline = deadlineOf(fresh);
          if (!freshDeadline || freshDeadline > nowDate) return;
          tx.update(jobDoc.ref, { quoteStatus: 'expired', updatedAt: nowTs() });
          claimed = true;
        });
        if (!claimed) continue;
        const [quotesSnap, invitesSnap] = await Promise.all([
          fb.db.collection('quotes').where('jobId', '==', jobId).get(),
          fb.db.collection('quoteInvites').where('jobId', '==', jobId).get(),
        ]);
        await Promise.all([
          ...quotesSnap.docs.filter((d: any) => d.data().status === 'active')
            .map((d: any) => d.ref.update({ status: 'expired', updatedAt: nowTs() })),
          ...invitesSnap.docs.filter((d: any) => ['invited', 'quoted'].includes(d.data().status))
            .map((d: any) => d.ref.update({ status: 'expired', updatedAt: nowTs() })),
        ]);
        const artisanUids: string[] = [...new Set<string>(invitesSnap.docs
          .filter((d: any) => ['invited', 'quoted'].includes(d.data().status))
          .map((d: any) => d.data().artisanId))];
        await Promise.all([
          notify(job.clientId, {
            type: 'quote_round_expired',
            message: `The quote round for your ${job.trade} job has expired. You can convert it to normal matching or cancel it in the app.`,
            jobId, trade: job.trade, dedupeState: deadline.toISOString(),
          }).catch(() => {}),
          ...artisanUids.map((artisanId) => notify(artisanId, {
            type: 'quote_expired',
            message: `The quote round for the ${job.trade} job expired without a quote being accepted.`,
            jobId, trade: job.trade, dedupeState: deadline.toISOString(),
          }).catch(() => {})),
        ]);
        expired++;
      } else if (deadline.getTime() - nowDate.getTime() <= 2 * HOUR_MS && job.status === 'open') {
        const quotesSnap = await fb.db.collection('quotes').where('jobId', '==', jobId).get();
        const activeCount = quotesSnap.docs.filter((d: any) => d.data().status === 'active').length;
        const result = await notify(job.clientId, {
          type: 'quote_deadline_reminder',
          message: activeCount > 0
            ? `Your ${job.trade} quote round closes ${Scheduling.formatLagos(deadline)} and you have ${activeCount} quote${activeCount === 1 ? '' : 's'} to compare. Accept one before the deadline.`
            : `Your ${job.trade} quote round closes ${Scheduling.formatLagos(deadline)} with no quotes yet. You can extend it once, or convert the job to normal matching.`,
          jobId, trade: job.trade,
          dedupeState: `${deadline.toISOString()}|${activeCount > 0 ? 'with_quotes' : 'no_quotes'}`,
        }).catch(() => ({ status: 'error' }));
        if (result.status !== 'deduped') reminded++;
      }
    } catch (err: any) {
      Logger.error(`Quote cron failed for job ${jobId}: ${err.message}`);
      errors.push({ jobId, error: err.message });
    }
  }
  return { expired, reminded, errors };
}

export {
  quoteInviteLimit,
  parseQuoteRequest,
  inviteForNewJob,
  inviteMore,
  inviteIneligibility,
  quoteView,
  inviteView,
  loadJob,
  assertRoundOpen,
  submitQuote,
  editQuote,
  withdrawQuote,
  listQuotesForClient,
  myQuote,
  inbox,
  acceptQuote,
  closeRound,
  extendRound,
  runQuoteTasks,
  assertNoContactInfo,
  inviteIdFor,
  quoteIdFor,
};
