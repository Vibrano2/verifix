import { fb, DocData } from '../db';
import { ApiError } from '../errors';
import { Logger } from '../logger';
import { toIso, notify } from '../helpers';

/**
 * Trust tiers + badges. Every tier/badge is computed from real records
 * (jobs, ratings, disputes, favorites, arrival/accept timestamps) or from
 * an explicit admin attestation (background check, tier override) — never
 * fabricated. See docs/TRUST_TIERS.md for thresholds and ranking weights.
 *
 * Storage:
 * - artisanProfiles: trustTier (effective, public), trustTierComputed,
 *   trustBadges[] (earned, public-safe {id,label,criteria,...}),
 *   trustStats (snapshot used by admin near-promotion lists),
 *   trustTierSince, trustTierReason, trustComputedAt.
 * - trustRecords/{uid} (private, never returned publicly):
 *   backgroundCheck {checkType, checkedAt, expiresAt, providerNote,
 *     recordedBy, recordedAt, revokedAt, revokedBy, revokeReason},
 *   tierOverride {tier, reason, expiresAt, setBy, setAt},
 *   history[] (tier changes with reason, capped).
 * - trustAuditLog/{auto}: admin attestation/override actions.
 *
 * Recompute triggers: job completion (escrow release), dispute resolution,
 * rating (via MatchingService.recalcReputation), favorite add/remove,
 * verification change, admin actions, and the daily cron
 * (POST /api/cron/trust) which also applies background-check and override
 * expiry. Tiers demote automatically when criteria stop being met.
 */

const now = () => fb.FieldValue.serverTimestamp();
const DAY_MS = 24 * 60 * 60 * 1000;

const TIERS = ['unverified', 'verified', 'trusted', 'top_pro', 'elite'];
const TIER_LABELS: Record<string, string> = {
  unverified: 'Unverified',
  verified: 'Verified',
  trusted: 'Trusted',
  top_pro: 'Top Pro',
  elite: 'Elite',
};
const tierRank = (tier: any): number => Math.max(TIERS.indexOf(tier), 0);

/** Academy badge (services/academy): internal training, never accreditation. */
const ACADEMY_BADGE = {
  id: 'academy_certified',
  label: 'Academy Certified',
  criteria: 'Passed every published core module of the Artiva Academy (Artiva internal training — not an external accreditation or trade licence). The badge lapses if a new core module is published until it is passed.',
};

/** Ranking boost added to the 0..1 matching priority score (documented). */
const TIER_RANKING_BOOST: Record<string, number> = {
  unverified: 0, verified: 0, trusted: 0.03, top_pro: 0.06, elite: 0.10,
};

function envNumber(name: any, fallback: any): any {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/** Thresholds, env-configurable (see docs/TRUST_TIERS.md). */
function thresholds(): DocData {
  return {
    trusted: {
      minCompleted: envNumber('TRUST_TRUSTED_MIN_COMPLETED', 10),
      minRating: envNumber('TRUST_TRUSTED_MIN_RATING', 4.5),
      minReviews: envNumber('TRUST_TRUSTED_MIN_REVIEWS', 5),
      maxDisputeRate: envNumber('TRUST_TRUSTED_MAX_DISPUTE_RATE', 0.10),
      minAccountDays: envNumber('TRUST_TRUSTED_MIN_ACCOUNT_DAYS', 30),
    },
    top_pro: {
      minCompleted: envNumber('TRUST_TOP_PRO_MIN_COMPLETED', 50),
      minRating: envNumber('TRUST_TOP_PRO_MIN_RATING', 4.7),
      minReviews: envNumber('TRUST_TOP_PRO_MIN_REVIEWS', 20),
      maxDisputeRate: envNumber('TRUST_TOP_PRO_MAX_DISPUTE_RATE', 0.05),
      maxResponseMinutes: envNumber('TRUST_TOP_PRO_MAX_RESPONSE_MINUTES', 120),
    },
    elite: {
      minCompleted: envNumber('TRUST_ELITE_MIN_COMPLETED', 150),
      minRating: envNumber('TRUST_ELITE_MIN_RATING', 4.8),
      minReviews: envNumber('TRUST_ELITE_MIN_REVIEWS', 50),
      maxDisputeRate: envNumber('TRUST_ELITE_MAX_DISPUTE_RATE', 0.03),
    },
    badges: {
      fastResponderMaxMinutes: envNumber('TRUST_FAST_RESPONDER_MAX_MINUTES', 60),
      fastResponderMinAccepts: envNumber('TRUST_FAST_RESPONDER_MIN_ACCEPTS', 10),
      favouriteMinFavorites: envNumber('TRUST_FAVOURITE_MIN_FAVORITES', 10),
      favouriteMinRepeatBookings: envNumber('TRUST_FAVOURITE_MIN_REPEAT_BOOKINGS', 5),
      catalogueProMinJobs: envNumber('TRUST_CATALOGUE_PRO_MIN_JOBS', 20),
      catalogueProMinRating: envNumber('TRUST_CATALOGUE_PRO_MIN_RATING', 4.7),
      catalogueProMinReviews: envNumber('TRUST_CATALOGUE_PRO_MIN_REVIEWS', 5),
      highlyRatedMinRating: envNumber('TRUST_HIGHLY_RATED_MIN_RATING', 4.8),
      highlyRatedMinReviews: envNumber('TRUST_HIGHLY_RATED_MIN_REVIEWS', 10),
      onTimeMinRate: envNumber('TRUST_ON_TIME_MIN_RATE', 0.90),
      onTimeMinSamples: envNumber('TRUST_ON_TIME_MIN_SAMPLES', 5),
      onTimeGraceMinutes: envNumber('TRUST_ON_TIME_GRACE_MINUTES', 15),
      backgroundCheckMonths: envNumber('TRUST_BACKGROUND_CHECK_MONTHS', 12),
    },
  };
}

const toDate = (value: any): any => {
  if (!value) return null;
  if (value instanceof Date) return value;
  if (typeof value.toDate === 'function') return value.toDate();
  if (typeof value._seconds === 'number') return new Date(value._seconds * 1000);
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
};

const round = (n: any, places: any = 2): number => {
  const f = 10 ** places;
  return Math.round(Number(n) * f) / f;
};

function median(values: any): any {
  if (!values.length) return null;
  const sorted = [...values].sort((a: any, b: any) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

const isVerifiedProfile = (p: any): boolean => Boolean(p && (p.isVerified || p.verified || p.is_verified));

/** Disputes that count against the artisan (dismissed/withdrawn do not). */
const COUNTED_DISPUTE_STATUSES = new Set([
  'open', 'under_review', 'pending_execution',
  'resolved_release', 'resolved_refund', 'resolved_split',
]);

/**
 * Compute trust stats from real records. Bounded queries; completed jobs
 * are counted from job records (the legacy completed_jobs counter is
 * reported separately and never used for tier decisions).
 */
async function computeStats(uid: any, profile: DocData, nowDate: any = new Date()): Promise<DocData> {
  const [jobsSnap, ratingsSnap, disputesSnap, favoritesSnap, academyModulesSnap, academyProgressSnap] = await Promise.all([
    fb.db.collection('jobs').where('artisanId', '==', uid).limit(2000).get(),
    fb.db.collection('ratings').where('artisanId', '==', uid).limit(2000).get(),
    fb.db.collection('disputes').where('artisanId', '==', uid).limit(1000).get(),
    fb.db.collection('favorites').where('artisanId', '==', uid).limit(1000).get(),
    fb.db.collection('academyModules').limit(500).get(),
    fb.db.collection('academyProgress').doc(uid).get(),
  ]);
  // Academy certification from real passes vs the published core set
  // (same rule as services/academy.certificationState; duplicated here to
  // avoid a require cycle — academy requires trust, not vice versa).
  const academyPassed = (academyProgressSnap.exists
    && academyProgressSnap.data().passedModules) || {};
  const academyCore = academyModulesSnap.docs
    .filter((d: any) => d.data().published === true && d.data().core === true);
  const academyCorePassed = academyCore.filter((d: any) => academyPassed[d.id]?.passedAt);
  const academyCertified = academyCore.length > 0
    && academyCorePassed.length === academyCore.length;
  const jobs = jobsSnap.docs.map((d: any) => ({ id: d.id, ...d.data() }));
  const ratings = ratingsSnap.docs.map((d: any) => d.data())
    .filter((r: any) => Number.isFinite(Number(r.score)) && Number(r.score) >= 1 && Number(r.score) <= 5);
  const jobById = new Map(jobs.map((j: any) => [j.id, j]));

  const completed = jobs.filter((j: any) => j.status === 'completed');
  const isCatalogue = (j: any) => j.mode === 'catalogue' || Boolean(j.catalogueServiceId);
  const catalogueCompleted = completed.filter(isCatalogue);
  const catalogueRatings = ratings.filter((r: any) => {
    const job = jobById.get(r.jobId);
    return job && isCatalogue(job);
  });
  const avg = (rows: any) => (rows.length
    ? rows.reduce((sum: any, r: any) => sum + Number(r.score), 0) / rows.length : null);

  const countedDisputes = disputesSnap.docs
    .filter((d: any) => COUNTED_DISPUTE_STATUSES.has(d.data().status)).length;
  const disputeRate = countedDisputes
    / Math.max(completed.length, countedDisputes, 1);

  // Response: job creation -> artisan acceptance (direct accept and
  // catalogue accept both stamp artisanAcceptedAt; catalogueAcceptedAt is
  // the legacy stamp). Only real timestamp pairs count.
  const responseSamples = [];
  for (const job of jobs) {
    const created = toDate(job.createdAt || job.created_at);
    const accepted = toDate(job.artisanAcceptedAt || job.catalogueAcceptedAt);
    if (created && accepted && accepted > created) {
      responseSamples.push((accepted.getTime() - created.getTime()) / 60000);
    }
  }

  // On-time: scheduled jobs where the artisan recorded an arrival.
  const grace = thresholds().badges.onTimeGraceMinutes * 60000;
  let onTimeSamples = 0;
  let onTimeCount = 0;
  for (const job of jobs) {
    const scheduledFor = toDate(job.scheduledFor || job.scheduled_for);
    const arrivedAt = toDate(job.trackingArrivedAt);
    if (scheduledFor && arrivedAt) {
      onTimeSamples += 1;
      if (arrivedAt.getTime() <= scheduledFor.getTime() + grace) onTimeCount += 1;
    }
  }

  const repeatBookings = completed
    .filter((j: any) => j.rebookedFromJobId || j.recurringPlanId).length;
  const accountSince = toDate(profile.createdAt || profile.created_at || profile.verifiedAt);

  return {
    verified: isVerifiedProfile(profile),
    completed_jobs: completed.length,
    completed_jobs_stored_counter: Number(profile.completed_jobs ?? profile.completedJobs ?? 0) || 0,
    rating: avg(ratings) === null ? null : round(avg(ratings)),
    rating_exact: avg(ratings),
    review_count: ratings.length,
    dispute_count: countedDisputes,
    dispute_rate: round(disputeRate, 4),
    favorites_count: favoritesSnap.size,
    repeat_bookings: repeatBookings,
    catalogue_completed: catalogueCompleted.length,
    catalogue_rating: avg(catalogueRatings) === null ? null : round(avg(catalogueRatings)),
    catalogue_rating_exact: avg(catalogueRatings),
    catalogue_review_count: catalogueRatings.length,
    response_median_minutes: responseSamples.length
      ? Math.round(median(responseSamples)) : null,
    response_samples: responseSamples.length,
    on_time_rate: onTimeSamples ? round(onTimeCount / onTimeSamples, 4) : null,
    on_time_samples: onTimeSamples,
    account_age_days: accountSince
      ? Math.max(0, Math.floor((nowDate.getTime() - accountSince.getTime()) / DAY_MS)) : null,
    member_since: accountSince ? accountSince.toISOString() : null,
    academy_certified: academyCertified,
    academy_core_total: academyCore.length,
    academy_core_passed: academyCorePassed.length,
    academy_certified_at: academyCertified
      ? academyCorePassed.map((d: any) => academyPassed[d.id].passedAt).sort().slice(-1)[0]
      : null,
  };
}

/** Criterion checklist for one tier against stats. */
function tierCriteria(tier: any, stats: any, t: any = thresholds()): any {
  const c = (id: any, label: any, current: any, required: any, met: any, format?: any) => ({
    id, label, current, required, met: Boolean(met), ...(format ? { format } : {}),
  });
  if (tier === 'verified') {
    return [c('id_verified', 'Identity approved by Artiva admin', stats.verified ? 1 : 0, 1, stats.verified)];
  }
  const th = t[tier];
  if (!th) return [];
  const rows = [
    c('id_verified', 'Identity approved by Artiva admin', stats.verified ? 1 : 0, 1, stats.verified),
    c('completed_jobs', 'Completed jobs', stats.completed_jobs, th.minCompleted,
      stats.completed_jobs >= th.minCompleted),
    c('rating', 'Average rating', stats.rating, th.minRating,
      stats.rating_exact !== null && stats.rating_exact >= th.minRating),
    c('reviews', 'Client reviews', stats.review_count, th.minReviews,
      stats.review_count >= th.minReviews),
    c('dispute_rate', 'Dispute rate below limit', stats.dispute_rate, th.maxDisputeRate,
      stats.dispute_rate < th.maxDisputeRate, 'percent_below'),
  ];
  if (tier === 'trusted') {
    rows.push(c('account_age_days', 'Account age (days)', stats.account_age_days, th.minAccountDays,
      stats.account_age_days !== null && stats.account_age_days >= th.minAccountDays));
  }
  if (tier === 'top_pro') {
    rows.push(c('response_median_minutes', 'Median response time (minutes)',
      stats.response_median_minutes, th.maxResponseMinutes,
      stats.response_median_minutes !== null
        && stats.response_median_minutes <= th.maxResponseMinutes, 'at_most'));
  }
  return rows;
}

/** Highest tier whose criteria are all met. */
function evaluateTier(stats: any, t: any = thresholds()): string {
  if (!stats.verified) return 'unverified';
  let tier = 'verified';
  for (const candidate of ['trusted', 'top_pro', 'elite']) {
    if (tierCriteria(candidate, stats, t).every((row: any) => row.met)) tier = candidate;
    else break; // tiers are cumulative; a gap stops promotion
  }
  return tier;
}

function backgroundCheckState(record: any, nowDate: any = new Date()): any {
  const bg = record?.backgroundCheck || null;
  if (!bg || bg.revokedAt) return { active: false, check: bg };
  const expiresAt = toDate(bg.expiresAt);
  return { active: Boolean(expiresAt && expiresAt > nowDate), check: bg, expiresAt };
}

function overrideState(record: any, nowDate: any = new Date()): any {
  const override = record?.tierOverride || null;
  if (!override || !TIERS.includes(override.tier)) return { active: false, override };
  const expiresAt = toDate(override.expiresAt);
  return {
    active: Boolean(expiresAt && expiresAt > nowDate),
    override,
    expiresAt,
  };
}

/**
 * All badges with earned/locked state and the exact criteria text shown to
 * clients. On-Time is omitted entirely until arrival data exists.
 */
function evaluateBadges(stats: any, record: any, nowDate: any = new Date(), t: any = thresholds()): DocData[] {
  const b = t.badges;
  const bg = backgroundCheckState(record, nowDate);
  const badges: DocData[] = [
    {
      id: 'id_verified',
      label: 'ID Verified',
      criteria: 'Identity documents reviewed and approved by an Artiva admin.',
      earned: stats.verified,
      progress: { current: stats.verified ? 1 : 0, required: 1 },
    },
    {
      id: 'background_checked',
      label: 'Background Checked',
      criteria: bg.active
        ? `Background check recorded by Artiva admin${bg.check.checkedAt ? ` on ${String(toIso(bg.check.checkedAt)).slice(0, 10)}` : ''}; valid until ${String(toIso(bg.check.expiresAt)).slice(0, 10)}.`
        : `An Artiva admin records a completed background check (valid ${b.backgroundCheckMonths} months).`,
      earned: bg.active,
      ...(bg.active ? {
        checked_at: toIso(bg.check.checkedAt),
        expires_at: toIso(bg.check.expiresAt),
      } : {}),
      progress: { current: bg.active ? 1 : 0, required: 1 },
    },
    {
      id: 'fast_responder',
      label: 'Fast Responder',
      criteria: `Median job-acceptance time of ${b.fastResponderMaxMinutes} minutes or less across at least ${b.fastResponderMinAccepts} accepted jobs.`,
      earned: stats.response_samples >= b.fastResponderMinAccepts
        && stats.response_median_minutes !== null
        && stats.response_median_minutes <= b.fastResponderMaxMinutes,
      progress: {
        current: stats.response_samples,
        required: b.fastResponderMinAccepts,
        median_minutes: stats.response_median_minutes,
      },
    },
    {
      id: 'client_favourite',
      label: 'Client Favourite',
      criteria: `Saved as a favourite by at least ${b.favouriteMinFavorites} clients, or at least ${b.favouriteMinRepeatBookings} completed repeat bookings.`,
      earned: stats.favorites_count >= b.favouriteMinFavorites
        || stats.repeat_bookings >= b.favouriteMinRepeatBookings,
      progress: {
        favorites: stats.favorites_count,
        favorites_required: b.favouriteMinFavorites,
        repeat_bookings: stats.repeat_bookings,
        repeat_bookings_required: b.favouriteMinRepeatBookings,
      },
    },
    {
      id: 'catalogue_pro',
      label: 'Catalogue Pro',
      criteria: `At least ${b.catalogueProMinJobs} completed fixed-price catalogue jobs with an average rating of ${b.catalogueProMinRating} or higher (at least ${b.catalogueProMinReviews} catalogue reviews).`,
      earned: stats.catalogue_completed >= b.catalogueProMinJobs
        && stats.catalogue_review_count >= b.catalogueProMinReviews
        && stats.catalogue_rating_exact !== null
        && stats.catalogue_rating_exact >= b.catalogueProMinRating,
      progress: {
        current: stats.catalogue_completed,
        required: b.catalogueProMinJobs,
        catalogue_rating: stats.catalogue_rating,
        catalogue_reviews: stats.catalogue_review_count,
      },
    },
    {
      id: 'highly_rated',
      label: 'Highly Rated',
      criteria: `Average rating of ${b.highlyRatedMinRating} or higher across at least ${b.highlyRatedMinReviews} client reviews.`,
      earned: stats.review_count >= b.highlyRatedMinReviews
        && stats.rating_exact !== null
        && stats.rating_exact >= b.highlyRatedMinRating,
      progress: {
        current: stats.review_count,
        required: b.highlyRatedMinReviews,
        rating: stats.rating,
      },
    },
  ];
  badges.push({
    ...ACADEMY_BADGE,
    earned: stats.academy_certified === true,
    ...(stats.academy_certified && stats.academy_certified_at
      ? { earned_at: stats.academy_certified_at } : {}),
    progress: {
      current: stats.academy_core_passed || 0,
      required: stats.academy_core_total || 0,
    },
  });
  if (stats.on_time_samples > 0) {
    badges.push({
      id: 'on_time',
      label: 'On-Time',
      criteria: `Arrived on time for at least ${Math.round(b.onTimeMinRate * 100)}% of scheduled jobs (minimum ${b.onTimeMinSamples} recorded arrivals, ${b.onTimeGraceMinutes}-minute grace).`,
      earned: stats.on_time_samples >= b.onTimeMinSamples
        && stats.on_time_rate !== null
        && stats.on_time_rate >= b.onTimeMinRate,
      progress: {
        current: stats.on_time_samples,
        required: b.onTimeMinSamples,
        on_time_rate: stats.on_time_rate,
      },
    });
  }
  return badges;
}

/** Public-safe earned badges for cards/profiles (no progress, no privates). */
function publicBadges(badges: any): DocData[] {
  return badges.filter((badge: any) => badge.earned).map((badge: any) => ({
    id: badge.id,
    label: badge.label,
    criteria: badge.criteria,
    ...(badge.checked_at ? { checked_at: badge.checked_at } : {}),
    ...(badge.expires_at ? { expires_at: badge.expires_at } : {}),
    ...(badge.earned_at ? { earned_at: badge.earned_at } : {}),
  }));
}

/**
 * Stored public trust fields for a profile doc. Falls back to the verified
 * flag for profiles that predate trust computation (still real data).
 */
function storedTrust(profile: DocData = {}): DocData {
  const verified = isVerifiedProfile(profile);
  let tier = TIERS.includes(profile.trustTier) ? profile.trustTier : null;
  if (!tier) tier = verified ? 'verified' : 'unverified';
  if (!verified && tier !== 'unverified') tier = 'unverified'; // never display above reality
  let badges: DocData[] | null = Array.isArray(profile.trustBadges)
    ? profile.trustBadges.filter((b: any) => b && b.id && b.label)
      .map((b: any) => ({
        id: String(b.id), label: String(b.label), criteria: String(b.criteria || ''),
        ...(b.checked_at ? { checked_at: b.checked_at } : {}),
        ...(b.expires_at ? { expires_at: b.expires_at } : {}),
        ...(b.earned_at ? { earned_at: b.earned_at } : {}),
      }))
    : null;
  if (!badges) {
    badges = verified ? [{
      id: 'id_verified',
      label: 'ID Verified',
      criteria: 'Identity documents reviewed and approved by an Artiva admin.',
    }] : [];
  }
  if (!verified) badges = badges.filter((b: any) => b.id !== 'id_verified');
  // Academy badge shows only while the synced certification flag is true
  // (a new core module lapses it — services/academy.syncCertifications).
  if (profile.academyCertified === true) {
    if (!badges.some((b: any) => b.id === ACADEMY_BADGE.id)) {
      badges.push({
        ...ACADEMY_BADGE,
        ...(profile.academyCertifiedAt ? { earned_at: toIso(profile.academyCertifiedAt) } : {}),
      });
    }
  } else {
    badges = badges.filter((b: any) => b.id !== ACADEMY_BADGE.id);
  }
  return { tier, tier_label: TIER_LABELS[tier], badges };
}

async function loadRecord(uid: any): Promise<DocData> {
  const snap = await fb.db.collection('trustRecords').doc(uid).get();
  return snap.exists ? snap.data() : {};
}

async function audit(uid: any, action: any, actorUid: any, reason: any, details: any = {}): Promise<void> {
  await fb.db.collection('trustAuditLog').add({
    artisanId: uid, action, actorUid: actorUid || null,
    reason: reason || null, details, createdAt: now(),
  }).catch((err: any) => Logger.warn(`Trust audit write failed for ${uid}: ${err.message}`));
}

/**
 * Recompute and persist an artisan's tier + badges. Returns the full trust
 * view (stats, criteria, badges, history). Tier changes are logged to
 * history with the trigger reason and notified in-app.
 */
async function recompute(uid: any, { reason = 'recompute', nowDate = new Date(), notifyArtisan = true }: any = {}): Promise<DocData> {
  const profileRef = fb.db.collection('artisanProfiles').doc(uid);
  const profileSnap = await profileRef.get();
  if (!profileSnap.exists) throw new ApiError(404, 'Artisan not found', 'ARTISAN_NOT_FOUND');
  const profile = profileSnap.data();
  const record = await loadRecord(uid);
  const stats = await computeStats(uid, profile, nowDate);
  const t = thresholds();
  const computedTier = evaluateTier(stats, t);
  const override = overrideState(record, nowDate);
  // An override can raise or lower the displayed tier, but an unverified
  // artisan can never be displayed above Unverified.
  const effectiveTier = !stats.verified
    ? 'unverified'
    : (override.active ? override.override.tier : computedTier);
  const badges = evaluateBadges(stats, record, nowDate, t);
  const earned = publicBadges(badges);

  const previousTier = TIERS.includes(profile.trustTier) ? profile.trustTier : null;
  const tierChanged = previousTier !== null && previousTier !== effectiveTier;
  const changeReason = override.active && effectiveTier !== computedTier
    ? `admin_override:${reason}`
    : reason;

  const { rating_exact, catalogue_rating_exact, ...publicStats } = stats;
  const update: DocData = {
    trustTier: effectiveTier,
    trustTierComputed: computedTier,
    trustBadges: earned,
    trustStats: { ...publicStats, computed_at: nowDate.toISOString() },
    trustComputedAt: now(),
    ...(tierChanged || !profile.trustTierSince
      ? { trustTierSince: now(), trustTierReason: changeReason } : {}),
    updatedAt: now(),
  };
  await profileRef.update(update);

  let history = Array.isArray(record.history) ? record.history : [];
  if (tierChanged || (previousTier === null && effectiveTier !== 'unverified')) {
    history = [...history, {
      from: previousTier, to: effectiveTier, computed_tier: computedTier,
      reason: changeReason, at: nowDate.toISOString(),
    }].slice(-50);
    await fb.db.collection('trustRecords').doc(uid)
      .set({ artisanId: uid, history, updatedAt: now() }, { merge: true });
    Logger.info(`Trust tier ${uid}: ${previousTier || '(none)'} -> ${effectiveTier} (${changeReason})`);
    if (notifyArtisan && tierChanged) {
      const promoted = tierRank(effectiveTier) > tierRank(previousTier);
      await notify(uid, {
        type: 'trust_tier_changed',
        dedupeState: `${previousTier}_to_${effectiveTier}_${nowDate.toISOString().slice(0, 10)}`,
        message: promoted
          ? `Congratulations — you are now a ${TIER_LABELS[effectiveTier]} artisan on Artiva. Keep up the good work.`
          : `Your Artiva trust tier is now ${TIER_LABELS[effectiveTier]}. Open your dashboard to see the criteria and how to move back up.`,
      }).catch(() => {});
    }
  }

  const nextTier = TIERS[tierRank(effectiveTier) + 1] || null;
  return {
    artisan_id: uid,
    tier: effectiveTier,
    tier_label: TIER_LABELS[effectiveTier],
    tier_rank: tierRank(effectiveTier),
    computed_tier: computedTier,
    computed_tier_label: TIER_LABELS[computedTier],
    override_active: override.active,
    tier_since: tierChanged ? nowDate.toISOString() : toIso(profile.trustTierSince),
    stats: publicStats,
    badges,
    earned_badges: earned,
    current_tier_criteria: effectiveTier === 'unverified'
      ? tierCriteria('verified', stats, t)
      : tierCriteria(effectiveTier, stats, t),
    next_tier: nextTier && nextTier !== 'unverified'
      ? {
        tier: nextTier,
        label: TIER_LABELS[nextTier],
        criteria: tierCriteria(nextTier, stats, t),
      }
      : null,
    history,
    thresholds: t,
  };
}

/** Fire-and-forget recompute for event hooks; never breaks the caller. */
async function recomputeQuietly(uid: any, reason: any): Promise<any> {
  if (!uid) return null;
  try {
    return await recompute(uid, { reason });
  } catch (err: any) {
    Logger.warn(`Trust recompute failed for ${uid} (${reason}): ${err.message}`);
    return null;
  }
}

/** Daily cron: recompute every artisan (applies expiry + demotion). */
async function recomputeAll({ limit = 1000, nowDate = new Date() }: any = {}): Promise<DocData> {
  const snap = await fb.db.collection('artisanProfiles').limit(limit).get();
  let processed = 0;
  let changed = 0;
  const errors = [];
  for (const doc of snap.docs) {
    const before = doc.data().trustTier || null;
    try {
      // eslint-disable-next-line no-await-in-loop
      const result = await recompute(doc.id, { reason: 'daily_cron', nowDate });
      processed += 1;
      if (before && before !== result.tier) changed += 1;
    } catch (err: any) {
      errors.push({ artisan_id: doc.id, error: err.message });
    }
  }
  Logger.info(`Trust daily recompute: ${processed} artisans, ${changed} tier changes, ${errors.length} errors`);
  return { processed, changed, errors, truncated: snap.size >= limit };
}

/* ---------------- Admin attestations ---------------- */

async function requireArtisan(uid: any): Promise<DocData> {
  const snap = await fb.db.collection('artisanProfiles').doc(uid).get();
  if (!snap.exists) throw new ApiError(404, 'Artisan not found', 'ARTISAN_NOT_FOUND');
  return snap.data();
}

/**
 * Record a background check attestation. This is an admin attestation
 * only — there is no provider integration, and public copy says so.
 */
async function grantBackgroundCheck(uid: any, body: any = {}, actorUid: any, nowDate: any = new Date()): Promise<DocData> {
  await requireArtisan(uid);
  const checkType = String(body.check_type || body.checkType || '').trim().slice(0, 120);
  if (!checkType) {
    throw new ApiError(400, 'check_type is required (e.g. "NIN + guarantor + address visit").', 'CHECK_TYPE_REQUIRED');
  }
  const providerNote = String(body.provider_note || body.providerNote || '').trim().slice(0, 1000);
  const checkedAt = toDate(body.checked_at || body.checkedAt) || nowDate;
  if (checkedAt > nowDate) throw new ApiError(400, 'checked_at cannot be in the future.', 'INVALID_CHECKED_AT');
  const months = Number(body.expiry_months ?? body.expiryMonths
    ?? thresholds().badges.backgroundCheckMonths);
  if (!Number.isFinite(months) || months < 1 || months > 60) {
    throw new ApiError(400, 'expiry_months must be between 1 and 60.', 'INVALID_EXPIRY');
  }
  const expiresAt = new Date(checkedAt);
  expiresAt.setMonth(expiresAt.getMonth() + months);
  const backgroundCheck = {
    checkType,
    checkedAt: checkedAt.toISOString(),
    expiresAt: expiresAt.toISOString(),
    providerNote,
    recordedBy: actorUid,
    recordedAt: nowDate.toISOString(),
    revokedAt: null,
    revokedBy: null,
    revokeReason: null,
  };
  await fb.db.collection('trustRecords').doc(uid)
    .set({ artisanId: uid, backgroundCheck, updatedAt: now() }, { merge: true });
  await audit(uid, 'background_check_granted', actorUid, providerNote || null, {
    check_type: checkType, checked_at: backgroundCheck.checkedAt, expires_at: backgroundCheck.expiresAt,
  });
  const trust = await recompute(uid, { reason: 'background_check_granted', nowDate });
  return { background_check: adminBackgroundCheckView(backgroundCheck, nowDate), trust };
}

async function revokeBackgroundCheck(uid: any, body: any = {}, actorUid: any, nowDate: any = new Date()): Promise<DocData> {
  await requireArtisan(uid);
  const record = await loadRecord(uid);
  const bg = record.backgroundCheck;
  if (!bg || bg.revokedAt) {
    throw new ApiError(409, 'No active background check to revoke.', 'NO_BACKGROUND_CHECK');
  }
  const reason = String(body.reason || '').trim().slice(0, 500);
  if (!reason) throw new ApiError(400, 'A reason is required to revoke a background check.', 'REASON_REQUIRED');
  const backgroundCheck = {
    ...bg, revokedAt: nowDate.toISOString(), revokedBy: actorUid, revokeReason: reason,
  };
  await fb.db.collection('trustRecords').doc(uid)
    .set({ artisanId: uid, backgroundCheck, updatedAt: now() }, { merge: true });
  await audit(uid, 'background_check_revoked', actorUid, reason, {});
  const trust = await recompute(uid, { reason: 'background_check_revoked', nowDate });
  return { background_check: adminBackgroundCheckView(backgroundCheck, nowDate), trust };
}

/** Manual tier override with reason + expiry (internal detail, audit-logged). */
async function setTierOverride(uid: any, body: any = {}, actorUid: any, nowDate: any = new Date()): Promise<DocData> {
  const profile = await requireArtisan(uid);
  const tier = String(body.tier || '').trim();
  if (!TIERS.includes(tier) || tier === 'unverified') {
    throw new ApiError(400, `tier must be one of: ${TIERS.slice(1).join(', ')}`, 'INVALID_TIER');
  }
  if (!isVerifiedProfile(profile)) {
    throw new ApiError(409, 'An unverified artisan cannot be given a trust tier override. Approve verification first.', 'ARTISAN_NOT_VERIFIED');
  }
  const reason = String(body.reason || '').trim().slice(0, 500);
  if (!reason) throw new ApiError(400, 'A reason is required for a tier override.', 'REASON_REQUIRED');
  let expiresAt = toDate(body.expires_at || body.expiresAt);
  if (!expiresAt) {
    const days = Number(body.duration_days ?? body.durationDays ?? 90);
    if (!Number.isFinite(days) || days < 1 || days > 730) {
      throw new ApiError(400, 'duration_days must be between 1 and 730.', 'INVALID_EXPIRY');
    }
    expiresAt = new Date(nowDate.getTime() + days * DAY_MS);
  }
  if (expiresAt <= nowDate) throw new ApiError(400, 'expires_at must be in the future.', 'INVALID_EXPIRY');
  const tierOverride = {
    tier, reason, expiresAt: expiresAt.toISOString(),
    setBy: actorUid, setAt: nowDate.toISOString(),
  };
  await fb.db.collection('trustRecords').doc(uid)
    .set({ artisanId: uid, tierOverride, updatedAt: now() }, { merge: true });
  await audit(uid, 'tier_override_set', actorUid, reason, {
    tier, expires_at: tierOverride.expiresAt,
  });
  const trust = await recompute(uid, { reason: 'tier_override_set', nowDate });
  return { tier_override: adminOverrideView(tierOverride, nowDate), trust };
}

async function clearTierOverride(uid: any, body: any = {}, actorUid: any, nowDate: any = new Date()): Promise<DocData> {
  await requireArtisan(uid);
  const record = await loadRecord(uid);
  if (!record.tierOverride) {
    throw new ApiError(409, 'No tier override to clear.', 'NO_TIER_OVERRIDE');
  }
  const reason = String(body.reason || '').trim().slice(0, 500);
  await fb.db.collection('trustRecords').doc(uid)
    .set({ artisanId: uid, tierOverride: null, updatedAt: now() }, { merge: true });
  await audit(uid, 'tier_override_cleared', actorUid, reason || null, {
    previous_tier: record.tierOverride.tier,
  });
  const trust = await recompute(uid, { reason: 'tier_override_cleared', nowDate });
  return { tier_override: null, trust };
}

function adminBackgroundCheckView(bg: any, nowDate: any = new Date()): DocData | null {
  if (!bg) return null;
  const state = backgroundCheckState({ backgroundCheck: bg }, nowDate);
  return {
    check_type: bg.checkType || null,
    checked_at: toIso(bg.checkedAt),
    expires_at: toIso(bg.expiresAt),
    provider_note: bg.providerNote || '',
    recorded_by: bg.recordedBy || null,
    recorded_at: toIso(bg.recordedAt),
    revoked_at: toIso(bg.revokedAt),
    revoked_by: bg.revokedBy || null,
    revoke_reason: bg.revokeReason || null,
    active: state.active,
    expired: !bg.revokedAt && !state.active,
  };
}

function adminOverrideView(override: any, nowDate: any = new Date()): DocData | null {
  if (!override) return null;
  const state = overrideState({ tierOverride: override }, nowDate);
  return {
    tier: override.tier,
    tier_label: TIER_LABELS[override.tier] || override.tier,
    reason: override.reason || '',
    expires_at: toIso(override.expiresAt),
    set_by: override.setBy || null,
    set_at: toIso(override.setAt),
    active: state.active,
    expired: !state.active,
  };
}

/** Own view: no provider note, no override reason (internal admin detail). */
function ownAttestationView(record: any, nowDate: any = new Date()): DocData {
  const bg = record?.backgroundCheck || null;
  const bgState = backgroundCheckState(record, nowDate);
  return {
    background_check: bg && !bg.revokedAt ? {
      check_type: bg.checkType || null,
      checked_at: toIso(bg.checkedAt),
      expires_at: toIso(bg.expiresAt),
      active: bgState.active,
      note: 'Recorded by an Artiva admin after a completed check.',
    } : null,
  };
}

/* ---------------- Admin overview / near lists ---------------- */

function gapsForNextTier(stats: any, computedTier: any, t: any = thresholds()): any {
  const next = TIERS[tierRank(computedTier) + 1];
  if (!next || next === 'unverified') return null;
  const criteria = tierCriteria(next, stats, t);
  return { next_tier: next, criteria, unmet: criteria.filter((row: any) => !row.met) };
}

/** "Near" = every unmet criterion for the next tier is within a small margin. */
function isNearPromotion(stats: any, computedTier: any, t: any = thresholds()): any {
  const gaps = gapsForNextTier(stats, computedTier, t);
  if (!gaps || !gaps.unmet.length) return null;
  const margins: Record<string, (row: any) => boolean> = {
    completed_jobs: (row: any) => row.required - row.current <= Math.max(2, Math.ceil(row.required * 0.2)),
    rating: (row: any) => row.current !== null && row.required - row.current <= 0.2,
    reviews: (row: any) => row.required - row.current <= 2,
    dispute_rate: (row: any) => row.current - row.required <= 0.02,
    account_age_days: (row: any) => row.current !== null && row.required - row.current <= 7,
    response_median_minutes: (row: any) => row.current !== null && row.current - row.required <= 30,
    id_verified: () => false,
  };
  const near = gaps.unmet.every((row: any) => (margins[row.id] ? margins[row.id](row) : false));
  return near ? gaps : null;
}

/** Thin margins on the current tier, expiring override/background check. */
function demotionRisks(stats: any, computedTier: any, record: any, nowDate: any = new Date(), t: any = thresholds()): string[] {
  const risks = [];
  if (tierRank(computedTier) >= tierRank('trusted')) {
    for (const row of tierCriteria(computedTier, stats, t)) {
      if (!row.met) continue;
      if (row.id === 'rating' && row.current - row.required <= 0.05) {
        risks.push(`Rating ${row.current} is within 0.05 of the ${TIER_LABELS[computedTier]} minimum ${row.required}.`);
      }
      if (row.id === 'dispute_rate' && row.required - row.current <= 0.01) {
        risks.push(`Dispute rate ${(row.current * 100).toFixed(1)}% is within 1 point of the ${TIER_LABELS[computedTier]} limit ${(row.required * 100).toFixed(0)}%.`);
      }
      if (row.id === 'response_median_minutes' && row.required - row.current <= 15) {
        risks.push(`Median response ${row.current} mins is within 15 mins of the ${TIER_LABELS[computedTier]} limit ${row.required}.`);
      }
    }
  }
  const override = overrideState(record, nowDate);
  if (override.active && override.expiresAt.getTime() - nowDate.getTime() <= 14 * DAY_MS) {
    risks.push(`Tier override (${TIER_LABELS[override.override.tier]}) expires ${override.expiresAt.toISOString().slice(0, 10)}.`);
  }
  if (override.override && !override.active) {
    risks.push('Tier override has expired; computed tier applies.');
  }
  const bg = backgroundCheckState(record, nowDate);
  if (bg.active && bg.expiresAt.getTime() - nowDate.getTime() <= 30 * DAY_MS) {
    risks.push(`Background check expires ${bg.expiresAt.toISOString().slice(0, 10)}.`);
  }
  return risks;
}

async function adminOverview({ tier, search, limit }: any = {}, nowDate: any = new Date()): Promise<DocData> {
  const snap = await fb.db.collection('artisanProfiles').limit(1000).get();
  const recordsSnap = await fb.db.collection('trustRecords').limit(1000).get();
  const records: Map<any, any> = new Map(recordsSnap.docs.map((d: any) => [d.id, d.data()]));
  const t = thresholds();
  const distribution = Object.fromEntries(TIERS.map((name: any) => [name, 0]));
  const badgeCounts: Record<string, number> = {};
  const rows = [];
  const nearPromotion = [];
  const nearDemotion = [];

  for (const doc of snap.docs) {
    const p = doc.data();
    const stored = storedTrust(p);
    distribution[stored.tier] += 1;
    for (const badge of stored.badges) {
      badgeCounts[badge.id] = (badgeCounts[badge.id] || 0) + 1;
    }
    const record = records.get(doc.id) || {};
    const stats = p.trustStats || null;
    const computedTier = TIERS.includes(p.trustTierComputed)
      ? p.trustTierComputed : stored.tier;
    const row = {
      artisan_id: doc.id,
      name: p.name || [p.first_name, p.last_name].filter(Boolean).join(' ') || 'Artisan',
      trade: p.trade || '',
      verified: isVerifiedProfile(p),
      tier: stored.tier,
      tier_label: stored.tier_label,
      computed_tier: computedTier,
      badges: stored.badges.map((b: any) => b.id),
      stats,
      trust_computed_at: toIso(p.trustComputedAt),
      background_check: adminBackgroundCheckView(record.backgroundCheck, nowDate),
      tier_override: adminOverrideView(record.tierOverride, nowDate),
    };
    rows.push(row);
    if (stats) {
      const statsForEval = {
        ...stats,
        rating_exact: stats.rating,
        catalogue_rating_exact: stats.catalogue_rating,
      };
      const near = isNearPromotion(statsForEval, computedTier, t);
      if (near) {
        nearPromotion.push({
          ...row,
          next_tier: near.next_tier,
          next_tier_label: TIER_LABELS[near.next_tier],
          unmet: near.unmet,
        });
      }
      const risks = demotionRisks(statsForEval, computedTier, record, nowDate, t);
      if (risks.length) nearDemotion.push({ ...row, risks });
    }
  }

  let filtered = rows;
  if (tier && TIERS.includes(tier)) filtered = filtered.filter((r: any) => r.tier === tier);
  if (search) {
    const q = String(search).trim().toLowerCase();
    filtered = filtered.filter((r: any) => [r.name, r.trade, r.artisan_id]
      .some((v: any) => String(v || '').toLowerCase().includes(q)));
  }
  filtered.sort((a: any, b: any) => tierRank(b.tier) - tierRank(a.tier)
    || (b.stats?.completed_jobs || 0) - (a.stats?.completed_jobs || 0)
    || a.name.localeCompare(b.name));
  const lim = Math.min(Math.max(Number(limit) || 100, 1), 500);

  return {
    distribution,
    distribution_labels: TIERS.map((name: any) => ({
      tier: name, label: TIER_LABELS[name], count: distribution[name],
    })),
    badge_counts: badgeCounts,
    total_artisans: rows.length,
    artisans: filtered.slice(0, lim),
    artisans_total: filtered.length,
    near_promotion: nearPromotion.slice(0, 50),
    near_demotion: nearDemotion.slice(0, 50),
    thresholds: t,
    ranking_boost: TIER_RANKING_BOOST,
  };
}

async function adminDetail(uid: any, nowDate: any = new Date()): Promise<DocData> {
  const profile = await requireArtisan(uid);
  const record = await loadRecord(uid);
  const trust = await recompute(uid, { reason: 'admin_view', nowDate, notifyArtisan: false });
  const auditSnap = await fb.db.collection('trustAuditLog')
    .where('artisanId', '==', uid).limit(100).get();
  const auditLog = auditSnap.docs.map((d: any) => {
    const a = d.data();
    return {
      id: d.id, action: a.action, actor_uid: a.actorUid || null,
      reason: a.reason || null, details: a.details || {},
      created_at: toIso(a.createdAt),
    };
  }).sort((a: any, b: any) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
  return {
    artisan_id: uid,
    name: profile.name || [profile.first_name, profile.last_name].filter(Boolean).join(' ') || 'Artisan',
    trade: profile.trade || '',
    verified: isVerifiedProfile(profile),
    trust,
    background_check: adminBackgroundCheckView(record.backgroundCheck, nowDate),
    tier_override: adminOverrideView(record.tierOverride, nowDate),
    audit_log: auditLog,
  };
}

export {
  ACADEMY_BADGE,
  TIERS,
  TIER_LABELS,
  TIER_RANKING_BOOST,
  tierRank,
  thresholds,
  computeStats,
  tierCriteria,
  evaluateTier,
  evaluateBadges,
  publicBadges,
  storedTrust,
  recompute,
  recomputeQuietly,
  recomputeAll,
  grantBackgroundCheck,
  revokeBackgroundCheck,
  setTierOverride,
  clearTierOverride,
  ownAttestationView,
  loadRecord,
  adminOverview,
  adminDetail,
  isNearPromotion,
  demotionRisks,
};
