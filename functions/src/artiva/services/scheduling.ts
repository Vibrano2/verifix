import { fb, DocData } from '../db';
import { ApiError } from '../errors';
import { Logger } from '../logger';
import { notify as helpersNotify } from '../helpers';
import * as Safety from './safety';
import * as Organizations from './organizations';

/**
 * Scheduling + recurring jobs. All wall-clock reasoning is Africa/Lagos
 * (UTC+1, no DST); instants are stored as UTC Dates, with the Lagos local
 * date/time kept alongside on jobs/plans for display and cadence math.
 *
 * Availability: weekly windows + blocked dates live on the PRIVATE artisan
 * record (privateArtisans.availabilitySchedule). An artisan who has not set
 * a schedule is treated as available at any time (the is_available flag
 * still gates matching); once set, scheduled jobs must fit a window.
 * Open-job matching EXCLUDES artisans unavailable/conflicting for the slot.
 */

const LAGOS_OFFSET_MS = 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const HORIZON_DAYS = 90;
const GENERATE_AHEAD_DAYS = 7;
const nowTs = (): any => fb.FieldValue.serverTimestamp();
const notify = (uid: string, opts: DocData): Promise<any> => helpersNotify(uid, opts).catch(() => undefined);

/* ---------------- Lagos time helpers ---------------- */

function lagosShifted(date: Date): Date { return new Date(date.getTime() + LAGOS_OFFSET_MS); }

function lagosDateStr(date: Date): string {
  const d = lagosShifted(date);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

function lagosTimeStr(date: Date): string {
  const d = lagosShifted(date);
  return `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
}

/** 0=Sunday .. 6=Saturday, Lagos local. */
function lagosWeekday(date: Date): number { return lagosShifted(date).getUTCDay(); }

function parseDateStr(value: any, field: string = 'date'): { y: number; mo: number; d: number; str: string } {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || '').trim());
  if (!m) throw new ApiError(400, `${field} must be YYYY-MM-DD`);
  const [, y, mo, d] = m.map(Number);
  const probe = new Date(Date.UTC(y, mo - 1, d));
  if (probe.getUTCFullYear() !== y || probe.getUTCMonth() !== mo - 1 || probe.getUTCDate() !== d) {
    throw new ApiError(400, `${field} is not a real calendar date`);
  }
  return { y, mo, d, str: `${m[1]}-${m[2]}-${m[3]}` };
}

function parseTimeStr(value: any, field: string = 'time'): { hh: number; mm: number; minutes: number; str: string } {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(value || '').trim());
  if (!m) throw new ApiError(400, `${field} must be HH:MM (24-hour)`);
  return { hh: Number(m[1]), mm: Number(m[2]), minutes: Number(m[1]) * 60 + Number(m[2]), str: `${m[1]}:${m[2]}` };
}

/** Lagos local date+time -> UTC instant. */
function localToUtc(dateStr: string, timeStr: string): Date {
  const { y, mo, d } = parseDateStr(dateStr);
  const { hh, mm } = parseTimeStr(timeStr);
  return new Date(Date.UTC(y, mo - 1, d, hh, mm) - LAGOS_OFFSET_MS);
}

function addDaysToDateStr(dateStr: string, days: number): string {
  const { y, mo, d } = parseDateStr(dateStr);
  const next = new Date(Date.UTC(y, mo - 1, d + days));
  return `${next.getUTCFullYear()}-${String(next.getUTCMonth() + 1).padStart(2, '0')}-${String(next.getUTCDate()).padStart(2, '0')}`;
}

function weekdayOfDateStr(dateStr: string): number {
  const { y, mo, d } = parseDateStr(dateStr);
  return new Date(Date.UTC(y, mo - 1, d)).getUTCDay();
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** "Sat 27 Dec 2026, 10:00 AM (Africa/Lagos)" */
function formatLagos(date: Date): string {
  const d = lagosShifted(date);
  let hh = d.getUTCHours();
  const ampm = hh >= 12 ? 'PM' : 'AM';
  hh = hh % 12 || 12;
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  return `${DAYS[d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}, ${hh}:${mm} ${ampm} (Africa/Lagos)`;
}

function toDate(value: any): Date | null {
  if (!value) return null;
  if (value instanceof Date) return value;
  if (typeof value.toDate === 'function') return value.toDate();
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

/**
 * Validate a requested schedule from a request body. Returns nulls for ASAP.
 * Accepts scheduled_for (ISO instant) or scheduled_date + scheduled_time
 * (Lagos local), plus duration_minutes (30..720, default 120).
 */
function parseSchedule(body: DocData = {}, { now = new Date() }: { now?: Date } = {}): { scheduledFor: Date | null; durationMinutes: number | null; scheduledLocal: { date: string; time: string; timezone: string } | null } {
  const rawIso = body.scheduled_for ?? body.scheduledFor ?? null;
  const rawDate = body.scheduled_date ?? body.scheduledDate ?? null;
  const rawTime = body.scheduled_time ?? body.scheduledTime ?? null;
  let durationMinutes = body.duration_minutes ?? body.durationMinutes ?? null;
  if (durationMinutes !== null && durationMinutes !== undefined && durationMinutes !== '') {
    durationMinutes = Number(durationMinutes);
    if (!Number.isInteger(durationMinutes) || durationMinutes < 30 || durationMinutes > 720) {
      throw new ApiError(400, 'duration_minutes must be a whole number between 30 and 720');
    }
  } else {
    durationMinutes = null;
  }
  if (!rawIso && !rawDate) return { scheduledFor: null, durationMinutes, scheduledLocal: null };

  let scheduledFor: Date;
  if (rawDate) {
    if (!rawTime) throw new ApiError(400, 'scheduled_time is required with scheduled_date');
    scheduledFor = localToUtc(parseDateStr(rawDate, 'scheduled_date').str, parseTimeStr(rawTime, 'scheduled_time').str);
  } else {
    scheduledFor = new Date(rawIso);
    if (Number.isNaN(scheduledFor.getTime())) throw new ApiError(400, 'scheduled_for must be a valid date/time');
  }
  if (scheduledFor.getTime() < now.getTime() - 60_000) {
    throw new ApiError(400, 'scheduled_for cannot be in the past');
  }
  if (scheduledFor.getTime() > now.getTime() + HORIZON_DAYS * DAY_MS) {
    throw new ApiError(400, `scheduled_for cannot be more than ${HORIZON_DAYS} days ahead`);
  }
  return {
    scheduledFor,
    durationMinutes: durationMinutes || 120,
    scheduledLocal: {
      date: lagosDateStr(scheduledFor), time: lagosTimeStr(scheduledFor), timezone: 'Africa/Lagos',
    },
  };
}

/** No-response clock: never before a future scheduled slot. */
function noResponseDeadlineFor(job: DocData, from: Date = new Date()): Date {
  const scheduledFor = toDate(job?.scheduledFor || job?.scheduled_for);
  const base = scheduledFor && scheduledFor > from ? scheduledFor : from;
  return new Date(base.getTime() + 4 * 60 * 60 * 1000);
}

/* ---------------- Availability ---------------- */

const DAY_KEYS: Record<string, number> = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };

/**
 * Normalize availability input to
 * { weekly: {0..6: [{start,end}]}, blockedDates: ['YYYY-MM-DD'] }.
 * Accepts weekly as an object keyed by day name/number (window or list) or
 * an array of {day, enabled, start, end}.
 */
function normalizeAvailability(body: DocData = {}): { weekly: Record<number, Array<{ start: string; end: string }>>; blockedDates: string[] } {
  const weekly: Record<number, Array<{ start: string; end: string }>> = {};
  const rawWeekly = body.weekly ?? body.availability ?? null;
  const addWindow = (day: number, start: any, end: any): void => {
    const s = parseTimeStr(start, 'availability start');
    const e = parseTimeStr(end, 'availability end');
    if (e.minutes <= s.minutes) throw new ApiError(400, 'availability end must be after start');
    (weekly[day] = weekly[day] || []).push({ start: s.str, end: e.str });
    if (weekly[day].length > 4) throw new ApiError(400, 'At most 4 availability windows per day');
  };
  if (Array.isArray(rawWeekly)) {
    for (const entry of rawWeekly) {
      const day = Number(entry?.day ?? entry?.weekday);
      if (!Number.isInteger(day) || day < 0 || day > 6) throw new ApiError(400, 'availability day must be 0 (Sun) to 6 (Sat)');
      if (entry.enabled === false) continue;
      addWindow(day, entry.start, entry.end);
    }
  } else if (rawWeekly && typeof rawWeekly === 'object') {
    for (const [key, value] of Object.entries(rawWeekly)) {
      const day = DAY_KEYS[String(key).toLowerCase().slice(0, 3)] ?? (/^[0-6]$/.test(key) ? Number(key) : null);
      if (day === null) throw new ApiError(400, `Unknown availability day: ${key}`);
      const windows = Array.isArray(value) ? value : [value];
      for (const w of windows) {
        if (!w || w.enabled === false) continue;
        addWindow(day, w.start, w.end);
      }
    }
  } else if (rawWeekly !== null) {
    throw new ApiError(400, 'weekly availability must be an object or array');
  }

  const rawBlocked = body.blocked_dates ?? body.blockedDates ?? [];
  if (!Array.isArray(rawBlocked)) throw new ApiError(400, 'blocked_dates must be an array of YYYY-MM-DD');
  if (rawBlocked.length > 90) throw new ApiError(400, 'At most 90 blocked dates');
  const blockedDates = [...new Set(rawBlocked.map((d: any) => parseDateStr(d, 'blocked_dates entry').str))].sort();
  return { weekly, blockedDates };
}

async function getAvailability(artisanId: string): Promise<{ configured: boolean; weekly: any; blockedDates: string[] }> {
  const snap = await fb.db.collection('privateArtisans').doc(artisanId).get();
  const schedule = snap.exists ? snap.data().availabilitySchedule : null;
  if (!schedule) return { configured: false, weekly: {}, blockedDates: [] };
  return {
    configured: true,
    weekly: schedule.weekly || {},
    blockedDates: schedule.blockedDates || [],
  };
}

async function setAvailability(artisanId: string, body: DocData): Promise<DocData> {
  const profileSnap = await fb.db.collection('artisanProfiles').doc(artisanId).get();
  if (!profileSnap.exists) throw new ApiError(404, 'Artisan profile not found. Register first.');
  const availability = normalizeAvailability(body || {});
  await fb.db.collection('privateArtisans').doc(artisanId).set({
    uid: artisanId, availabilitySchedule: availability, updatedAt: nowTs(),
  }, { merge: true });
  return { configured: true, ...availability };
}

/**
 * Can this artisan take a job at start for durationMinutes?
 * -> { ok: true } | { ok: false, reason, message, conflictJobId? }
 * Reasons: blocked_date | outside_availability | schedule_conflict.
 * Unconfigured availability = available any time (conflicts still apply).
 */
async function checkArtisanSlot(artisanId: string, start: any, durationMinutes: number = 120, { excludeJobId = null }: { excludeJobId?: string | null } = {}): Promise<any> {
  if (!start) return { ok: true };
  const end = new Date(start.getTime() + durationMinutes * 60_000);
  const availability = await getAvailability(artisanId);
  const localDate = lagosDateStr(start);
  if (availability.blockedDates.includes(localDate)) {
    return { ok: false, reason: 'blocked_date', message: `The artisan is unavailable on ${localDate} (blocked date).` };
  }
  if (availability.configured) {
    const windows = availability.weekly[lagosWeekday(start)] || availability.weekly[String(lagosWeekday(start))] || [];
    const startMin = lagosShifted(start).getUTCHours() * 60 + lagosShifted(start).getUTCMinutes();
    const endMin = startMin + durationMinutes;
    const fits = windows.some((w: any) => {
      const s = parseTimeStr(w.start).minutes;
      const e = parseTimeStr(w.end).minutes;
      return startMin >= s && endMin <= e;
    });
    if (!fits) {
      return {
        ok: false, reason: 'outside_availability',
        message: `The artisan is not available at ${formatLagos(start)} for ${durationMinutes} minutes.`,
      };
    }
  }
  const snap = await fb.db.collection('jobs').where('artisanId', '==', artisanId).get();
  for (const doc of snap.docs) {
    if (doc.id === excludeJobId) continue;
    const job = doc.data();
    if (!['matched', 'in_progress'].includes(job.status)) continue;
    const otherStart = toDate(job.scheduledFor || job.scheduled_for);
    if (!otherStart) continue;
    const otherEnd = new Date(otherStart.getTime() + (Number(job.durationMinutes) || 120) * 60_000);
    if (start < otherEnd && otherStart < end) {
      return {
        ok: false, reason: 'schedule_conflict', conflictJobId: doc.id,
        message: `The artisan already has a job scheduled at ${formatLagos(otherStart)} that overlaps this slot.`,
      };
    }
  }
  return { ok: true };
}

async function assertArtisanSlot(artisanId: string, start: any, durationMinutes: number, opts: { excludeJobId?: string | null } = {}): Promise<any> {
  const check = await checkArtisanSlot(artisanId, start, durationMinutes, opts);
  if (!check.ok) {
    throw new ApiError(
      409, check.message,
      check.reason === 'schedule_conflict' ? 'SCHEDULE_CONFLICT' : 'ARTISAN_UNAVAILABLE',
      { reason: check.reason, artisan_id: artisanId, ...(check.conflictJobId ? { conflict_job_id: check.conflictJobId } : {}) },
    );
  }
  return check;
}

/* ---------------- Recurring plans ---------------- */

const CADENCES = ['weekly', 'biweekly', 'monthly'];

/** Local date of occurrence `index` (0-based) for a plan anchor. Monthly
 *  clamps to month-end from the anchor day (31 Jan -> 28 Feb -> 31 Mar). */
function occurrenceDateStr(plan: DocData, index: number): string {
  const start = plan.startDate;
  if (plan.cadence === 'weekly') return addDaysToDateStr(start, 7 * index);
  if (plan.cadence === 'biweekly') return addDaysToDateStr(start, 14 * index);
  const { y, mo, d } = parseDateStr(start);
  const totalMonths = (mo - 1) + index;
  const year = y + Math.floor(totalMonths / 12);
  const month = (totalMonths % 12) + 1;
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const day = Math.min(d, lastDay);
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function planExhausted(plan: DocData, index: number, dateStr: string): boolean {
  if (plan.maxOccurrences && index >= plan.maxOccurrences) return true;
  if (plan.endDate && dateStr > plan.endDate) return true;
  return false;
}

/** Advance plan cursor past skipped/past/exhausted occurrences.
 *  Returns { index, dateStr } of the next generatable occurrence or null. */
function nextOccurrence(plan: DocData, { todayStr }: { todayStr: string }): { index: number; dateStr: string } | null {
  let index = Number(plan.nextOccurrenceIndex) || 0;
  const skipped = new Set(plan.skippedDates || []);
  // Bounded scan: weekly plans over years stay well under this.
  for (let guard = 0; guard < 600; guard++, index++) {
    const dateStr = occurrenceDateStr(plan, index);
    if (planExhausted(plan, index, dateStr)) return null;
    if (skipped.has(dateStr)) continue;
    if (dateStr < todayStr) continue; // missed while paused/down: never backfill
    return { index, dateStr };
  }
  return null;
}

function planView(id: string, p: DocData = {}): DocData {
  const next = p.status === 'active'
    ? nextOccurrence(p, { todayStr: lagosDateStr(new Date()) })
    : null;
  return {
    id, plan_id: id,
    client_id: p.clientId, artisan_id: p.artisanId,
    trade: p.trade || '', title: p.title || '', description: p.description || '',
    location: p.location || null, budget: Number(p.budget) || 0,
    org_id: p.orgId || null, property_id: p.propertyId || null,
    property_name: p.propertyName || null, booked_by: p.bookedBy || null,
    cadence: p.cadence, weekday: p.weekday, time_local: p.timeLocal,
    duration_minutes: Number(p.durationMinutes) || 120,
    start_date: p.startDate, end_date: p.endDate || null,
    max_occurrences: p.maxOccurrences || null,
    generated_count: Number(p.generatedCount) || 0,
    status: p.status,
    next_occurrence_date: next ? next.dateStr : null,
    next_occurrence_at: next ? localToUtc(next.dateStr, p.timeLocal).toISOString() : null,
    skipped_dates: p.skippedDates || [],
    source_job_id: p.sourceJobId || null,
    timezone: 'Africa/Lagos',
    created_at: toDate(p.createdAt)?.toISOString() || null,
    updated_at: toDate(p.updatedAt)?.toISOString() || null,
  };
}

async function loadPlan(planId: string): Promise<{ ref: any; plan: DocData }> {
  const ref = fb.db.collection('recurringPlans').doc(planId);
  const snap = await ref.get();
  if (!snap.exists) throw new ApiError(404, 'Recurring plan not found', 'PLAN_NOT_FOUND');
  return { ref, plan: snap.data() };
}

function assertPlanParty(plan: DocData, uid: string): void {
  if (plan.clientId !== uid && plan.artisanId !== uid) {
    throw new ApiError(403, 'You are not a party to this recurring plan.', 'PERMISSION_DENIED');
  }
}

async function createPlan(clientUid: string, body: DocData = {}): Promise<DocData> {
  const artisanId = body.artisan_id || body.artisanId;
  if (!artisanId) throw new ApiError(400, 'artisan_id is required');
  if (artisanId === clientUid) throw new ApiError(400, 'You cannot create a recurring plan with yourself.');
  await Safety.assertNotSuspended(clientUid);
  if (await Safety.isBlockedPair(clientUid, artisanId)) {
    throw new ApiError(403, 'You cannot create a recurring plan with this artisan because one of you has blocked the other.', 'BLOCKED');
  }
  const cadence = String(body.cadence || '').toLowerCase();
  if (!CADENCES.includes(cadence)) throw new ApiError(400, `cadence must be one of: ${CADENCES.join(', ')}`);
  const startDate = parseDateStr(body.start_date || body.startDate, 'start_date').str;
  const timeLocal = parseTimeStr(body.time_local || body.timeLocal || body.time, 'time_local').str;
  const endDate = body.end_date || body.endDate
    ? parseDateStr(body.end_date || body.endDate, 'end_date').str : null;
  if (endDate && endDate < startDate) throw new ApiError(400, 'end_date cannot be before start_date');
  let maxOccurrences = body.max_occurrences ?? body.maxOccurrences ?? null;
  if (maxOccurrences !== null && maxOccurrences !== '') {
    maxOccurrences = Number(maxOccurrences);
    if (!Number.isInteger(maxOccurrences) || maxOccurrences < 1 || maxOccurrences > 260) {
      throw new ApiError(400, 'max_occurrences must be a whole number between 1 and 260');
    }
  } else maxOccurrences = null;
  const firstAt = localToUtc(startDate, timeLocal);
  if (firstAt.getTime() < Date.now() - 60_000) {
    throw new ApiError(400, 'The first occurrence (start_date + time_local, Africa/Lagos) cannot be in the past');
  }
  if (firstAt.getTime() > Date.now() + HORIZON_DAYS * DAY_MS) {
    throw new ApiError(400, `start_date cannot be more than ${HORIZON_DAYS} days ahead`);
  }
  const { durationMinutes } = parseSchedule({ duration_minutes: body.duration_minutes ?? body.durationMinutes });

  // Source: a completed job with this artisan, or a favorite. Either way the
  // artisan must exist and be verified before a plan can be proposed.
  const profileSnap = await fb.db.collection('artisanProfiles').doc(artisanId).get();
  if (!profileSnap.exists) throw new ApiError(404, 'Artisan not found', 'ARTISAN_NOT_FOUND');
  const profile = profileSnap.data();
  if (!(profile.isVerified || profile.verified)) {
    throw new ApiError(409, 'This artisan is not verified yet.', 'ARTISAN_NOT_VERIFIED');
  }
  let sourceJob: any = null;
  const sourceJobId = body.source_job_id || body.sourceJobId || null;
  if (sourceJobId) {
    const snap = await fb.db.collection('jobs').doc(sourceJobId).get();
    if (!snap.exists) throw new ApiError(404, 'Source job not found', 'JOB_NOT_FOUND');
    sourceJob = snap.data();
    if (sourceJob.clientId !== clientUid) throw new ApiError(403, 'Source job is not yours.', 'PERMISSION_DENIED');
    if (sourceJob.artisanId !== artisanId) throw new ApiError(400, 'Source job was not with this artisan.');
  }
  const trade = String(body.trade_needed || body.trade || sourceJob?.trade || profile.trade || '').trim();
  const description = String(body.description ?? sourceJob?.description ?? '').trim();
  if (!trade) throw new ApiError(400, 'trade is required');
  if (!description) throw new ApiError(400, 'description is required');
  const budgetRaw = body.budget ?? body.job_value ?? sourceJob?.locked_job_value ?? sourceJob?.budget;
  const budget = Number(budgetRaw);
  if (!Number.isFinite(budget) || budget <= 0 || budget > 100_000_000) {
    throw new ApiError(400, 'budget must be a positive amount within the supported job value');
  }
  // Org plan (optional): per-visit budget is checked against the booker's
  // limits at plan creation; occurrences inherit org/property stamps.
  const amountKobo = Math.round(budget * 100);
  const orgContext = await Organizations.resolveBookingContext(clientUid, body, {
    mode: 'recurring', amountKobo,
  });
  if (orgContext?.approvalRequired) {
    return { approval_required: true, approval: orgContext.approval };
  }
  const plan = {
    clientId: clientUid, artisanId,
    ...(orgContext ? {
      orgId: orgContext.orgId, propertyId: orgContext.propertyId,
      propertyName: orgContext.property.name, bookedBy: clientUid,
      budgetKobo: amountKobo, orgApprovalRequestId: orgContext.approvalId || null,
    } : {}),
    trade, title: String(body.title || sourceJob?.title || `${trade} recurring visit`).trim().slice(0, 100),
    description: description.slice(0, 5000),
    location: orgContext ? orgContext.location : (body.location_details ?? body.location ?? sourceJob?.location_details ?? sourceJob?.location ?? null),
    budget, cadence, weekday: weekdayOfDateStr(startDate), timeLocal,
    durationMinutes: durationMinutes || 120,
    startDate, endDate, maxOccurrences,
    generatedCount: 0, nextOccurrenceIndex: 0, skippedDates: [],
    status: 'pending_artisan', sourceJobId,
    createdAt: nowTs(), updatedAt: nowTs(),
  };
  const ref = await fb.db.collection('recurringPlans').add(plan);
  await Organizations.markApprovalConsumed(orgContext, null as any);
  await notify(artisanId, {
    type: 'recurring_plan_proposed',
    message: `A client proposed a ${cadence} recurring ${trade} plan starting ${startDate}. Review it in the app.`,
    extra: { planId: ref.id },
  });
  return planView(ref.id, plan);
}

async function respondToPlan(planId: string, artisanUid: string, accept: boolean): Promise<DocData> {
  const { ref, plan } = await loadPlan(planId);
  if (plan.artisanId !== artisanUid) throw new ApiError(403, 'Only the plan artisan can respond.', 'PERMISSION_DENIED');
  if (plan.status !== 'pending_artisan') throw new ApiError(409, `Plan is ${plan.status}; it cannot be responded to.`, 'PLAN_NOT_PENDING');
  if (!accept) {
    await ref.update({ status: 'declined', updatedAt: nowTs() });
    await notify(plan.clientId, {
      type: 'recurring_plan_declined',
      message: `The artisan declined your ${plan.cadence} recurring ${plan.trade} plan.`,
      extra: { planId },
    });
    return planView(planId, { ...plan, status: 'declined' });
  }
  const profileSnap = await fb.db.collection('artisanProfiles').doc(artisanUid).get();
  const profile = profileSnap.exists ? profileSnap.data() : {};
  if (!(profile.isVerified || profile.verified)) {
    throw new ApiError(409, 'You must be verified to accept a recurring plan.', 'ARTISAN_NOT_VERIFIED');
  }
  const next = nextOccurrence(plan, { todayStr: lagosDateStr(new Date()) });
  if (!next) throw new ApiError(409, 'This plan has no future occurrences left.', 'PLAN_EXHAUSTED');
  await assertArtisanSlot(artisanUid, localToUtc(next.dateStr, plan.timeLocal), plan.durationMinutes || 120);
  await ref.update({ status: 'active', acceptedAt: nowTs(), updatedAt: nowTs() });
  await notify(plan.clientId, {
    type: 'recurring_plan_accepted',
    message: `Your ${plan.cadence} recurring ${plan.trade} plan was accepted. Each visit is created automatically; you pay per visit through escrow.`,
    extra: { planId },
  });
  // Generate the first occurrence immediately if it is inside the window.
  await generateOccurrences(new Date()).catch((err) => Logger.error(`Plan generation after accept failed: ${err.message}`));
  const fresh = await ref.get();
  return planView(planId, fresh.data());
}

async function setPlanStatus(planId: string, uid: string, action: string): Promise<DocData> {
  const { ref, plan } = await loadPlan(planId);
  assertPlanParty(plan, uid);
  const isClient = plan.clientId === uid;
  if (action === 'cancel') {
    if (['cancelled', 'declined', 'completed'].includes(plan.status)) {
      throw new ApiError(409, `Plan is already ${plan.status}.`, 'PLAN_CLOSED');
    }
    await ref.update({ status: 'cancelled', cancelledBy: uid, updatedAt: nowTs() });
    // Generated but unpaid occurrences are cancelled; paid ones untouched.
    const snap = await fb.db.collection('jobs').where('recurringPlanId', '==', planId).get();
    let cancelledJobs = 0;
    for (const doc of snap.docs) {
      const job = doc.data();
      if (['open', 'matched'].includes(job.status) && ['unfunded', 'pending'].includes(job.escrowStatus || 'unfunded')) {
        await doc.ref.update({ status: 'cancelled', cancelReason: 'recurring_plan_cancelled', updatedAt: nowTs() });
        cancelledJobs++;
      }
    }
    const other = isClient ? plan.artisanId : plan.clientId;
    await notify(other, {
      type: 'recurring_plan_cancelled',
      message: `The ${plan.cadence} recurring ${plan.trade} plan was cancelled. Unpaid upcoming visits were cancelled; paid visits are unaffected.`,
      extra: { planId },
    });
    return { ...planView(planId, { ...plan, status: 'cancelled' }), cancelled_unpaid_occurrences: cancelledJobs };
  }
  if (!isClient) throw new ApiError(403, 'Only the client can pause, resume or skip a plan. Either party can cancel.', 'PERMISSION_DENIED');
  if (action === 'pause') {
    if (plan.status !== 'active') throw new ApiError(409, `Plan is ${plan.status}; only an active plan can pause.`, 'PLAN_NOT_ACTIVE');
    await ref.update({ status: 'paused', updatedAt: nowTs() });
    return planView(planId, { ...plan, status: 'paused' });
  }
  if (action === 'resume') {
    if (plan.status !== 'paused') throw new ApiError(409, `Plan is ${plan.status}; only a paused plan can resume.`, 'PLAN_NOT_PAUSED');
    await ref.update({ status: 'active', updatedAt: nowTs() });
    await generateOccurrences(new Date()).catch((err) => Logger.error(`Plan generation after resume failed: ${err.message}`));
    const fresh = await ref.get();
    return planView(planId, fresh.data());
  }
  if (action === 'skip-next') {
    if (!['active', 'paused'].includes(plan.status)) throw new ApiError(409, `Plan is ${plan.status}; nothing to skip.`, 'PLAN_NOT_ACTIVE');
    const next = nextOccurrence(plan, { todayStr: lagosDateStr(new Date()) });
    if (!next) throw new ApiError(409, 'This plan has no future occurrences left.', 'PLAN_EXHAUSTED');
    const skippedDates = [...new Set([...(plan.skippedDates || []), next.dateStr])].sort();
    await ref.update({ skippedDates, updatedAt: nowTs() });
    await notify(plan.artisanId, {
      type: 'recurring_visit_skipped',
      message: `The client skipped the ${next.dateStr} recurring ${plan.trade} visit.`,
      extra: { planId },
    });
    return { ...planView(planId, { ...plan, skippedDates }), skipped_date: next.dateStr };
  }
  throw new ApiError(400, `Unknown plan action: ${action}`);
}

async function listPlans(uid: string): Promise<DocData[]> {
  const [asClient, asArtisan] = await Promise.all([
    fb.db.collection('recurringPlans').where('clientId', '==', uid).get(),
    fb.db.collection('recurringPlans').where('artisanId', '==', uid).get(),
  ]);
  const byId = new Map<string, any>();
  [...asClient.docs, ...asArtisan.docs].forEach((d: any) => byId.set(d.id, d));
  return [...byId.values()].map((d: any) => planView(d.id, d.data()));
}

/**
 * Generate occurrence jobs due within GENERATE_AHEAD_DAYS for active plans.
 * Idempotent: deterministic job id occ_<planId>_<date> claimed in a
 * transaction, plan cursor advanced in the same transaction. Each occurrence
 * is a normal directly-matched job with its own escrow checkout — the client
 * pays per visit, nothing is auto-charged. Occurrences whose slot conflicts
 * with the artisan's availability/calendar are skipped with notice to both.
 */
async function generateOccurrences(nowDate: Date = new Date()): Promise<{ generated: number; skipped: number; errors: Array<{ planId: string; error: string }> }> {
  const todayStr = lagosDateStr(nowDate);
  const windowEndStr = addDaysToDateStr(todayStr, GENERATE_AHEAD_DAYS);
  const snap = await fb.db.collection('recurringPlans').where('status', '==', 'active').get();
  let generated = 0; let skipped = 0; const errors: Array<{ planId: string; error: string }> = [];
  for (const planDoc of snap.docs) {
    try {
      // One plan may have several occurrences inside the window (weekly = 2).
      for (let guard = 0; guard < 10; guard++) {
        const fresh = await planDoc.ref.get();
        if (!fresh.exists || fresh.data().status !== 'active') break;
        const plan = fresh.data();
        const next = nextOccurrence(plan, { todayStr });
        if (!next) {
          await planDoc.ref.update({ status: 'completed', updatedAt: nowTs() });
          break;
        }
        if (next.dateStr > windowEndStr) break;
        const scheduledFor = localToUtc(next.dateStr, plan.timeLocal);
        const jobId = `occ_${planDoc.id}_${next.dateStr}`;
        const jobRef = fb.db.collection('jobs').doc(jobId);
        const existing = await jobRef.get();
        if (existing.exists) {
          // Already generated (cursor lagging): just advance.
          await planDoc.ref.update({ nextOccurrenceIndex: next.index + 1, updatedAt: nowTs() });
          continue;
        }
        if (scheduledFor.getTime() < nowDate.getTime() - 60_000) {
          await planDoc.ref.update({ nextOccurrenceIndex: next.index + 1, updatedAt: nowTs() });
          continue; // slot already passed today; never create a past job
        }
        const blockedPair = await Safety.isBlockedPair(plan.clientId, plan.artisanId).catch(() => false);
        const slot = blockedPair
          ? { ok: false, message: 'the client and artisan have blocked each other' }
          : await checkArtisanSlot(plan.artisanId, scheduledFor, plan.durationMinutes || 120);
        if (!slot.ok) {
          await planDoc.ref.update({
            nextOccurrenceIndex: next.index + 1,
            skippedDates: [...new Set([...(plan.skippedDates || []), next.dateStr])].sort(),
            updatedAt: nowTs(),
          });
          skipped++;
          await Promise.all([
            notify(plan.clientId, {
              type: 'recurring_visit_skipped',
              message: `Your ${next.dateStr} recurring ${plan.trade} visit was skipped: ${slot.message}`,
              extra: { planId: planDoc.id },
            }),
            notify(plan.artisanId, {
              type: 'recurring_visit_skipped',
              message: `The ${next.dateStr} recurring ${plan.trade} visit was skipped because it conflicts with your availability/calendar.`,
              extra: { planId: planDoc.id },
            }),
          ]);
          continue;
        }
        const paymentDeadline = new Date(Math.max(
          scheduledFor.getTime() - 2 * 60 * 60 * 1000,
          Math.min(scheduledFor.getTime(), nowDate.getTime() + 60 * 60 * 1000),
        ));
        let created = false;
        await fb.db.runTransaction(async (tx: any) => {
          const [jobSnap, planSnap] = await Promise.all([tx.get(jobRef), tx.get(planDoc.ref)]);
          if (jobSnap.exists || !planSnap.exists || planSnap.data().status !== 'active') return;
          if ((Number(planSnap.data().nextOccurrenceIndex) || 0) > next.index) return;
          tx.set(jobRef, {
            clientId: plan.clientId, client_id: plan.clientId,
            artisanId: plan.artisanId, artisan_id: plan.artisanId,
            trade: plan.trade, trade_needed: plan.trade,
            title: plan.title, description: plan.description,
            location: plan.location, location_details: plan.location,
            urgency: 'Scheduled',
            scheduledFor, scheduled_for: scheduledFor,
            scheduledLocal: { date: next.dateStr, time: plan.timeLocal, timezone: 'Africa/Lagos' },
            durationMinutes: plan.durationMinutes || 120,
            budget: plan.budget, job_value: plan.budget, locked_job_value: plan.budget,
            photos: [],
            status: 'matched',
            escrowStatus: 'unfunded', escrow_status: 'unfunded',
            tracking_state: 'awaiting_departure',
            ...(plan.orgId ? {
              orgId: plan.orgId, propertyId: plan.propertyId,
              propertyName: plan.propertyName || null, bookedBy: plan.bookedBy || plan.clientId,
              budgetKobo: plan.budgetKobo || Math.round(Number(plan.budget) * 100),
            } : {}),
            recurringPlanId: planDoc.id, occurrenceKey: `${planDoc.id}:${next.dateStr}`,
            occurrenceDate: next.dateStr, paymentDeadline,
            createdAt: nowTs(), updatedAt: nowTs(),
          });
          const matchId = `${jobId}_${plan.artisanId}`;
          tx.set(fb.db.collection('matches').doc(matchId), {
            matchId, jobId, clientId: plan.clientId, artisanId: plan.artisanId,
            status: 'accepted', score: null, recurringPlanId: planDoc.id,
            createdAt: nowTs(), updatedAt: nowTs(),
          }, { merge: true });
          tx.update(planDoc.ref, {
            nextOccurrenceIndex: next.index + 1,
            generatedCount: (Number(planSnap.data().generatedCount) || 0) + 1,
            lastGeneratedDate: next.dateStr, updatedAt: nowTs(),
          });
          created = true;
        });
        if (created) {
          generated++;
          await Promise.all([
            notify(plan.clientId, {
              type: 'recurring_visit_created',
              message: `Your recurring ${plan.trade} visit on ${formatLagos(scheduledFor)} is booked. Pay through escrow to confirm it — payment is per visit, never auto-charged.`,
              jobId, trade: plan.trade, amount: plan.budget, extra: { planId: planDoc.id },
            }),
            notify(plan.artisanId, {
              type: 'job_assigned',
              message: `Recurring ${plan.trade} visit scheduled for ${formatLagos(scheduledFor)}.`,
              jobId, trade: plan.trade, amount: plan.budget, extra: { planId: planDoc.id },
            }),
          ]);
        }
      }
    } catch (err: any) {
      Logger.error(`Recurring generation failed for plan ${planDoc.id}: ${err.message}`);
      errors.push({ planId: planDoc.id, error: err.message });
    }
  }
  return { generated, skipped, errors };
}

/** Unpaid recurring occurrences past their payment deadline auto-cancel. */
async function expireUnpaidOccurrences(nowDate: Date = new Date()): Promise<{ expired: number; errors: Array<{ jobId: string; error: string }> }> {
  const snap = await fb.db.collection('jobs').where('paymentDeadline', '<=', nowDate).get();
  let expired = 0; const errors: Array<{ jobId: string; error: string }> = [];
  for (const doc of snap.docs) {
    const job = doc.data();
    try {
      if (!job.recurringPlanId) continue;
      if (!['open', 'matched'].includes(job.status)) continue;
      if (!['unfunded', 'pending'].includes(job.escrowStatus || 'unfunded')) continue;
      if (job.openDisputeId) continue;
      await doc.ref.update({
        status: 'cancelled', cancelReason: 'recurring_occurrence_unpaid', updatedAt: nowTs(),
      });
      expired++;
      await Promise.all([
        notify(job.clientId, {
          type: 'recurring_visit_expired',
          message: `Your recurring ${job.trade} visit on ${job.occurrenceDate || ''} was cancelled because escrow payment was not completed in time. Your plan continues with the next visit.`,
          jobId: doc.id, trade: job.trade, extra: { planId: job.recurringPlanId },
        }),
        notify(job.artisanId, {
          type: 'recurring_visit_expired',
          message: `The recurring ${job.trade} visit on ${job.occurrenceDate || ''} was cancelled: the client did not complete escrow payment in time.`,
          jobId: doc.id, trade: job.trade, extra: { planId: job.recurringPlanId },
        }),
      ]);
    } catch (err: any) {
      errors.push({ jobId: doc.id, error: err.message });
    }
  }
  return { expired, errors };
}

/**
 * Day-before (<=24h, >2h out) and 2-hours-before reminders to both parties.
 * Deduped per kind + scheduled instant via the notification log, so cron
 * re-runs and reschedules behave correctly.
 */
async function sendJobReminders(nowDate: Date = new Date()): Promise<{ sent: number; errors: Array<{ jobId: string; error: string }> }> {
  const snap = await fb.db.collection('jobs')
    .where('scheduledFor', '>', nowDate)
    .where('scheduledFor', '<=', new Date(nowDate.getTime() + DAY_MS))
    .get();
  let sent = 0; const errors: Array<{ jobId: string; error: string }> = [];
  for (const doc of snap.docs) {
    const job = doc.data();
    try {
      if (!['open', 'matched', 'in_progress'].includes(job.status)) continue;
      if (['RELEASED', 'REFUNDED', 'SPLIT_SETTLED'].includes(job.escrowStatus)) continue;
      const scheduledFor = toDate(job.scheduledFor);
      if (!scheduledFor) continue;
      const untilMs = scheduledFor.getTime() - nowDate.getTime();
      const kind = untilMs <= 2 * 60 * 60 * 1000 ? 'two_hours_before' : 'day_before';
      const when = formatLagos(scheduledFor);
      const recipients = [...new Set([job.clientId, job.artisanId].filter(Boolean))];
      for (const uid of recipients) {
        const result = await notify(uid, {
          type: 'job_reminder',
          message: kind === 'two_hours_before'
            ? `Reminder: your ${job.trade} job is in about 2 hours — ${when}.`
            : `Reminder: your ${job.trade} job is scheduled for ${when}.`,
          jobId: doc.id, trade: job.trade, when,
          dedupeState: `${kind}:${scheduledFor.toISOString()}`,
          extra: { reminderKind: kind, scheduled_for: scheduledFor.toISOString() },
        });
        if (result && !result.deduped && result.status !== 'error') sent++;
      }
    } catch (err: any) {
      errors.push({ jobId: doc.id, error: err.message });
    }
  }
  return { sent, errors };
}

export {
  HORIZON_DAYS, GENERATE_AHEAD_DAYS, CADENCES,
  lagosDateStr, lagosTimeStr, lagosWeekday, localToUtc, addDaysToDateStr,
  weekdayOfDateStr, formatLagos, toDate, parseSchedule, noResponseDeadlineFor,
  normalizeAvailability, getAvailability, setAvailability,
  checkArtisanSlot, assertArtisanSlot,
  occurrenceDateStr, nextOccurrence, planView, loadPlan, assertPlanParty,
  createPlan, respondToPlan, setPlanStatus, listPlans,
  generateOccurrences, expireUnpaidOccurrences, sendJobReminders,
};
