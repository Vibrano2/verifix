import * as crypto from 'crypto';
import { fb, DocData } from '../db';
import { ApiError } from '../errors';
import { Logger } from '../logger';
import { toIso, notify } from '../helpers';
import * as Scheduling from './scheduling';
import * as Trust from './trust';

/** Ported from Artiva backend/src/services/academy.js (contract preserved). */

/**
 * Academy badge (Artiva trust.js ACADEMY_BADGE): internal training, never
 * accreditation. Defined here because the ported trust service does not
 * export it yet; syncCertificationFor writes it into profile.trustBadges
 * (storedTrust renders stored badges) and the academyCertified snapshot.
 * Integration hook: trust.evaluateBadges must preserve/derive this badge
 * or a trust recompute will overwrite trustBadges without it.
 */
const ACADEMY_BADGE = {
  id: 'academy_certified',
  label: 'Academy Certified',
  criteria: 'Passed every published core module of the Artiva Academy (Artiva internal training — not an external accreditation or trade licence). The badge lapses if a new core module is published until it is passed.',
};

/**
 * Artisan Academy + onboarding checklist. See docs/ACADEMY.md.
 *
 * Storage (backend-only; Firestore rules deny client access):
 * - academyModules/{id}        module with embedded lessons[] (admin CRUD).
 *                               `core:true` + `published:true` modules are
 *                               the certification set.
 * - academyQuizQuestions/{id}  multiple-choice questions. `correctIndex`
 *                               lives ONLY here and in admin responses —
 *                               artisan views are built field-by-field and
 *                               never include it (or any explanation).
 * - academyProgress/{uid}      own progress: completedLessons
 *                               {moduleId:[lessonId]}, passedModules
 *                               {moduleId:{passedAt,scorePercent,attemptId}},
 *                               enrolledAt / lastActivityAt.
 * - academyAttempts/{id}       every graded attempt (answers as chosen
 *                               indices, score, pass/fail). Server-graded.
 * - artisanProfiles: academyCertified / academyCertifiedAt /
 *   academyCorePassed / academyCoreTotal snapshot, kept in sync here so
 *   cards/public profiles (storedTrust) show or hide the badge honestly.
 *
 * Certification is computed, never attested: certified iff at least one
 * core module is published AND every published core module is passed.
 * Publishing a new core module therefore lapses the badge until the
 * artisan passes it (syncCertifications sweeps profiles + notifies).
 * There is no time expiry and no external accreditation — the badge and
 * certificate say "Artiva Academy" internal training, nothing more.
 */

const now = () => fb.FieldValue.serverTimestamp();
const CATEGORIES = ['safety', 'quality', 'money', 'growth', 'trust', 'general'];
const MAX_LESSONS = 30;
const MAX_QUESTIONS = 50;

const envInt = (name: any, fallback: any, min: any, max: any) => {
  const n = Number(process.env[name]);
  return Number.isInteger(n) && n >= min && n <= max ? n : fallback;
};
const retakeCooldownMinutes = () => envInt('ACADEMY_RETAKE_COOLDOWN_MINUTES', 30, 0, 10080);
const maxAttemptsPerDay = () => envInt('ACADEMY_MAX_ATTEMPTS_PER_DAY', 5, 1, 50);

const cleanText = (value: any, max: any) => String(value ?? '').trim().slice(0, max);
const toDate = (value: any) => {
  if (!value) return null;
  if (value instanceof Date) return value;
  if (typeof value.toDate === 'function') return value.toDate();
  if (typeof value._seconds === 'number') return new Date(value._seconds * 1000);
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
};
const slugify = (value: any) => cleanText(value, 80).toLowerCase()
  .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
const isVerified = (p: any) => Boolean(p && (p.isVerified || p.verified || p.is_verified));
const profileName = (p: any = {}) => p.name
  || [p.first_name || p.firstName, p.last_name || p.lastName].filter(Boolean).join(' ')
  || 'Artisan';

/* ---------------- Onboarding checklist (real state only) ---------------- */

function profileCompleteness(profile: any = {}) {
  const services = Array.isArray(profile.services) && profile.services.length
    ? profile.services
    : (Array.isArray(profile.skills) ? profile.skills : []);
  const location = profile.location_details || profile.location || profile.city || '';
  const fields = {
    name: Boolean(cleanText(profileName(profile) === 'Artisan' ? '' : profileName(profile), 120)),
    trade: Boolean(cleanText(profile.trade, 80)),
    location: Boolean(cleanText(typeof location === 'string' ? location : location?.city, 200)),
    services: services.length > 0,
    bio: Boolean(cleanText(profile.bio || profile.tagline, 2000)),
  };
  const missing = Object.entries(fields).filter(([, ok]) => !ok).map(([k]) => k);
  return { complete: missing.length === 0, fields, missing };
}

/**
 * Checklist computed from real records — profile doc, private record
 * (bank/availability presence only, never the values), catalogue opt-in
 * decision, public-profile state, completed job records and stored trust
 * tier. Nothing is inferred from counters that could drift.
 */
async function getChecklist(uid: any) {
  const [profileSnap, privateSnap, jobsSnap] = await Promise.all([
    fb.db.collection('artisanProfiles').doc(uid).get(),
    fb.db.collection('privateArtisans').doc(uid).get(),
    fb.db.collection('jobs').where('artisanId', '==', uid).limit(500).get(),
  ]);
  if (!profileSnap.exists) {
    throw new ApiError(404, 'Artisan profile not found', 'ARTISAN_NOT_FOUND');
  }
  const profile = profileSnap.data();
  const priv = privateSnap.exists ? privateSnap.data() : {};
  const completeness = profileCompleteness(profile);
  const verified = isVerified(profile);
  const bank = priv.bankDetails || {};
  const bankRegistered = Boolean(bank.accountNumber && bank.bankCode);
  const availability = await Scheduling.getAvailability(uid).catch(() => ({ configured: false }));
  const catalogueDecided = typeof profile.catalogueOptIn === 'boolean';
  const publicLive = verified && profile.publicProfileOptOut !== true
    && Boolean(cleanText(profile.publicSlug, 80));
  const completedJobs = jobsSnap.docs.filter((d: any) => d.data().status === 'completed').length;
  const trust = Trust.storedTrust(profile);

  const item = (id: any, label: any, complete: any, detail: any, screen: any, path: any, actionLabel: any) => ({
    id, label, complete: Boolean(complete), detail,
    deep_link: { screen, path, label: actionLabel },
  });
  const items = [
    item('profile_complete', 'Profile complete', completeness.complete,
      completeness.complete
        ? 'Name, trade, location, services and bio are on your profile.'
        : `Still missing: ${completeness.missing.join(', ')}.`,
      'artisan_public_profile', '/my-public-profile', 'Edit profile'),
    item('id_verified', 'ID verified', verified,
      verified
        ? 'Identity documents reviewed and approved by an Artiva admin.'
        : 'Your identity documents have not been approved yet.',
      'artisan_pending', null, 'Verification status'),
    item('bank_details', 'Bank details for payouts', bankRegistered,
      bankRegistered
        ? (bank.bankVerified
          ? 'Payout bank account registered and name-checked.'
          : 'Payout bank account registered (name check pending).')
        : 'No payout bank account registered — escrow cannot pay out to you yet.',
      'artisan_academy', '/academy', 'Add bank details'),
    item('availability_set', 'Availability set', availability.configured,
      availability.configured
        ? 'Weekly availability schedule is set.'
        : 'No weekly schedule set — you look available at all times.',
      'artisan_dash', null, 'Set availability'),
    item('catalogue_decision', 'Fixed-price catalogue decision', catalogueDecided,
      catalogueDecided
        ? (profile.catalogueOptIn
          ? 'Opted in to fixed-price catalogue bookings.'
          : 'Opted out of fixed-price catalogue bookings (you can change this).')
        : 'Decide whether to accept fixed-price catalogue bookings.',
      'artisan_catalogue', null, 'Catalogue settings'),
    item('public_profile', 'Public profile live', publicLive,
      publicLive
        ? `Your public profile is live at /artisan/${profile.publicSlug}.`
        : (!verified
          ? 'Public profiles go live after ID verification.'
          : (profile.publicProfileOptOut === true
            ? 'You have opted out of the public profile.'
            : 'Open your public profile once to create your shareable link.')),
      'artisan_public_profile', '/my-public-profile', 'Public profile'),
    item('first_job_completed', 'First job completed', completedJobs >= 1,
      completedJobs >= 1
        ? `${completedJobs} completed job${completedJobs === 1 ? '' : 's'} on Artiva.`
        : 'Complete your first job to start building your record.',
      'artisan_dash', null, 'Go to dashboard'),
    item('trust_tier', 'Trust tier earned', trust.tier !== 'unverified',
      trust.tier !== 'unverified'
        ? `Current trust tier: ${trust.tier_label}.`
        : 'Trust tiers start at Verified once your ID is approved.',
      'artisan_dash', null, 'See trust progress'),
  ];
  const completed = items.filter((i: any) => i.complete).length;
  return {
    artisan_id: uid,
    items,
    completed,
    total: items.length,
    progress_percent: Math.round((completed / items.length) * 100),
    profile_fields: completeness.fields,
    trust_tier: trust.tier,
    trust_tier_label: trust.tier_label,
  };
}

/* ---------------- Modules / lessons / questions ---------------- */

function lessonView(lesson: any, { admin = false }: any = {}) {
  return {
    id: lesson.id,
    title: lesson.title,
    order: Number(lesson.order) || 0,
    body: lesson.body || '',
    video_url: lesson.videoUrl || null,
    estimated_minutes: Number(lesson.estimatedMinutes) || 0,
    ...(admin ? { published: lesson.published !== false } : {}),
  };
}

function moduleView(id: any, m: any, { admin = false }: any = {}) {
  const lessons = (Array.isArray(m.lessons) ? m.lessons : [])
    .filter((l: any) => admin || l.published !== false)
    .slice()
    .sort((a: any, b: any) => (Number(a.order) || 0) - (Number(b.order) || 0)
      || String(a.title).localeCompare(String(b.title)));
  const lessonMinutes = lessons.reduce((sum: any, l: any) => sum + (Number(l.estimatedMinutes) || 0), 0);
  return {
    id,
    slug: m.slug || id,
    title: m.title,
    category: m.category || 'general',
    description: m.description || '',
    core: m.core === true,
    order: Number(m.order) || 0,
    pass_mark: Number(m.passMark) || 70,
    estimated_minutes: Number(m.estimatedMinutes) || lessonMinutes,
    ...(admin ? { published: m.published === true } : {}),
    lessons: lessons.map((l: any) => lessonView(l, { admin })),
    created_at: toIso(m.createdAt),
    updated_at: toIso(m.updatedAt),
  };
}

/** Artisan-safe question shape: no correctIndex, no explanation, ever. */
function questionView(id: any, q: any, { admin = false }: any = {}) {
  return {
    id,
    module_id: q.moduleId,
    prompt: q.prompt,
    options: Array.isArray(q.options) ? q.options : [],
    order: Number(q.order) || 0,
    ...(admin ? {
      correct_index: Number(q.correctIndex),
      explanation: q.explanation || '',
      published: q.published !== false,
    } : {}),
  };
}

async function loadModules({ publishedOnly = false }: any = {}) {
  const snap = await fb.db.collection('academyModules').limit(500).get();
  return snap.docs
    .map((d: any) => ({ id: d.id, data: d.data() }))
    .filter(({ data }: any) => !publishedOnly || data.published === true)
    .sort((a: any, b: any) => (Number(a.data.order) || 0) - (Number(b.data.order) || 0)
      || String(a.data.title || '').localeCompare(String(b.data.title || '')));
}

async function loadQuestions(moduleId: any = null) {
  const query = moduleId
    ? fb.db.collection('academyQuizQuestions').where('moduleId', '==', moduleId).limit(500)
    : fb.db.collection('academyQuizQuestions').limit(2000);
  const snap = await query.get();
  return snap.docs
    .map((d: any) => ({ id: d.id, data: d.data() }))
    .sort((a: any, b: any) => (Number(a.data.order) || 0) - (Number(b.data.order) || 0)
      || a.id.localeCompare(b.id));
}

async function loadProgress(uid: any) {
  const snap = await fb.db.collection('academyProgress').doc(uid).get();
  return snap.exists ? snap.data() : {};
}

const passedMap = (progress: any) => (
  progress && typeof progress.passedModules === 'object' && progress.passedModules
    ? progress.passedModules : {}
);
const completedLessonsMap = (progress: any) => (
  progress && typeof progress.completedLessons === 'object' && progress.completedLessons
    ? progress.completedLessons : {}
);

/** Certification from the current published core set + real passes. */
function certificationState(modules: any, progress: any) {
  const core = modules.filter(({ data }: any) => data.published === true && data.core === true);
  const passed = passedMap(progress);
  const passedCore = core.filter(({ id }: any) => passed[id]?.passedAt);
  const certified = core.length > 0 && passedCore.length === core.length;
  const certifiedAt = certified
    ? passedCore.map(({ id }: any) => passed[id].passedAt).sort().slice(-1)[0]
    : null;
  return {
    certified,
    core_total: core.length,
    core_passed: passedCore.length,
    certified_at: certifiedAt,
    remaining_core_module_ids: core.filter(({ id }: any) => !passed[id]?.passedAt).map(({ id }: any) => id),
  };
}

async function requireArtisan(uid: any) {
  const snap = await fb.db.collection('artisanProfiles').doc(uid).get();
  if (!snap.exists) throw new ApiError(404, 'Artisan profile not found', 'ARTISAN_NOT_FOUND');
  return snap.data();
}

/**
 * Keep the profile snapshot + trust badge in sync with computed
 * certification. Returns {certified, changed}. Notifies on award/lapse.
 */
async function syncCertificationFor(uid: any, { modules = null, notifyArtisan = true }: any = {}): Promise<DocData> {
  const [profileSnap, progress, mods] = await Promise.all([
    fb.db.collection('artisanProfiles').doc(uid).get(),
    loadProgress(uid),
    modules ? Promise.resolve(modules) : loadModules(),
  ]);
  if (!profileSnap.exists) return { certified: false, changed: false };
  const profile = profileSnap.data();
  const state = certificationState(mods, progress);
  const was = profile.academyCertified === true;
  const badges = (Array.isArray(profile.trustBadges) ? profile.trustBadges : [])
    .filter((b: any) => b && b.id !== ACADEMY_BADGE.id);
  if (state.certified) {
    badges.push({
      ...ACADEMY_BADGE,
      ...(state.certified_at ? { earned_at: state.certified_at } : {}),
    });
  }
  const changed = was !== state.certified
    || Number(profile.academyCorePassed ?? -1) !== state.core_passed
    || Number(profile.academyCoreTotal ?? -1) !== state.core_total;
  if (changed) {
    await fb.db.collection('artisanProfiles').doc(uid).update({
      academyCertified: state.certified,
      academyCertifiedAt: state.certified ? state.certified_at : null,
      academyCorePassed: state.core_passed,
      academyCoreTotal: state.core_total,
      trustBadges: badges,
      updatedAt: now(),
    });
    if (notifyArtisan && was !== state.certified) {
      await notify(uid, {
        type: state.certified ? 'academy_certified' : 'academy_badge_lapsed',
        dedupeState: `${state.certified ? 'certified' : 'lapsed'}_${state.core_passed}_of_${state.core_total}`,
        message: state.certified
          ? 'Congratulations — you passed every core Artiva Academy module and earned the Academy Certified badge.'
          : 'A new core Artiva Academy module was published, so your Academy Certified badge is paused until you pass it. Open the Academy to continue.',
      }).catch(() => {});
    }
  }
  return { ...state, changed, was_certified: was };
}

/** Sweep every artisan after the core set changes (publish/unpublish/core/delete/seed). */
async function syncCertifications({ limit = 2000 }: any = {}) {
  const [modules, profilesSnap] = await Promise.all([
    loadModules(),
    fb.db.collection('artisanProfiles').limit(limit).get(),
  ]);
  let awarded = 0; let lapsed = 0; let changed = 0;
  for (const doc of profilesSnap.docs) {
    // eslint-disable-next-line no-await-in-loop
    const result = await syncCertificationFor(doc.id, { modules });
    if (result.changed) changed += 1;
    if (!result.was_certified && result.certified) awarded += 1;
    if (result.was_certified && !result.certified) lapsed += 1;
  }
  if (changed) Logger.info(`Academy certification sync: ${changed} updated, ${awarded} awarded, ${lapsed} lapsed`);
  return { processed: profilesSnap.size, changed, awarded, lapsed, truncated: profilesSnap.size >= limit };
}

/* ---------------- Artisan views ---------------- */

async function getAcademy(uid: any, nowDate: any = new Date()): Promise<DocData> {
  await requireArtisan(uid);
  const [modules, questions, progress, attemptsSnap, checklist] = await Promise.all([
    loadModules({ publishedOnly: true }),
    loadQuestions(),
    loadProgress(uid),
    fb.db.collection('academyAttempts').where('artisanId', '==', uid).limit(500).get(),
    getChecklist(uid),
  ]);
  const attempts = attemptsSnap.docs.map((d: any) => ({ id: d.id, ...d.data() }));
  const passed = passedMap(progress);
  const doneLessons = completedLessonsMap(progress);
  const cooldownMs = retakeCooldownMinutes() * 60000;

  const moduleViews = modules.map(({ id, data }: any) => {
    const view = moduleView(id, data);
    const completedIds = Array.isArray(doneLessons[id]) ? doneLessons[id] : [];
    const moduleAttempts = attempts.filter((a: any) => a.moduleId === id)
      .sort((a: any, b: any) => String(a.createdAtIso || '').localeCompare(String(b.createdAtIso || '')));
    const lastAttempt = moduleAttempts.slice(-1)[0] || null;
    const lastAt = lastAttempt ? toDate(lastAttempt.createdAtIso || lastAttempt.createdAt) : null;
    const retryAfter = lastAt && !passed[id]
      ? new Date(lastAt.getTime() + cooldownMs) : null;
    const moduleQuestions = questions
      .filter((q: any) => q.data.moduleId === id && q.data.published !== false);
    const lessonsComplete = view.lessons.length > 0
      && view.lessons.every((l: any) => completedIds.includes(l.id));
    return {
      ...view,
      progress: {
        lessons_completed: view.lessons.filter((l: any) => completedIds.includes(l.id)).length,
        lessons_total: view.lessons.length,
        completed_lesson_ids: completedIds.filter(
          (lid: any) => view.lessons.some((l: any) => l.id === lid),
        ),
        lessons_complete: lessonsComplete,
        passed: Boolean(passed[id]?.passedAt),
        passed_at: passed[id]?.passedAt || null,
        best_score_percent: moduleAttempts.length
          ? Math.max(...moduleAttempts.map((a: any) => Number(a.scorePercent) || 0)) : null,
        attempts: moduleAttempts.length,
        can_take_quiz: lessonsComplete && moduleQuestions.length > 0
          && !passed[id] && (!retryAfter || retryAfter <= nowDate),
        retry_after: retryAfter && retryAfter > nowDate ? retryAfter.toISOString() : null,
      },
      quiz: {
        pass_mark: view.pass_mark,
        question_count: moduleQuestions.length,
        questions: moduleQuestions.map((q: any) => questionView(q.id, q.data)),
      },
    };
  });

  const certification = certificationState(modules, progress);
  return {
    checklist,
    modules: moduleViews,
    certification: {
      ...certification,
      badge: certification.certified ? ACADEMY_BADGE : null,
      note: 'Artiva Academy is internal Artiva training. It is not an external accreditation or trade licence.',
    },
    enrolled_at: toIso(progress.enrolledAt) || progress.enrolledAtIso || null,
    retake_cooldown_minutes: retakeCooldownMinutes(),
    max_attempts_per_day: maxAttemptsPerDay(),
  };
}

async function touchProgress(uid: any, patch: any, nowDate: any) {
  const existing = await loadProgress(uid);
  const next = {
    artisanId: uid,
    completedLessons: completedLessonsMap(existing),
    passedModules: passedMap(existing),
    enrolledAtIso: existing.enrolledAtIso || toIso(existing.enrolledAt) || nowDate.toISOString(),
    ...patch,
    lastActivityAtIso: nowDate.toISOString(),
    updatedAt: now(),
  };
  await fb.db.collection('academyProgress').doc(uid).set(next, { merge: true });
  return next;
}

async function completeLesson(uid: any, moduleId: any, lessonId: any, nowDate: any = new Date()): Promise<DocData> {
  await requireArtisan(uid);
  const snap = await fb.db.collection('academyModules').doc(moduleId).get();
  if (!snap.exists || snap.data().published !== true) {
    throw new ApiError(404, 'Academy module not found', 'MODULE_NOT_FOUND');
  }
  const lesson = (snap.data().lessons || [])
    .find((l: any) => l.id === lessonId && l.published !== false);
  if (!lesson) throw new ApiError(404, 'Lesson not found', 'LESSON_NOT_FOUND');
  const progress = await loadProgress(uid);
  const done = { ...completedLessonsMap(progress) };
  const list = Array.isArray(done[moduleId]) ? [...done[moduleId]] : [];
  const already = list.includes(lessonId);
  if (!already) list.push(lessonId);
  done[moduleId] = list;
  await touchProgress(uid, { completedLessons: done }, nowDate);
  return {
    module_id: moduleId, lesson_id: lessonId,
    already_completed: already, completed_lesson_ids: list,
  };
}

function normalizeAnswers(body: any, questions: any) {
  const raw = body?.answers;
  const byId: Record<string, any> = {};
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      const qid = entry?.question_id || entry?.questionId || entry?.id;
      const idx = entry?.selected_index ?? entry?.selectedIndex ?? entry?.index;
      if (qid) byId[qid] = idx;
    }
  } else if (raw && typeof raw === 'object') {
    Object.assign(byId, raw);
  }
  const answers: Record<string, any> = {};
  for (const q of questions) {
    const idx = byId[q.id];
    if (!Number.isInteger(idx) || idx < 0 || idx >= (q.data.options || []).length) {
      throw new ApiError(
        400,
        'Answer every quiz question with one of the listed options.',
        'ANSWERS_INCOMPLETE',
      );
    }
    answers[q.id] = idx;
  }
  return answers;
}

async function submitQuiz(uid: any, moduleId: any, body: any = {}, nowDate: any = new Date()): Promise<DocData> {
  await requireArtisan(uid);
  const snap = await fb.db.collection('academyModules').doc(moduleId).get();
  if (!snap.exists || snap.data().published !== true) {
    throw new ApiError(404, 'Academy module not found', 'MODULE_NOT_FOUND');
  }
  const moduleData = snap.data();
  const progress = await loadProgress(uid);
  if (passedMap(progress)[moduleId]?.passedAt) {
    throw new ApiError(409, 'You have already passed this module.', 'ALREADY_PASSED');
  }
  const publishedLessons = (moduleData.lessons || []).filter((l: any) => l.published !== false);
  const completedIds = completedLessonsMap(progress)[moduleId] || [];
  if (!publishedLessons.length
    || !publishedLessons.every((l: any) => completedIds.includes(l.id))) {
    throw new ApiError(
      409,
      'Complete every lesson in this module before taking the quiz.',
      'LESSONS_INCOMPLETE',
    );
  }
  const questions = (await loadQuestions(moduleId))
    .filter((q: any) => q.data.published !== false);
  if (!questions.length) {
    throw new ApiError(409, 'This module has no quiz yet.', 'QUIZ_NOT_AVAILABLE');
  }
  const attemptsSnap = await fb.db.collection('academyAttempts')
    .where('artisanId', '==', uid).limit(500).get();
  const moduleAttempts = attemptsSnap.docs.map((d: any) => d.data())
    .filter((a: any) => a.moduleId === moduleId)
    .sort((a: any, b: any) => String(a.createdAtIso || '').localeCompare(String(b.createdAtIso || '')));
  const dayStart = new Date(nowDate); dayStart.setUTCHours(0, 0, 0, 0);
  const todayCount = moduleAttempts
    .filter((a: any) => toDate(a.createdAtIso) >= dayStart).length;
  if (todayCount >= maxAttemptsPerDay()) {
    throw new ApiError(
      429,
      `Quiz attempt limit reached for today (${maxAttemptsPerDay()}). Try again tomorrow.`,
      'ATTEMPT_LIMIT',
    );
  }
  const last = moduleAttempts.slice(-1)[0];
  const lastAt = last ? toDate(last.createdAtIso) : null;
  const retryAfter = lastAt
    ? new Date(lastAt.getTime() + retakeCooldownMinutes() * 60000) : null;
  if (retryAfter && retryAfter > nowDate) {
    throw new ApiError(
      429,
      `Please review the lessons and retake after ${retryAfter.toISOString()}.`,
      'RETAKE_COOLDOWN',
      { retry_after: retryAfter.toISOString() },
    );
  }

  const answers = normalizeAnswers(body, questions);
  const correctCount = questions
    .filter((q: any) => answers[q.id] === Number(q.data.correctIndex)).length;
  const scorePercent = Math.round((correctCount / questions.length) * 100);
  const passMark = Number(moduleData.passMark) || 70;
  const passedQuiz = scorePercent >= passMark;

  const attemptRef = await fb.db.collection('academyAttempts').add({
    artisanId: uid,
    moduleId,
    answers,
    correctCount,
    totalQuestions: questions.length,
    scorePercent,
    passMark,
    passed: passedQuiz,
    createdAtIso: nowDate.toISOString(),
    createdAt: now(),
  });

  let certification: any = null;
  if (passedQuiz) {
    const passedModules = {
      ...passedMap(progress),
      [moduleId]: {
        passedAt: nowDate.toISOString(),
        scorePercent,
        attemptId: attemptRef.id,
      },
    };
    await touchProgress(uid, { passedModules }, nowDate);
    certification = await syncCertificationFor(uid);
  } else {
    await touchProgress(uid, {}, nowDate);
  }

  // Aggregate result only — per-question correctness and correct answers
  // are never returned, so retakes cannot be brute-forced from feedback.
  return {
    attempt_id: attemptRef.id,
    module_id: moduleId,
    score_percent: scorePercent,
    correct_count: correctCount,
    total_questions: questions.length,
    pass_mark: passMark,
    passed: passedQuiz,
    retry_after: passedQuiz ? null
      : new Date(nowDate.getTime() + retakeCooldownMinutes() * 60000).toISOString(),
    certification,
  };
}

async function getCertificate(uid: any) {
  const profile = await requireArtisan(uid);
  const [modules, progress] = await Promise.all([loadModules(), loadProgress(uid)]);
  const state = certificationState(modules, progress);
  if (!state.certified) {
    throw new ApiError(
      409,
      'Pass every published core Academy module to earn the certificate.',
      'NOT_CERTIFIED',
      { core_passed: state.core_passed, core_total: state.core_total },
    );
  }
  const passed = passedMap(progress);
  const coreModules = modules
    .filter(({ data }: any) => data.published === true && data.core === true)
    .map(({ id, data }: any) => ({
      id,
      title: data.title,
      category: data.category || 'general',
      passed_at: passed[id].passedAt,
      score_percent: passed[id].scorePercent ?? null,
    }));
  const reference = crypto.createHash('sha256')
    .update(`${uid}|${state.certified_at}|${coreModules.map((m: any) => m.id).join(',')}`)
    .digest('hex').slice(0, 12).toUpperCase();
  return {
    artisan_id: uid,
    artisan_name: profileName(profile),
    trade: profile.trade || '',
    issuer: 'Artiva Academy',
    title: 'Artiva Academy — Core Training Certificate',
    certified_at: state.certified_at,
    modules: coreModules,
    reference: `ACA-${reference}`,
    disclaimer: 'This certificate records completion of Artiva\'s internal artisan training modules and quizzes. '
      + 'It is not an external accreditation, trade licence, or government certification. '
      + 'The Academy Certified badge lapses if Artiva publishes a new core module until that module is passed.',
  };
}

/* ---------------- Admin CRUD ---------------- */

function validateVideoUrl(value: any) {
  const url = cleanText(value, 500);
  if (!url) return null;
  let parsed;
  try { parsed = new URL(url); } catch {
    throw new ApiError(400, 'video_url must be a valid https URL.', 'INVALID_VIDEO_URL');
  }
  if (parsed.protocol !== 'https:') {
    throw new ApiError(400, 'video_url must be an https URL.', 'INVALID_VIDEO_URL');
  }
  return url;
}

function parseModuleBody(body: any = {}, existing: any = {}) {
  const title = cleanText(body.title ?? existing.title, 160);
  if (!title) throw new ApiError(400, 'title is required', 'TITLE_REQUIRED');
  const category = cleanText(body.category ?? existing.category ?? 'general', 40).toLowerCase();
  if (!CATEGORIES.includes(category)) {
    throw new ApiError(400, `category must be one of: ${CATEGORIES.join(', ')}`, 'INVALID_CATEGORY');
  }
  const passMark = Number(body.pass_mark ?? body.passMark ?? existing.passMark ?? 70);
  if (!Number.isInteger(passMark) || passMark < 1 || passMark > 100) {
    throw new ApiError(400, 'pass_mark must be an integer between 1 and 100', 'INVALID_PASS_MARK');
  }
  const order = Number(body.order ?? existing.order ?? 0);
  if (!Number.isInteger(order) || order < 0 || order > 999) {
    throw new ApiError(400, 'order must be an integer between 0 and 999', 'INVALID_ORDER');
  }
  const estimated = Number(
    body.estimated_minutes ?? body.estimatedMinutes ?? existing.estimatedMinutes ?? 0,
  );
  if (!Number.isInteger(estimated) || estimated < 0 || estimated > 600) {
    throw new ApiError(400, 'estimated_minutes must be between 0 and 600', 'INVALID_ESTIMATED_MINUTES');
  }
  const bool = (v: any, fallback: any) => {
    if (v === undefined) return fallback;
    if (typeof v !== 'boolean') throw new ApiError(400, 'core/published must be true or false', 'INVALID_BOOLEAN');
    return v;
  };
  return {
    title,
    category,
    description: cleanText(body.description ?? existing.description ?? '', 1000),
    core: bool(body.core, existing.core === true),
    published: bool(body.published, existing.published === true),
    order,
    passMark,
    estimatedMinutes: estimated,
  };
}

function parseLessonBody(body: any = {}, existing: any = {}) {
  const title = cleanText(body.title ?? existing.title, 160);
  if (!title) throw new ApiError(400, 'lesson title is required', 'TITLE_REQUIRED');
  const bodyText = cleanText(body.body ?? existing.body ?? '', 20000);
  if (!bodyText) throw new ApiError(400, 'lesson body text is required', 'BODY_REQUIRED');
  const order = Number(body.order ?? existing.order ?? 0);
  if (!Number.isInteger(order) || order < 0 || order > 999) {
    throw new ApiError(400, 'order must be an integer between 0 and 999', 'INVALID_ORDER');
  }
  const estimated = Number(
    body.estimated_minutes ?? body.estimatedMinutes ?? existing.estimatedMinutes ?? 5,
  );
  if (!Number.isInteger(estimated) || estimated < 1 || estimated > 240) {
    throw new ApiError(400, 'estimated_minutes must be between 1 and 240', 'INVALID_ESTIMATED_MINUTES');
  }
  if (body.published !== undefined && typeof body.published !== 'boolean') {
    throw new ApiError(400, 'published must be true or false', 'INVALID_BOOLEAN');
  }
  return {
    title,
    body: bodyText,
    videoUrl: validateVideoUrl(body.video_url ?? body.videoUrl ?? existing.videoUrl ?? ''),
    order,
    estimatedMinutes: estimated,
    published: body.published ?? existing.published ?? true,
  };
}

function parseQuestionBody(body: any = {}, existing: any = {}) {
  const prompt = cleanText(body.prompt ?? body.question ?? existing.prompt, 1000);
  if (!prompt) throw new ApiError(400, 'prompt is required', 'PROMPT_REQUIRED');
  const rawOptions = body.options ?? existing.options;
  if (!Array.isArray(rawOptions) || rawOptions.length < 2 || rawOptions.length > 6) {
    throw new ApiError(400, 'options must be an array of 2 to 6 choices', 'INVALID_OPTIONS');
  }
  const options = rawOptions.map((o: any) => cleanText(o, 300));
  if (options.some((o: any) => !o) || new Set(options).size !== options.length) {
    throw new ApiError(400, 'options must be non-empty and unique', 'INVALID_OPTIONS');
  }
  const correctIndex = Number(
    body.correct_index ?? body.correctIndex ?? existing.correctIndex,
  );
  if (!Number.isInteger(correctIndex) || correctIndex < 0 || correctIndex >= options.length) {
    throw new ApiError(400, 'correct_index must point at one of the options', 'INVALID_CORRECT_INDEX');
  }
  const order = Number(body.order ?? existing.order ?? 0);
  if (!Number.isInteger(order) || order < 0 || order > 999) {
    throw new ApiError(400, 'order must be an integer between 0 and 999', 'INVALID_ORDER');
  }
  if (body.published !== undefined && typeof body.published !== 'boolean') {
    throw new ApiError(400, 'published must be true or false', 'INVALID_BOOLEAN');
  }
  return {
    prompt,
    options,
    correctIndex,
    explanation: cleanText(body.explanation ?? existing.explanation ?? '', 1000),
    order,
    published: body.published ?? existing.published ?? true,
  };
}

const coreSetChanged = (before: any, after: any) => {
  const key = (m: any) => (m && m.published === true && m.core === true ? 'core' : 'not-core');
  return key(before) !== key(after);
};

async function adminListModules() {
  const [modules, questions] = await Promise.all([loadModules(), loadQuestions()]);
  return modules.map(({ id, data }: any) => ({
    ...moduleView(id, data, { admin: true }),
    questions: questions.filter((q: any) => q.data.moduleId === id)
      .map((q: any) => questionView(q.id, q.data, { admin: true })),
  }));
}

async function adminCreateModule(adminUid: any, body: any = {}) {
  const parsed = parseModuleBody(body);
  const slug = slugify(body.slug || parsed.title);
  if (!slug) throw new ApiError(400, 'A valid slug/title is required', 'INVALID_SLUG');
  const ref = fb.db.collection('academyModules').doc(slug);
  if ((await ref.get()).exists) {
    throw new ApiError(409, `Academy module "${slug}" already exists`, 'MODULE_EXISTS');
  }
  const data = {
    ...parsed, slug, lessons: [], createdBy: adminUid, createdAt: now(), updatedAt: now(),
  };
  await ref.set(data);
  if (coreSetChanged(null, data)) await syncCertifications();
  return moduleView(slug, data, { admin: true });
}

async function adminUpdateModule(adminUid: any, moduleId: any, body: any = {}) {
  const ref = fb.db.collection('academyModules').doc(moduleId);
  const snap = await ref.get();
  if (!snap.exists) throw new ApiError(404, 'Academy module not found', 'MODULE_NOT_FOUND');
  const existing = snap.data();
  const parsed = parseModuleBody(body, existing);
  const data = { ...existing, ...parsed, updatedBy: adminUid, updatedAt: now() };
  await ref.set(data, { merge: true });
  if (coreSetChanged(existing, data)) await syncCertifications();
  return moduleView(moduleId, data, { admin: true });
}

async function adminDeleteModule(adminUid: any, moduleId: any) {
  const ref = fb.db.collection('academyModules').doc(moduleId);
  const snap = await ref.get();
  if (!snap.exists) throw new ApiError(404, 'Academy module not found', 'MODULE_NOT_FOUND');
  const existing = snap.data();
  const questions = await loadQuestions(moduleId);
  for (const q of questions) {
    // eslint-disable-next-line no-await-in-loop
    await fb.db.collection('academyQuizQuestions').doc(q.id).delete();
  }
  await ref.delete();
  Logger.info(`Academy module ${moduleId} deleted by ${adminUid} (${questions.length} questions removed)`);
  if (coreSetChanged(existing, null)) await syncCertifications();
  return { deleted: moduleId, questions_deleted: questions.length };
}

async function adminSaveLesson(adminUid: any, moduleId: any, lessonId: any, body: any = {}) {
  const ref = fb.db.collection('academyModules').doc(moduleId);
  const snap = await ref.get();
  if (!snap.exists) throw new ApiError(404, 'Academy module not found', 'MODULE_NOT_FOUND');
  const data = snap.data();
  const lessons = Array.isArray(data.lessons) ? [...data.lessons] : [];
  if (lessonId) {
    const idx = lessons.findIndex((l: any) => l.id === lessonId);
    if (idx < 0) throw new ApiError(404, 'Lesson not found', 'LESSON_NOT_FOUND');
    lessons[idx] = { ...lessons[idx], ...parseLessonBody(body, lessons[idx]) };
  } else {
    if (lessons.length >= MAX_LESSONS) {
      throw new ApiError(400, `At most ${MAX_LESSONS} lessons per module`, 'TOO_MANY_LESSONS');
    }
    const parsed = parseLessonBody(body);
    const id = slugify(body.id || parsed.title) || `lesson-${lessons.length + 1}`;
    if (lessons.some((l: any) => l.id === id)) {
      throw new ApiError(409, `Lesson "${id}" already exists in this module`, 'LESSON_EXISTS');
    }
    lessons.push({ id, ...parsed });
  }
  await ref.set({ lessons, updatedBy: adminUid, updatedAt: now() }, { merge: true });
  return moduleView(moduleId, { ...data, lessons }, { admin: true });
}

async function adminDeleteLesson(adminUid: any, moduleId: any, lessonId: any) {
  const ref = fb.db.collection('academyModules').doc(moduleId);
  const snap = await ref.get();
  if (!snap.exists) throw new ApiError(404, 'Academy module not found', 'MODULE_NOT_FOUND');
  const data = snap.data();
  const lessons = (Array.isArray(data.lessons) ? data.lessons : [])
    .filter((l: any) => l.id !== lessonId);
  if (lessons.length === (data.lessons || []).length) {
    throw new ApiError(404, 'Lesson not found', 'LESSON_NOT_FOUND');
  }
  await ref.set({ lessons, updatedBy: adminUid, updatedAt: now() }, { merge: true });
  return moduleView(moduleId, { ...data, lessons }, { admin: true });
}

async function adminSaveQuestion(adminUid: any, moduleId: any, questionId: any, body: any = {}) {
  const moduleSnap = await fb.db.collection('academyModules').doc(moduleId).get();
  if (!moduleSnap.exists) throw new ApiError(404, 'Academy module not found', 'MODULE_NOT_FOUND');
  if (questionId) {
    const ref = fb.db.collection('academyQuizQuestions').doc(questionId);
    const snap = await ref.get();
    if (!snap.exists || snap.data().moduleId !== moduleId) {
      throw new ApiError(404, 'Quiz question not found', 'QUESTION_NOT_FOUND');
    }
    const data = {
      ...snap.data(), ...parseQuestionBody(body, snap.data()),
      moduleId, updatedBy: adminUid, updatedAt: now(),
    };
    await ref.set(data, { merge: true });
    return questionView(questionId, data, { admin: true });
  }
  const existing = await loadQuestions(moduleId);
  if (existing.length >= MAX_QUESTIONS) {
    throw new ApiError(400, `At most ${MAX_QUESTIONS} questions per module`, 'TOO_MANY_QUESTIONS');
  }
  const parsed = parseQuestionBody(body);
  const ref = await fb.db.collection('academyQuizQuestions').add({
    ...parsed, moduleId, createdBy: adminUid, createdAt: now(), updatedAt: now(),
  });
  return questionView(ref.id, { ...parsed, moduleId }, { admin: true });
}

async function adminDeleteQuestion(adminUid: any, moduleId: any, questionId: any) {
  const ref = fb.db.collection('academyQuizQuestions').doc(questionId);
  const snap = await ref.get();
  if (!snap.exists || snap.data().moduleId !== moduleId) {
    throw new ApiError(404, 'Quiz question not found', 'QUESTION_NOT_FOUND');
  }
  await ref.delete();
  Logger.info(`Academy question ${questionId} deleted by ${adminUid}`);
  return { deleted: questionId };
}

/* ---------------- Seed: core modules from real product behaviour ---------------- */

const SEED_MODULES = [
  {
    slug: 'safety-sos-arrival',
    title: 'Safety, SOS & the arrival code',
    category: 'safety', order: 1, passMark: 70,
    description: 'Staying safe on jobs: arrival codes, SOS, blocking and reporting.',
    lessons: [
      {
        id: 'arrival-code', title: 'Confirm arrival with the client code', order: 1, estimatedMinutes: 4,
        body: 'When escrow is funded, the client gets a 4-digit arrival code for the job. '
          + 'On arrival, ask the client to show you the code and enter it in the job screen — '
          + 'that records your arrival time and protects both of you. Never ask the client to send the code '
          + 'before you arrive, and never share your own account codes with anyone. If the code does not work, '
          + 'the client can rotate it from their job screen. Too many wrong entries locks code entry for a while, '
          + 'so check the digits with the client instead of guessing.',
      },
      {
        id: 'sos-and-reporting', title: 'SOS, blocking and reporting', order: 2, estimatedMinutes: 4,
        body: 'On an active matched job either side can trigger SOS from the job safety panel. '
          + 'SOS alerts the Artiva team and your emergency contacts — it does not call the police, so in immediate '
          + 'danger call 112 first. Add emergency contacts in the Safety Centre before you need them. '
          + 'You can block a user so you are never matched again, and report behaviour from the safety panel; '
          + 'reports are reviewed by admins. Keep job communication in Artiva chat so there is a record if anything goes wrong.',
      },
    ],
    questions: [
      {
        prompt: 'When should you enter the client arrival code?',
        options: ['Before leaving home, to save time', 'When you arrive, using the code the client shows you', 'After finishing the job'],
        correctIndex: 1,
      },
      {
        prompt: 'What does SOS do?',
        options: ['Calls the police automatically', 'Alerts the Artiva team and your emergency contacts', 'Cancels the job and refunds escrow'],
        correctIndex: 1,
      },
      {
        prompt: 'In immediate danger, what should you do first?',
        options: ['Trigger SOS and wait', 'Finish the job quickly', 'Call 112'],
        correctIndex: 2,
      },
    ],
  },
  {
    slug: 'quality-communication',
    title: 'Quality work & client communication',
    category: 'quality', order: 2, passMark: 70,
    description: 'Clear communication, honest scope and work that earns repeat bookings.',
    lessons: [
      {
        id: 'communicate-early', title: 'Communicate early and in chat', order: 1, estimatedMinutes: 4,
        body: 'Reply to job invitations promptly — your median response time is measured from real accept '
          + 'timestamps and feeds trust badges. Confirm the scope, arrival time and anything the client must '
          + 'prepare in Artiva chat before you travel. If you are running late, say so in chat before the '
          + 'scheduled time; scheduled jobs record arrival against the slot. If the job turns out bigger than '
          + 'described, stop and agree the change in chat (and through a proforma or quote where money changes) '
          + 'instead of doing extra work on a verbal promise.',
      },
      {
        id: 'finish-clean', title: 'Finish clean, confirm completion', order: 2, estimatedMinutes: 3,
        body: 'Test your work with the client present, clean the work area, and explain any care or warranty '
          + 'limits honestly — never promise a guarantee Artiva has not stated. The client confirms completion '
          + 'in the app, which releases escrow. Ask politely for a review after a good job; ratings and repeat '
          + 'bookings are real records that move your trust tier. If something goes wrong after completion, '
          + 'respond in chat quickly — a fixed problem protects your rating better than silence.',
      },
    ],
    questions: [
      {
        prompt: 'The job is bigger than described. What is the right move?',
        options: ['Do the extra work and ask for cash after', 'Agree the change in chat / proforma before doing extra work', 'Leave without telling the client'],
        correctIndex: 1,
      },
      {
        prompt: 'You are running late for a scheduled job. You should…',
        options: ['Say nothing and arrive when you can', 'Message the client in chat before the scheduled time', 'Cancel the job'],
        correctIndex: 1,
      },
      {
        prompt: 'What releases escrow to you?',
        options: ['The client confirming completion in the app', 'You marking the job done alone', 'Waiting 24 hours'],
        correctIndex: 0,
      },
    ],
  },
  {
    slug: 'escrow-proforma-disputes',
    title: 'Escrow, proformas & disputes',
    category: 'money', order: 3, passMark: 70,
    description: 'How money is held and released, materials proformas, and dispute rules.',
    lessons: [
      {
        id: 'how-escrow-works', title: 'How escrow protects your pay', order: 1, estimatedMinutes: 5,
        body: 'The client pays the job value plus fees into escrow before work starts; the money is held, '
          + 'not sent to you immediately. Start work only when the job shows payment held — work done outside '
          + 'a funded job has no escrow protection. On client confirmation the held amount is released to your '
          + 'registered bank account minus the snapshotted commission. Keep your bank details registered and '
          + 'correct, or payout cannot reach you. Never ask the client to pay you directly to "avoid fees" — '
          + 'that removes their protection and yours, and can get your account suspended.',
      },
      {
        id: 'proforma-and-disputes', title: 'Proformas and disputes', order: 2, estimatedMinutes: 5,
        body: 'For materials, submit a proforma with the supplier invoice; an admin reviews it and the approved '
          + 'amount is disbursed from held escrow to the supplier — materials money goes through either a '
          + 'proforma or a materials order, never both. If you and the client disagree, either side can open a '
          + 'dispute on a held payment: funds freeze while an admin reviews evidence from both sides and decides '
          + 'release, refund or a split, with reasons recorded. Upload clear photos and keep chat records — '
          + 'decisions are made on evidence, not on who shouts loudest.',
      },
    ],
    questions: [
      {
        prompt: 'When is it safe to start work?',
        options: ['As soon as the client promises to pay', 'When the job shows payment held in escrow', 'After buying materials with your own money'],
        correctIndex: 1,
      },
      {
        prompt: 'Materials money for a job goes through…',
        options: ['A proforma or a materials order, never both', 'Both, to be safe', 'Cash from the client'],
        correctIndex: 0,
      },
      {
        prompt: 'What happens to held funds when a dispute opens?',
        options: ['They are released to the artisan', 'They are refunded immediately', 'They freeze until an admin decides'],
        correctIndex: 2,
      },
    ],
  },
  {
    slug: 'quotes-catalogue',
    title: 'Quotes & the fixed-price catalogue',
    category: 'growth', order: 4, passMark: 70,
    description: 'Sealed quotes and opting in to fixed-price catalogue bookings.',
    lessons: [
      {
        id: 'sealed-quotes', title: 'Winning work with sealed quotes', order: 1, estimatedMinutes: 4,
        body: 'Some jobs invite up to five eligible artisans to send sealed quotes — the client compares price, '
          + 'earliest availability and your record, and other artisans cannot see your quote. Quote the real '
          + 'price for the described scope, state what is included, and give an honest earliest time you can '
          + 'actually keep. A low quote you cannot honour leads to disputes and hurts your dispute rate. '
          + 'If the client accepts, the quoted amount becomes the job value held in escrow.',
      },
      {
        id: 'catalogue-opt-in', title: 'Fixed-price catalogue bookings', order: 2, estimatedMinutes: 4,
        body: 'The catalogue lists fixed-price services with set durations. If you opt in, you can be invited '
          + 'to catalogue bookings in your trade and service areas at the listed price — accept only slots you '
          + 'can truly attend, because your availability schedule and calendar conflicts are checked. You can '
          + 'opt out of individual services or the whole catalogue at any time in catalogue settings. '
          + 'Catalogue jobs follow the same escrow, arrival and dispute rules as every other job.',
      },
    ],
    questions: [
      {
        prompt: 'Who can see your sealed quote?',
        options: ['All invited artisans', 'Only the client', 'Everyone on Artiva'],
        correctIndex: 1,
      },
      {
        prompt: 'Catalogue bookings pay…',
        options: ['Whatever you negotiate on arrival', 'The listed fixed price, held in escrow', 'Cash on completion'],
        correctIndex: 1,
      },
      {
        prompt: 'Before accepting a catalogue slot you should check…',
        options: ['That you can truly attend at that time', 'Nothing — accept everything', 'The client phone number'],
        correctIndex: 0,
      },
    ],
  },
  {
    slug: 'trust-tiers',
    title: 'Trust tiers & badges',
    category: 'trust', order: 5, passMark: 70,
    description: 'How Verified, Trusted, Top Pro and Elite are earned from real records.',
    lessons: [
      {
        id: 'how-tiers-work', title: 'Tiers are computed, not bought', order: 1, estimatedMinutes: 4,
        body: 'Trust tiers — Verified, Trusted, Top Pro, Elite — are computed from your real record: ID '
          + 'approval, completed jobs, average rating, review count, dispute rate, response time and account '
          + 'age. Higher tiers rank higher in matching. Tiers also demote automatically when criteria stop '
          + 'being met, for example if your dispute rate rises. Your dashboard shows the exact criteria and '
          + 'your numbers against the next tier, so there are no hidden rules.',
      },
      {
        id: 'badges', title: 'Badges clients can see', order: 2, estimatedMinutes: 3,
        body: 'Badges such as ID Verified, Fast Responder, Highly Rated, On-Time and Academy Certified appear '
          + 'on your card and public profile with the exact criteria behind each one. A background-check badge '
          + 'only appears when an Artiva admin has recorded a completed check, and it expires. '
          + 'Never claim a badge, tier or certification you have not earned — clients see the same criteria text, '
          + 'and false claims are a reportable offence.',
      },
    ],
    questions: [
      {
        prompt: 'Trust tiers are based on…',
        options: ['Paying a fee', 'Your real record: jobs, ratings, disputes, response time', 'How long you have known an admin'],
        correctIndex: 1,
      },
      {
        prompt: 'Can a trust tier go down?',
        options: ['No, tiers are permanent', 'Yes — tiers demote when criteria stop being met', 'Only if you ask'],
        correctIndex: 1,
      },
      {
        prompt: 'The Academy Certified badge means…',
        options: ['A government trade licence', 'You passed every core Artiva Academy module', 'You paid for a certificate'],
        correctIndex: 1,
      },
    ],
  },
];

/** Idempotent: existing modules/questions are never overwritten. */
async function seedCoreModules(adminUid: any) {
  const created: string[] = []; const skipped: string[] = [];
  for (const seed of SEED_MODULES) {
    const ref = fb.db.collection('academyModules').doc(seed.slug);
    // eslint-disable-next-line no-await-in-loop
    if ((await ref.get()).exists) { skipped.push(seed.slug); continue; }
    const { questions, ...moduleData } = seed;
    // eslint-disable-next-line no-await-in-loop
    await ref.set({
      ...moduleData,
      core: true,
      published: true,
      lessons: seed.lessons.map((l: any) => ({ ...l, videoUrl: null, published: true })),
      createdBy: adminUid, createdAt: now(), updatedAt: now(),
    });
    for (let i = 0; i < questions.length; i++) {
      // eslint-disable-next-line no-await-in-loop
      await fb.db.collection('academyQuizQuestions').doc(`${seed.slug}-q${i + 1}`).set({
        ...questions[i], moduleId: seed.slug, order: i + 1, published: true,
        explanation: '', createdBy: adminUid, createdAt: now(), updatedAt: now(),
      });
    }
    created.push(seed.slug);
  }
  const sync = created.length ? await syncCertifications() : null;
  Logger.info(`Academy seed: ${created.length} created, ${skipped.length} already present`);
  return { created, skipped, sync };
}

/* ---------------- Stats (admin + analytics) ---------------- */

/**
 * Pure summary over loaded rows — shared by the admin stats endpoint and
 * adminAnalytics so both report identical numbers.
 * modules/progress/attempts: [{id, data}] rows.
 */
function summarizeAcademy(modules: any, progressRows: any, attempts: any, { start = null, end = null }: any = {}) {
  const inRange = (d: any) => {
    const date = toDate(d);
    return Boolean(date) && (!start || date >= start) && (!end || date < end);
  };
  const published = modules.filter(({ data }: any) => data.published === true);
  const core = published.filter(({ data }: any) => data.core === true);

  let certified = 0;
  const enrolledIds = new Set();
  for (const { id, data } of progressRows) {
    enrolledIds.add(id);
    if (certificationState(modules, data).certified) certified += 1;
  }
  const attemptRows = attempts.map(({ data }: any) => data);
  const periodAttempts = attemptRows.filter((a: any) => inRange(a.createdAtIso || a.createdAt));

  const perModule = published.map(({ id, data }: any) => {
    const moduleAttempts = attemptRows.filter((a: any) => a.moduleId === id);
    const passedArtisans = new Set(
      progressRows.filter(({ data: p }: any) => passedMap(p)[id]?.passedAt).map(({ id: uid }: any) => uid),
    );
    const started = new Set([
      ...progressRows
        .filter(({ data: p }: any) => (completedLessonsMap(p)[id] || []).length > 0)
        .map(({ id: uid }: any) => uid),
      ...moduleAttempts.map((a: any) => a.artisanId),
    ]);
    const passedAttempts = moduleAttempts.filter((a: any) => a.passed === true).length;
    return {
      module_id: id,
      title: data.title,
      category: data.category || 'general',
      core: data.core === true,
      enrolled: started.size,
      completed: passedArtisans.size,
      attempts: moduleAttempts.length,
      passed_attempts: passedAttempts,
      pass_rate: moduleAttempts.length
        ? Math.round((passedAttempts / moduleAttempts.length) * 1000) / 10 : null,
      completion_rate: started.size
        ? Math.round((passedArtisans.size / started.size) * 1000) / 10 : null,
    };
  });

  return {
    modules_published: published.length,
    core_modules: core.length,
    enrolled: enrolledIds.size,
    certified,
    certification_rate: enrolledIds.size
      ? Math.round((certified / enrolledIds.size) * 1000) / 10 : null,
    attempts: attemptRows.length,
    passed_attempts: attemptRows.filter((a: any) => a.passed === true).length,
    pass_rate: attemptRows.length
      ? Math.round((attemptRows.filter((a: any) => a.passed === true).length / attemptRows.length) * 1000) / 10
      : null,
    enrolled_in_period: progressRows
      .filter(({ data }: any) => inRange(data.enrolledAtIso || data.enrolledAt)).length,
    attempts_in_period: periodAttempts.length,
    passes_in_period: periodAttempts.filter((a: any) => a.passed === true).length,
    per_module: perModule,
  };
}

async function adminStats() {
  const [modules, progressSnap, attemptsSnap, profilesSnap] = await Promise.all([
    loadModules(),
    fb.db.collection('academyProgress').limit(5000).get(),
    fb.db.collection('academyAttempts').limit(5000).get(),
    fb.db.collection('artisanProfiles').limit(5000).get(),
  ]);
  const summary = summarizeAcademy(
    modules,
    progressSnap.docs.map((d: any) => ({ id: d.id, data: d.data() })),
    attemptsSnap.docs.map((d: any) => ({ id: d.id, data: d.data() })),
  );
  return {
    ...summary,
    total_artisans: profilesSnap.size,
    modules_total: modules.length,
    modules_unpublished: modules.length - summary.modules_published,
    truncated: progressSnap.size >= 5000 || attemptsSnap.size >= 5000,
  };
}

export {
  CATEGORIES,
  SEED_MODULES,
  ACADEMY_BADGE,
  getChecklist,
  profileCompleteness,
  getAcademy,
  completeLesson,
  submitQuiz,
  getCertificate,
  certificationState,
  syncCertificationFor,
  syncCertifications,
  adminListModules,
  adminCreateModule,
  adminUpdateModule,
  adminDeleteModule,
  adminSaveLesson,
  adminDeleteLesson,
  adminSaveQuestion,
  adminDeleteQuestion,
  seedCoreModules,
  summarizeAcademy,
  adminStats,
  moduleView,
  questionView,
  retakeCooldownMinutes,
  maxAttemptsPerDay,
};
