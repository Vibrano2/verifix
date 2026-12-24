import * as crypto from 'crypto';
import { fb, DocData } from '../db';
import { ApiError } from '../errors';
import { Logger } from '../logger';
import { toIso, notify, analytics } from '../helpers';
import * as Notifications from './notifications';
import * as Trust from './trust';

/**
 * Safety toolkit. Honest scope: Artiva alerts its admin team and the user's
 * own emergency contacts. Artiva is NOT connected to police or any
 * emergency service — copy everywhere says so and shows 112 as static info.
 *
 * Storage (all backend-only; Firestore rules deny client access):
 * - emergencyContacts/{id}   {ownerUid, name, phone (234…), relationship,
 *                             whatsappOptOut} — own-only, max 3 per user.
 * - jobShareLinks/{linkId}   {jobId, createdBy, expiresAt, revokedAt,
 *                             viewCount, lastViewedAt}. Token is an HMAC
 *                             signature over linkId+jobId+expiry; revoking
 *                             the doc kills the link immediately.
 * - safetyShareLinkViews/{id} append-only view log (hashed viewer, no PII).
 * - safetyJobs/{jobId}       arrival-code rotation counter + attempt state
 *                             + safety timeline events (SOS events are
 *                             filtered out for the counterparty).
 * - safetyIncidents/{id}     SOS incidents + alert delivery record.
 * - safetyReports/{id}       user reports for the admin queue.
 * - userBlocks/{blocker_blocked}
 * - jobLocations/{jobId_uid} opt-in live location (latest + capped trail),
 *                             expires at job end + 1h, cron-deleted.
 * - safetyAuditLog/{id}      admin safety actions.
 */

const now = () => fb.FieldValue.serverTimestamp();
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

const MAX_EMERGENCY_CONTACTS = 3;
const SHARE_LINK_DEFAULT_HOURS = 24;
const SHARE_LINK_MAX_HOURS = 72;
const ARRIVAL_CODE_MAX_ATTEMPTS = 5;
const ARRIVAL_CODE_LOCK_MINUTES = 15;
const SOS_MAX_PER_HOUR = 3;
const REPORT_MAX_PER_DAY = 10;
const LOCATION_TRAIL_CAP = 50;
const LOCATION_EARLY_WINDOW_MS = 2 * HOUR_MS; // sharing opens 2h before slot
const LOCATION_GRACE_MS = HOUR_MS; // expires job end + 1h
const REPORT_CATEGORIES = ['harassment', 'fraud', 'safety', 'spam', 'other'];
const ACTIVE_JOB_STATUSES = ['matched', 'in_progress'];
const FUNDED_ESCROW_STATES = ['HELD', 'DISBURSED_PARTIAL'];

// Per-boot fallback secrets fail closed on restart (links/codes rotate);
// set SAFETY_LINK_SECRET / SAFETY_CODE_SECRET (or FILE_LINK_SECRET) in
// production so they survive restarts.
const linkSecret = process.env.SAFETY_LINK_SECRET || process.env.FILE_LINK_SECRET
  || crypto.randomBytes(32).toString('hex');
const codeSecret = process.env.SAFETY_CODE_SECRET || process.env.FILE_LINK_SECRET
  || crypto.randomBytes(32).toString('hex');
if (!process.env.SAFETY_LINK_SECRET && !process.env.FILE_LINK_SECRET
  && process.env.NODE_ENV === 'production') {
  Logger.warn('[safety] SAFETY_LINK_SECRET/FILE_LINK_SECRET not set; share links and arrival codes will rotate on restart.');
}

function toDate(value: any): any {
  if (!value) return null;
  if (value instanceof Date) return value;
  if (typeof value.toDate === 'function') return value.toDate();
  if (typeof value._seconds === 'number') return new Date(value._seconds * 1000);
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

const cleanText = (value: any, max: any): string => String(value ?? '').trim().slice(0, max);

async function loadJob(jobId: any): Promise<any> {
  const ref = fb.db.collection('jobs').doc(jobId);
  const snap = await ref.get();
  if (!snap.exists) throw new ApiError(404, 'Job not found', 'JOB_NOT_FOUND');
  return { ref, job: snap.data() };
}

function participantRole(job: any, uid: any): string | null {
  if (job.clientId === uid) return 'client';
  if (job.artisanId && job.artisanId === uid) return 'artisan';
  return null;
}

function assertParticipant(job: any, uid: any): string {
  const role = participantRole(job, uid);
  if (!role) throw new ApiError(403, 'You are not a participant in this job.', 'PERMISSION_DENIED');
  return role;
}

async function displayName(uid: any): Promise<any> {
  if (!uid) return null;
  const [userSnap, profSnap] = await Promise.all([
    fb.db.collection('users').doc(uid).get(),
    fb.db.collection('artisanProfiles').doc(uid).get(),
  ]);
  const user = userSnap.exists ? userSnap.data() : {};
  const prof = profSnap.exists ? profSnap.data() : {};
  const first = user.first_name || user.firstName || prof.first_name || prof.firstName
    || (prof.name ? String(prof.name).split(' ')[0] : null)
    || (user.name ? String(user.name).split(' ')[0] : null);
  const full = prof.name || user.name
    || [user.first_name || user.firstName, user.last_name || user.lastName].filter(Boolean).join(' ')
    || first;
  return { first_name: first || null, name: full || null, profile: prof, user };
}

/** City/area only — never a street address, even from free-text locations. */
function areaOf(job: DocData): string | null {
  if (job.catalogueCity) return String(job.catalogueCity).slice(0, 80);
  const loc = job.location_details || job.location;
  if (loc && typeof loc === 'object') {
    const area = [loc.area, loc.lga, loc.city, loc.state].filter(Boolean).join(', ');
    return area ? area.slice(0, 120) : null;
  }
  if (typeof loc === 'string') {
    // Free text may be a full address; only a trailing "(City)" is safe.
    const m = /\(([^)]+)\)\s*$/.exec(loc.trim());
    return m ? m[1].trim().slice(0, 80) : null;
  }
  return null;
}

/* ---------------- Emergency contacts ---------------- */

function contactView(id: any, c: DocData): DocData {
  return {
    id,
    name: c.name,
    phone: c.phone ? `+${c.phone}` : null,
    phone_last4: c.phone ? c.phone.slice(-4) : null,
    relationship: c.relationship || '',
    whatsapp_opt_out: c.whatsappOptOut === true,
    created_at: toIso(c.createdAt),
    updated_at: toIso(c.updatedAt),
  };
}

function parseContactFields(body: any = {}, existing: any = null): DocData {
  const name = cleanText(body.name ?? existing?.name, 80);
  if (!name) throw new ApiError(400, 'name is required', 'CONTACT_NAME_REQUIRED');
  const rawPhone = body.phone ?? existing?.phone;
  const phone = Notifications.normalizePhoneNG(rawPhone);
  if (!phone) {
    throw new ApiError(400, 'phone must be a valid Nigerian mobile number (e.g. 0803 000 0000).', 'INVALID_PHONE');
  }
  const relationship = cleanText(body.relationship ?? existing?.relationship ?? '', 40);
  return { name, phone, relationship };
}

async function listEmergencyContacts(uid: any): Promise<DocData[]> {
  const snap = await fb.db.collection('emergencyContacts')
    .where('ownerUid', '==', uid).limit(10).get();
  return snap.docs
    .map((d: any) => contactView(d.id, d.data()))
    .sort((a: any, b: any) => String(a.created_at || '').localeCompare(String(b.created_at || '')));
}

async function createEmergencyContact(uid: any, body: any = {}): Promise<DocData> {
  const fields = parseContactFields(body);
  const existing = await fb.db.collection('emergencyContacts')
    .where('ownerUid', '==', uid).limit(10).get();
  if (existing.size >= MAX_EMERGENCY_CONTACTS) {
    throw new ApiError(
      409,
      `You can save at most ${MAX_EMERGENCY_CONTACTS} emergency contacts. Remove one first.`,
      'CONTACT_LIMIT',
    );
  }
  if (existing.docs.some((d: any) => d.data().phone === fields.phone)) {
    throw new ApiError(409, 'That phone number is already one of your emergency contacts.', 'CONTACT_EXISTS');
  }
  const ref = await fb.db.collection('emergencyContacts').add({
    ownerUid: uid, ...fields, whatsappOptOut: false, createdAt: now(), updatedAt: now(),
  });
  return contactView(ref.id, { ...fields, whatsappOptOut: false, createdAt: new Date() });
}

async function loadOwnContact(uid: any, contactId: any): Promise<any> {
  const ref = fb.db.collection('emergencyContacts').doc(contactId);
  const snap = await ref.get();
  // Own-only, and indistinguishable from missing for other users.
  if (!snap.exists || snap.data().ownerUid !== uid) {
    throw new ApiError(404, 'Emergency contact not found', 'CONTACT_NOT_FOUND');
  }
  return { ref, contact: snap.data() };
}

async function updateEmergencyContact(uid: any, contactId: any, body: any = {}): Promise<DocData> {
  const { ref, contact } = await loadOwnContact(uid, contactId);
  const fields = parseContactFields(body, contact);
  const phoneChanged = fields.phone !== contact.phone;
  await ref.update({
    ...fields,
    // A new number has not opted out; the old number's STOP stays with it
    // only via its own contact record.
    ...(phoneChanged ? { whatsappOptOut: false } : {}),
    updatedAt: now(),
  });
  return contactView(contactId, { ...contact, ...fields });
}

async function deleteEmergencyContact(uid: any, contactId: any): Promise<DocData> {
  const { ref } = await loadOwnContact(uid, contactId);
  await ref.delete();
  return { id: contactId, deleted: true };
}

/* ---------------- Safety timeline ---------------- */

const TIMELINE_CAP = 100;

/** Append a safety timeline event for a job (best-effort, never throws). */
async function recordSafetyEvent(jobId: any, type: any, actorUid: any, meta: any = {}): Promise<void> {
  try {
    const ref = fb.db.collection('safetyJobs').doc(jobId);
    await fb.db.runTransaction(async (tx: any) => {
      const snap = await tx.get(ref);
      const data = snap.exists ? snap.data() : { jobId, timeline: [] };
      const timeline = [...(Array.isArray(data.timeline) ? data.timeline : []),
        { type, actorUid: actorUid || null, at: new Date().toISOString(), ...meta }]
        .slice(-TIMELINE_CAP);
      tx.set(ref, { ...data, jobId, timeline, updatedAt: now() }, { merge: true });
    });
  } catch (err: any) {
    Logger.warn(`Safety event ${type} for job ${jobId} failed: ${err.message}`);
  }
}

/** Work-done / completion check-out events (called from job routes). */
async function recordCheckoutEvent(jobId: any, type: any, actorUid: any): Promise<void> {
  await recordSafetyEvent(jobId, type, actorUid);
  if (type === 'client_confirmed_completion') {
    // Location sharing expires 1h after job end.
    const expiresAt = new Date(Date.now() + LOCATION_GRACE_MS);
    const snap = await fb.db.collection('jobLocations').where('jobId', '==', jobId).get()
      .catch(() => null);
    for (const doc of snap?.docs || []) {
      await doc.ref.update({ sharing: false, expiresAt, updatedAt: now() }).catch(() => {});
    }
  }
}

/* ---------------- Share job status link ---------------- */

function shareSignature(linkId: any, jobId: any, exp: any): string {
  return crypto.createHmac('sha256', linkSecret)
    .update(`${linkId}.${jobId}.${exp}`).digest('hex');
}

function shareUrl(token: any): string {
  const frontend = (process.env.FRONTEND_URL || '').replace(/\/$/, '');
  return frontend ? `${frontend}/job-status/${token}` : `/job-status/${token}`;
}

async function createShareLink(jobId: any, uid: any, body: any = {}): Promise<DocData> {
  const { job } = await loadJob(jobId);
  assertParticipant(job, uid);
  let hours = Number(body.expires_in_hours ?? body.expiresInHours ?? SHARE_LINK_DEFAULT_HOURS);
  if (!Number.isFinite(hours) || hours <= 0) hours = SHARE_LINK_DEFAULT_HOURS;
  hours = Math.min(hours, SHARE_LINK_MAX_HOURS);
  const expiresAt = new Date(Date.now() + hours * HOUR_MS);
  const ref = fb.db.collection('jobShareLinks').doc(crypto.randomBytes(12).toString('hex'));
  const linkId = ref.id;
  await ref.set({
    jobId, createdBy: uid, expiresAt, revokedAt: null,
    viewCount: 0, lastViewedAt: null, createdAt: now(), updatedAt: now(),
  });
  const token = `${linkId}.${expiresAt.getTime()}.${shareSignature(linkId, jobId, expiresAt.getTime())}`;
  await recordSafetyEvent(jobId, 'share_link_created', uid, { linkId });
  return {
    link_id: linkId,
    token,
    url: shareUrl(token),
    expires_at: expiresAt.toISOString(),
    expires_in_hours: hours,
  };
}

async function listShareLinks(jobId: any, uid: any): Promise<DocData[]> {
  const { job } = await loadJob(jobId);
  assertParticipant(job, uid);
  const snap = await fb.db.collection('jobShareLinks').where('jobId', '==', jobId).limit(50).get();
  return snap.docs
    .filter((d: any) => d.data().createdBy === uid)
    .map((d: any) => {
      const link = d.data();
      const expiresAt = toDate(link.expiresAt);
      return {
        link_id: d.id,
        expires_at: toIso(link.expiresAt),
        revoked: Boolean(link.revokedAt),
        expired: Boolean(expiresAt && expiresAt < new Date()),
        view_count: Number(link.viewCount || 0),
        last_viewed_at: toIso(link.lastViewedAt),
        created_at: toIso(link.createdAt),
      };
    })
    .sort((a: any, b: any) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
}

async function revokeShareLink(jobId: any, uid: any, linkId: any): Promise<DocData> {
  const { job } = await loadJob(jobId);
  assertParticipant(job, uid);
  const ref = fb.db.collection('jobShareLinks').doc(linkId);
  const snap = await ref.get();
  if (!snap.exists || snap.data().jobId !== jobId || snap.data().createdBy !== uid) {
    throw new ApiError(404, 'Share link not found', 'SHARE_LINK_NOT_FOUND');
  }
  if (!snap.data().revokedAt) {
    await ref.update({ revokedAt: now(), revokedBy: uid, updatedAt: now() });
    await recordSafetyEvent(jobId, 'share_link_revoked', uid, { linkId });
  }
  return { link_id: linkId, revoked: true };
}

function publicTimeline(job: any, safety: any): DocData[] {
  const events: DocData[] = [];
  const push = (type: any, label: any, at: any) => {
    const d = toDate(at);
    if (d) events.push({ type, label, at: d.toISOString() });
  };
  push('job_booked', 'Job booked on Artiva', job.createdAt || job.created_at);
  push('scheduled', 'Scheduled time', job.scheduledFor || job.scheduled_for);
  push('artisan_en_route', 'Artisan on the way', job.trackingStartedAt);
  push('artisan_arrived', 'Artisan arrived (arrival confirmed)', job.trackingArrivedAt);
  const stored = Array.isArray(safety?.timeline) ? safety.timeline : [];
  for (const e of stored) {
    if (e.type === 'work_done') push('work_done', 'Artisan marked work done', e.at);
    if (e.type === 'client_confirmed_completion') push('completed', 'Client confirmed completion', e.at);
  }
  if (job.status === 'completed') push('completed', 'Job completed', job.completedAt);
  if (job.status === 'cancelled') push('cancelled', 'Job cancelled', job.updatedAt);
  const seen = new Set();
  return events
    .filter((e: any) => {
      const key = `${e.type}|${e.at}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .sort((a: any, b: any) => a.at.localeCompare(b.at));
}

const STATUS_LABELS: Record<string, string> = {
  open: 'Waiting for an artisan',
  matched: 'Artisan matched',
  in_progress: 'Work in progress',
  completed: 'Completed',
  cancelled: 'Cancelled',
  refunded: 'Refunded',
};

/** Public, no-login job status for a trusted person holding the link. */
async function viewSharedJob(token: any, viewerMeta: any = {}): Promise<DocData> {
  const parts = String(token || '').split('.');
  const notFound = () => new ApiError(404, 'This job status link is invalid, expired, or was revoked.', 'SHARE_LINK_INVALID');
  if (parts.length !== 3) throw notFound();
  const [linkId, expRaw, sig] = parts;
  const exp = Number(expRaw);
  if (!linkId || !Number.isFinite(exp) || exp < Date.now()) throw notFound();
  const ref = fb.db.collection('jobShareLinks').doc(linkId);
  const snap = await ref.get();
  if (!snap.exists) throw notFound();
  const link = snap.data();
  const expected = shareSignature(linkId, link.jobId, exp);
  const a = Buffer.from(String(sig));
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) throw notFound();
  const expiresAt = toDate(link.expiresAt);
  if (link.revokedAt || !expiresAt || expiresAt.getTime() !== exp || expiresAt < new Date()) {
    throw notFound();
  }
  const { job } = await loadJob(link.jobId).catch(() => { throw notFound(); });

  // View is logged (hashed viewer fingerprint, no raw IP/UA stored).
  const viewerHash = crypto.createHash('sha256')
    .update(`${viewerMeta.ip || ''}|${viewerMeta.userAgent || ''}|${linkSecret}`)
    .digest('hex').slice(0, 24);
  await Promise.all([
    ref.update({
      viewCount: fb.FieldValue.increment(1), lastViewedAt: now(), updatedAt: now(),
    }).catch(() => {}),
    fb.db.collection('safetyShareLinkViews').add({
      linkId, jobId: link.jobId, viewerHash, viewedAt: now(),
    }).catch(() => {}),
  ]);

  const [artisan, safetySnap] = await Promise.all([
    job.artisanId ? displayName(job.artisanId) : Promise.resolve(null),
    fb.db.collection('safetyJobs').doc(link.jobId).get(),
  ]);
  const trust = artisan
    ? Trust.storedTrust(artisan.profile)
    : null;
  return {
    trade: job.trade || job.trade_needed || '',
    status: job.status || 'open',
    status_label: STATUS_LABELS[job.status] || 'In progress',
    tracking_state: job.tracking_state || 'awaiting_departure',
    artisan: job.artisanId ? {
      first_name: artisan?.first_name || 'Artisan',
      trust_tier: trust?.tier || null,
      trust_tier_label: trust?.tier_label || null,
    } : null,
    scheduled_for: toIso(job.scheduledFor || job.scheduled_for),
    area: areaOf(job),
    timeline: publicTimeline(job, safetySnap.exists ? safetySnap.data() : null),
    link_expires_at: expiresAt.toISOString(),
    note: 'Shared by a job participant. Artiva is not an emergency service — in immediate danger call 112.',
  };
}

/* ---------------- Arrival / start code ---------------- */

async function safetyJobState(jobId: any): Promise<DocData> {
  const snap = await fb.db.collection('safetyJobs').doc(jobId).get();
  return snap.exists ? snap.data() : {};
}

/**
 * 4-digit code derived from job + scheduled slot + rotation counter, so a
 * reschedule (new slot) or a client rotation changes the code. Only the
 * client ever sees it; the artisan proves arrival by entering it.
 */
function arrivalCodeFor(jobId: any, job: any, state: any = {}): string {
  const slot = toDate(job.scheduledFor || job.scheduled_for);
  const material = `${jobId}|${slot ? slot.toISOString() : 'asap'}|${Number(state.codeRotation || 0)}`;
  const digest = crypto.createHmac('sha256', codeSecret).update(material).digest();
  const n = digest.readUInt32BE(0) % 10000;
  return String(n).padStart(4, '0');
}

function isFunded(job: any): boolean {
  return FUNDED_ESCROW_STATES.includes(job.escrowStatus || job.escrow_status);
}

async function rotateArrivalCode(jobId: any, uid: any): Promise<DocData> {
  const { job } = await loadJob(jobId);
  if (job.clientId !== uid) {
    throw new ApiError(403, 'Only the client can rotate the arrival code.', 'PERMISSION_DENIED');
  }
  const ref = fb.db.collection('safetyJobs').doc(jobId);
  const state = await safetyJobState(jobId);
  const next = {
    ...state, jobId,
    codeRotation: Number(state.codeRotation || 0) + 1,
    codeAttempts: 0, codeLockedUntil: null, updatedAt: now(),
  };
  await ref.set(next, { merge: true });
  await recordSafetyEvent(jobId, 'arrival_code_rotated', uid);
  return { arrival_code: arrivalCodeFor(jobId, job, next), rotated: true };
}

async function confirmArrival(jobId: any, uid: any, rawCode: any, nowDate: any = new Date()): Promise<DocData> {
  const { ref: jobRef, job } = await loadJob(jobId);
  if (!job.artisanId || job.artisanId !== uid) {
    throw new ApiError(403, 'Only the assigned artisan can confirm arrival with the code.', 'PERMISSION_DENIED');
  }
  if (!ACTIVE_JOB_STATUSES.includes(job.status)) {
    throw new ApiError(409, `Job is ${job.status}; arrival cannot be confirmed.`, 'JOB_NOT_ACTIVE');
  }
  if (!isFunded(job)) {
    throw new ApiError(409, 'Payment is not held in escrow yet, so the arrival code is not active. The client pays through escrow first.', 'JOB_NOT_FUNDED');
  }
  if (job.trackingArrivedAt || job.tracking_state === 'arrived') {
    return {
      job_id: jobId, tracking_state: 'arrived', already_confirmed: true,
      arrived_at: toIso(job.trackingArrivedAt),
    };
  }
  const code = String(rawCode ?? '').trim();
  if (!/^\d{4}$/.test(code)) {
    throw new ApiError(400, 'Enter the 4-digit arrival code the client shows you.', 'INVALID_CODE_FORMAT');
  }
  const stateRef = fb.db.collection('safetyJobs').doc(jobId);
  const state = await safetyJobState(jobId);
  const lockedUntil = toDate(state.codeLockedUntil);
  if (lockedUntil && lockedUntil > nowDate) {
    throw new ApiError(
      429,
      'Too many wrong codes. Ask the client to rotate the arrival code, or wait and try again.',
      'ARRIVAL_CODE_LOCKED',
      { locked_until: lockedUntil.toISOString() },
    );
  }
  const expected = arrivalCodeFor(jobId, job, state);
  const match = crypto.timingSafeEqual(Buffer.from(code), Buffer.from(expected));
  if (!match) {
    const attempts = Number(state.codeAttempts || 0) + 1;
    const locked = attempts >= ARRIVAL_CODE_MAX_ATTEMPTS;
    await stateRef.set({
      ...state, jobId,
      codeAttempts: locked ? 0 : attempts,
      codeLockedUntil: locked
        ? new Date(nowDate.getTime() + ARRIVAL_CODE_LOCK_MINUTES * 60 * 1000)
        : null,
      updatedAt: now(),
    }, { merge: true });
    await recordSafetyEvent(jobId, 'arrival_code_failed', uid, { attempts });
    throw new ApiError(
      locked ? 429 : 400,
      locked
        ? 'Too many wrong codes. The code is locked — ask the client to rotate it.'
        : 'That code does not match. Check the 4 digits with the client and try again.',
      locked ? 'ARRIVAL_CODE_LOCKED' : 'ARRIVAL_CODE_MISMATCH',
      { attempts_remaining: Math.max(ARRIVAL_CODE_MAX_ATTEMPTS - attempts, 0) },
    );
  }
  await Promise.all([
    jobRef.update({
      tracking_state: 'arrived', trackingArrivedAt: now(), status: 'in_progress',
      noResponseDeadline: fb.FieldValue.delete(), updatedAt: now(),
    }),
    stateRef.set({
      ...state, jobId, codeAttempts: 0, codeLockedUntil: null,
      arrivalConfirmedAt: now(), arrivalConfirmedBy: uid, updatedAt: now(),
    }, { merge: true }),
  ]);
  await recordSafetyEvent(jobId, 'arrival_confirmed', uid);
  await notify(job.clientId, {
    type: 'artisan_arrived',
    message: 'The artisan has arrived and confirmed with your arrival code.',
    jobId, trade: job.trade,
  }).catch(() => {});
  // Arrival timestamp feeds the On-Time badge.
  await Trust.recomputeQuietly(uid, 'arrival_confirmed').catch(() => {});
  await analytics('arrival_confirmed', uid, { jobId });
  return {
    job_id: jobId, tracking_state: 'arrived', already_confirmed: false,
    arrived_at: nowDate.toISOString(),
  };
}

/* ---------------- SOS ---------------- */

function parseOptionalLocation(raw: any): DocData | null {
  if (raw === undefined || raw === null) return null;
  const lat = Number(raw.lat ?? raw.latitude);
  const lng = Number(raw.lng ?? raw.longitude);
  if (!Number.isFinite(lat) || lat < -90 || lat > 90
    || !Number.isFinite(lng) || lng < -180 || lng > 180) {
    throw new ApiError(400, 'location must include valid lat/lng coordinates.', 'INVALID_LOCATION');
  }
  const accuracy = Number(raw.accuracy);
  return {
    lat, lng,
    accuracy_m: Number.isFinite(accuracy) && accuracy >= 0 ? Math.round(accuracy) : null,
  };
}

async function adminUids(): Promise<string[]> {
  const uids = new Set<string>();
  if (process.env.ADMIN_UID) uids.add(process.env.ADMIN_UID);
  const snap = await fb.db.collection('users').where('role', '==', 'admin').limit(50).get()
    .catch(() => null);
  for (const doc of snap?.docs || []) uids.add(doc.id);
  return [...uids];
}

function incidentView(id: any, inc: DocData, { admin = false }: any = {}): DocData {
  return {
    id,
    job_id: inc.jobId,
    status: inc.status,
    note: inc.note || '',
    location: inc.location || null,
    ...(admin ? {
      triggerer_id: inc.triggererId,
      triggerer_role: inc.triggererRole,
      counterparty_id: inc.counterpartyId,
      alerts: inc.alerts || {},
      acknowledged_by: inc.acknowledgedBy || null,
      acknowledged_at: toIso(inc.acknowledgedAt),
      resolved_by: inc.resolvedBy || null,
      resolution_notes: inc.resolutionNotes || '',
      cancel_reason: inc.cancelReason || '',
    } : {}),
    created_at: toIso(inc.createdAt),
    updated_at: toIso(inc.updatedAt),
  };
}

async function triggerSos(jobId: any, uid: any, body: any = {}, nowDate: any = new Date()): Promise<DocData> {
  const { job } = await loadJob(jobId);
  const role = assertParticipant(job, uid);
  if (!ACTIVE_JOB_STATUSES.includes(job.status) || !job.artisanId) {
    throw new ApiError(409, 'SOS is available on an active matched job. In immediate danger call 112.', 'JOB_NOT_ACTIVE');
  }
  const note = cleanText(body.note, 1000);
  const location = parseOptionalLocation(body.location);

  // One open incident per triggerer+job: re-tapping SOS returns the same
  // incident instead of spamming contacts again.
  const mineSnap = await fb.db.collection('safetyIncidents')
    .where('triggererId', '==', uid).limit(50).get();
  const mine = mineSnap.docs.map((d: any) => ({ id: d.id, ...d.data() }));
  const openMine = mine.find((i: any) => i.jobId === jobId && ['open', 'acknowledged'].includes(i.status));
  if (openMine) {
    return { ...incidentView(openMine.id, openMine), already_open: true };
  }
  const hourAgo = nowDate.getTime() - HOUR_MS;
  const recent = mine.filter((i: any) => {
    const created = toDate(i.createdAt);
    return created && created.getTime() > hourAgo;
  });
  if (recent.length >= SOS_MAX_PER_HOUR) {
    throw new ApiError(429, 'SOS limit reached for this hour. If you are in immediate danger, call 112.', 'SOS_RATE_LIMITED');
  }

  const counterpartyId = role === 'client' ? job.artisanId : job.clientId;
  const incidentRef = fb.db.collection('safetyIncidents').doc(crypto.randomBytes(12).toString('hex'));
  const incidentId = incidentRef.id;
  const incident = {
    jobId, triggererId: uid, triggererRole: role, counterpartyId,
    note, location, status: 'open',
    trade: job.trade || '', area: areaOf(job),
    alerts: { admins: [], emergency_contacts: [] },
    createdAt: now(), updatedAt: now(),
  };
  await incidentRef.set(incident);
  await recordSafetyEvent(jobId, 'sos_triggered', uid, { incidentId });

  // Alert admins in-app (ops queue reads the same collection). The
  // counterparty is deliberately NOT notified who triggered the SOS.
  const admins = await adminUids();
  const adminAlerts = [];
  for (const adminUid of admins) {
    if (adminUid === uid) continue;
    const result = await notify(adminUid, {
      type: 'safety_sos_admin',
      message: `SOS on a ${job.trade || ''} job${incident.area ? ` (${incident.area})` : ''}. Open the admin safety queue now.`,
      jobId, trade: job.trade, dedupeState: incidentId,
      extra: { incidentId },
    }).catch(() => ({ status: 'error' }));
    adminAlerts.push({ uid: adminUid, status: result.status });
  }

  // Alert the triggerer's emergency contacts on WhatsApp when configured;
  // the delivery status is recorded honestly either way.
  const [me, contactsSnap] = await Promise.all([
    displayName(uid),
    fb.db.collection('emergencyContacts').where('ownerUid', '==', uid).limit(10).get(),
  ]);
  const contactAlerts = [];
  for (const doc of contactsSnap.docs) {
    const contact = doc.data();
    const result = await Notifications.notifyExternalPhone({
      phone: contact.phone,
      event: 'safety_alert',
      jobId, entityId: incidentId, dedupeState: incidentId,
      name: contact.name,
      person: me.first_name || 'An Artiva user',
      trade: job.trade || 'home service',
      area: incident.area || 'their job area',
      optedOut: contact.whatsappOptOut === true,
    });
    contactAlerts.push({
      contact_id: doc.id, name: contact.name,
      phone_last4: contact.phone ? contact.phone.slice(-4) : null,
      whatsapp_status: result.status,
    });
  }

  const alerts = { admins: adminAlerts, emergency_contacts: contactAlerts };
  await incidentRef.update({ alerts, updatedAt: now() });
  await analytics('sos_triggered', uid, { jobId, incidentId });
  Logger.warn(`SOS incident ${incidentId} on job ${jobId} by ${role} ${uid}`);
  return {
    ...incidentView(incidentId, { ...incident, alerts, createdAt: nowDate }),
    already_open: false,
    alerts_summary: {
      admins_alerted: adminAlerts.length,
      emergency_contacts: contactAlerts.map((c: any) => ({
        name: c.name, whatsapp_status: c.whatsapp_status,
      })),
    },
    honest_note: 'Artiva has alerted its admin team and your emergency contacts. '
      + 'Artiva is not connected to police or emergency services — in immediate danger call 112.',
  };
}

async function cancelSos(incidentId: any, uid: any, body: any = {}): Promise<DocData> {
  const ref = fb.db.collection('safetyIncidents').doc(incidentId);
  const snap = await ref.get();
  if (!snap.exists || snap.data().triggererId !== uid) {
    throw new ApiError(404, 'Safety incident not found', 'INCIDENT_NOT_FOUND');
  }
  const incident = snap.data();
  if (!['open', 'acknowledged'].includes(incident.status)) {
    throw new ApiError(409, `This incident is ${incident.status} and cannot be cancelled.`, 'INCIDENT_CLOSED');
  }
  const reason = cleanText(body.reason, 500);
  await ref.update({
    status: 'cancelled_false_alarm', cancelReason: reason,
    cancelledAt: now(), updatedAt: now(),
  });
  await recordSafetyEvent(incident.jobId, 'sos_cancelled', uid, { incidentId });
  // Admins get the all-clear in-app. Emergency contacts have no false-alarm
  // WhatsApp template, so they are not messaged again — stated honestly.
  for (const adminUid of await adminUids()) {
    if (adminUid === uid) continue;
    await notify(adminUid, {
      type: 'safety_sos_cancelled_admin',
      message: 'An SOS was cancelled by the person who triggered it (false alarm).',
      jobId: incident.jobId, dedupeState: `${incidentId}|cancelled`,
      extra: { incidentId },
    }).catch(() => {});
  }
  return {
    ...incidentView(incidentId, { ...incident, status: 'cancelled_false_alarm', cancelReason: reason }),
    honest_note: 'Admins were notified in-app. Your emergency contacts were not messaged again — please tell them directly that you are safe.',
  };
}

async function myIncidents(uid: any): Promise<DocData[]> {
  const snap = await fb.db.collection('safetyIncidents')
    .where('triggererId', '==', uid).limit(50).get();
  return snap.docs
    .map((d: any) => incidentView(d.id, d.data()))
    .sort((a: any, b: any) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
}

/* ---------------- Report / block ---------------- */

const blockIdFor = (blockerId: any, blockedId: any): string => `${blockerId}_${blockedId}`;

async function isBlockedPair(a: any, b: any): Promise<boolean> {
  if (!a || !b || a === b) return false;
  const [ab, ba] = await Promise.all([
    fb.db.collection('userBlocks').doc(blockIdFor(a, b)).get(),
    fb.db.collection('userBlocks').doc(blockIdFor(b, a)).get(),
  ]);
  return ab.exists || ba.exists;
}

/** Set of uids blocked with `uid` in either direction (for matching). */
async function blockedCounterpartIds(uid: any): Promise<Set<string>> {
  const [mine, theirs] = await Promise.all([
    fb.db.collection('userBlocks').where('blockerId', '==', uid).limit(500).get(),
    fb.db.collection('userBlocks').where('blockedId', '==', uid).limit(500).get(),
  ]);
  const ids = new Set<string>();
  mine.docs.forEach((d: any) => ids.add(d.data().blockedId));
  theirs.docs.forEach((d: any) => ids.add(d.data().blockerId));
  return ids;
}

/**
 * Chat evidence snapshot for report/block: message METADATA only (type,
 * sender, time, deleted flag, voice duration/mime/size). Message text and
 * audio paths/content are never copied into safety records; voice notes
 * are flagged by type so admins know to ask participants / open the job.
 */
async function chatEvidence(jobId: any, uid: any, messageIds: any): Promise<DocData[]> {
  const ids = Array.isArray(messageIds)
    ? [...new Set(messageIds.map((id: any) => cleanText(id, 128)).filter(Boolean))].slice(0, 20)
    : [];
  if (!ids.length) return [];
  if (!jobId) {
    throw new ApiError(400, 'job_id is required when message_ids are provided.', 'REPORT_JOB_REQUIRED');
  }
  const { job } = await loadJob(jobId);
  assertParticipant(job, uid);
  const evidence: DocData[] = [];
  for (const messageId of ids) {
    const snap = await fb.db.collection('jobs').doc(jobId)
      .collection('messages').doc(messageId).get();
    if (!snap.exists) {
      throw new ApiError(400, 'One of the referenced messages was not found on this job.', 'EVIDENCE_MESSAGE_NOT_FOUND');
    }
    const m = snap.data();
    evidence.push({
      messageId,
      type: m.type === 'voice' ? 'voice' : 'text',
      isVoiceNote: m.type === 'voice',
      senderUid: m.senderUid || null,
      sentAt: toIso(m.sentAt || m.createdAt),
      deleted: Boolean(m.deletedAt || m.deleted),
      voice: m.type === 'voice' && m.voice ? {
        durationSeconds: m.voice.durationSeconds ?? null,
        mimeType: m.voice.mimeType || null,
        sizeBytes: m.voice.sizeBytes ?? null,
      } : null,
    });
  }
  return evidence;
}

async function blockUser(uid: any, blockedId: any, body: DocData = {}): Promise<DocData> {
  const target = cleanText(blockedId, 128);
  if (!target) throw new ApiError(400, 'user_id is required');
  if (target === uid) throw new ApiError(400, 'You cannot block yourself.', 'SELF_BLOCK');
  const [userSnap, profSnap] = await Promise.all([
    fb.db.collection('users').doc(target).get(),
    fb.db.collection('artisanProfiles').doc(target).get(),
  ]);
  if (!userSnap.exists && !profSnap.exists) {
    throw new ApiError(404, 'User not found', 'USER_NOT_FOUND');
  }
  const evidenceMessages = await chatEvidence(
    cleanText(body.job_id ?? body.jobId, 128) || null, uid,
    body.message_ids ?? body.messageIds,
  );
  const ref = fb.db.collection('userBlocks').doc(blockIdFor(uid, target));
  const existing = await ref.get();
  if (!existing.exists) {
    await ref.set({
      blockerId: uid, blockedId: target,
      ...(evidenceMessages.length ? {
        evidenceJobId: cleanText(body.job_id ?? body.jobId, 128),
        evidenceMessages,
      } : {}),
      createdAt: now(), updatedAt: now(),
    });
  }
  return {
    blocked_id: target, blocked: true, created: !existing.exists,
    evidence_messages: evidenceMessages.length,
  };
}

async function unblockUser(uid: any, blockedId: any): Promise<DocData> {
  const ref = fb.db.collection('userBlocks').doc(blockIdFor(uid, cleanText(blockedId, 128)));
  const existing = await ref.get();
  if (existing.exists) await ref.delete();
  return { blocked_id: blockedId, blocked: false, removed: existing.exists };
}

async function listBlocks(uid: any): Promise<DocData[]> {
  const snap = await fb.db.collection('userBlocks')
    .where('blockerId', '==', uid).limit(500).get();
  const rows = [];
  for (const doc of snap.docs) {
    const blockedId = doc.data().blockedId;
    const who = await displayName(blockedId);
    rows.push({
      blocked_id: blockedId,
      name: who.name || 'Artiva user',
      trade: who.profile?.trade || null,
      blocked_at: toIso(doc.data().createdAt),
    });
  }
  return rows.sort((a: any, b: any) => String(b.blocked_at || '').localeCompare(String(a.blocked_at || '')));
}

async function reportUser(uid: any, body: any = {}, nowDate: any = new Date()): Promise<DocData> {
  const reportedId = cleanText(body.reported_id ?? body.reportedId ?? body.user_id, 128);
  if (!reportedId) throw new ApiError(400, 'reported_id is required');
  if (reportedId === uid) throw new ApiError(400, 'You cannot report yourself.', 'SELF_REPORT');
  const category = cleanText(body.category, 40).toLowerCase();
  if (!REPORT_CATEGORIES.includes(category)) {
    throw new ApiError(400, `category must be one of: ${REPORT_CATEGORIES.join(', ')}`, 'INVALID_CATEGORY');
  }
  const description = cleanText(body.description ?? body.evidence ?? body.details, 4000);
  if (description.length < 10) {
    throw new ApiError(400, 'Please describe what happened (at least 10 characters) so the admin team can review.', 'REPORT_DETAILS_REQUIRED');
  }
  const jobId = cleanText(body.job_id ?? body.jobId, 128) || null;
  if (jobId) {
    const { job } = await loadJob(jobId);
    assertParticipant(job, uid);
    if (![job.clientId, job.artisanId].includes(reportedId)) {
      throw new ApiError(400, 'The reported user is not part of that job.', 'REPORT_JOB_MISMATCH');
    }
  }
  const evidenceMessages = await chatEvidence(
    jobId, uid, body.message_ids ?? body.messageIds,
  );
  const [userSnap, profSnap] = await Promise.all([
    fb.db.collection('users').doc(reportedId).get(),
    fb.db.collection('artisanProfiles').doc(reportedId).get(),
  ]);
  if (!userSnap.exists && !profSnap.exists) {
    throw new ApiError(404, 'User not found', 'USER_NOT_FOUND');
  }
  const mineSnap = await fb.db.collection('safetyReports')
    .where('reporterId', '==', uid).limit(100).get();
  const mine = mineSnap.docs.map((d: any) => ({ id: d.id, ...d.data() }));
  const duplicate = mine.find((r: any) => r.reportedId === reportedId
    && r.category === category && (r.jobId || null) === jobId
    && ['open', 'acknowledged'].includes(r.status));
  if (duplicate) {
    return { id: duplicate.id, status: duplicate.status, duplicate: true };
  }
  const dayAgo = nowDate.getTime() - DAY_MS;
  const recent = mine.filter((r: any) => {
    const created = toDate(r.createdAt);
    return created && created.getTime() > dayAgo;
  });
  if (recent.length >= REPORT_MAX_PER_DAY) {
    throw new ApiError(429, 'Report limit reached for today. In immediate danger call 112.', 'REPORT_RATE_LIMITED');
  }
  const ref = await fb.db.collection('safetyReports').add({
    reporterId: uid, reportedId, category, description, jobId,
    evidenceMessages,
    status: 'open', createdAt: now(), updatedAt: now(),
  });
  for (const adminUid of await adminUids()) {
    if (adminUid === uid) continue;
    await notify(adminUid, {
      type: 'safety_report_admin',
      message: `New ${category} report received. Open the admin safety queue to review.`,
      jobId, dedupeState: ref.id, extra: { reportId: ref.id },
    }).catch(() => {});
  }
  await analytics('user_reported', uid, { reportedId, category, jobId });
  return { id: ref.id, status: 'open', duplicate: false, evidence_messages: evidenceMessages.length };
}

async function myReports(uid: any): Promise<DocData[]> {
  const snap = await fb.db.collection('safetyReports')
    .where('reporterId', '==', uid).limit(100).get();
  return snap.docs
    .map((d: any) => {
      const r = d.data();
      return {
        id: d.id, reported_id: r.reportedId, category: r.category,
        job_id: r.jobId || null, status: r.status,
        created_at: toIso(r.createdAt),
      };
    })
    .sort((a: any, b: any) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
}

/* ---------------- Live location (opt-in, job-scoped) ---------------- */

const locationIdFor = (jobId: any, uid: any): string => `${jobId}_${uid}`;

function jobEndTime(job: any): any {
  if (job.completedAt) return toDate(job.completedAt);
  if (['completed', 'cancelled', 'refunded'].includes(job.status)) {
    return toDate(job.updatedAt) || new Date();
  }
  return null;
}

/** Sharing window: 2h before the slot (or from match for ASAP) to end + 1h. */
function locationWindow(job: any, nowDate: any = new Date()): any {
  const scheduledFor = toDate(job.scheduledFor || job.scheduled_for);
  const opensAt = scheduledFor
    ? new Date(scheduledFor.getTime() - LOCATION_EARLY_WINDOW_MS)
    : null;
  const endedAt = jobEndTime(job);
  const expiresAt = endedAt
    ? new Date(endedAt.getTime() + LOCATION_GRACE_MS)
    : scheduledFor
      ? new Date(scheduledFor.getTime()
        + (Number(job.durationMinutes) || 120) * 60 * 1000 + LOCATION_GRACE_MS)
      : new Date(nowDate.getTime() + 12 * HOUR_MS);
  return { opensAt, expiresAt, endedAt };
}

function assertLocationWindow(job: any, nowDate: any = new Date()): any {
  if (!job.artisanId || ![...ACTIVE_JOB_STATUSES, 'completed'].includes(job.status)) {
    throw new ApiError(409, 'Live location is available on an active matched job only.', 'JOB_NOT_ACTIVE');
  }
  const { opensAt, expiresAt } = locationWindow(job, nowDate);
  if (opensAt && nowDate < opensAt) {
    throw new ApiError(409, 'Location sharing opens 2 hours before the scheduled time.', 'LOCATION_TOO_EARLY', { opens_at: opensAt.toISOString() });
  }
  if (nowDate > expiresAt) {
    throw new ApiError(409, 'The location-sharing window for this job has ended and stored locations are deleted.', 'LOCATION_WINDOW_ENDED');
  }
  return { opensAt, expiresAt };
}

async function setLocationSharing(jobId: any, uid: any, sharing: any, nowDate: any = new Date()): Promise<DocData> {
  const { job } = await loadJob(jobId);
  const role = assertParticipant(job, uid);
  const { expiresAt } = assertLocationWindow(job, nowDate);
  const ref = fb.db.collection('jobLocations').doc(locationIdFor(jobId, uid));
  const snap = await ref.get();
  const existing = snap.exists ? snap.data() : {};
  await ref.set({
    ...existing, jobId, uid, role,
    sharing: sharing === true,
    expiresAt, updatedAt: now(),
    createdAt: existing.createdAt || now(),
  }, { merge: true });
  await recordSafetyEvent(jobId, sharing ? 'location_sharing_started' : 'location_sharing_stopped', uid);
  return { job_id: jobId, sharing: sharing === true, expires_at: expiresAt.toISOString() };
}

async function pingLocation(jobId: any, uid: any, body: any = {}, nowDate: any = new Date()): Promise<DocData> {
  const { job } = await loadJob(jobId);
  const role = assertParticipant(job, uid);
  const { expiresAt } = assertLocationWindow(job, nowDate);
  const point = parseOptionalLocation(body.location || body);
  if (!point) throw new ApiError(400, 'location with lat/lng is required.', 'INVALID_LOCATION');
  const ref = fb.db.collection('jobLocations').doc(locationIdFor(jobId, uid));
  const snap = await ref.get();
  const existing = snap.exists ? snap.data() : {};
  if (existing.sharing !== true) {
    throw new ApiError(409, 'Turn on location sharing for this job first — sharing is always your choice.', 'LOCATION_NOT_SHARING');
  }
  const entry = { ...point, at: nowDate.toISOString() };
  const trail = [...(Array.isArray(existing.trail) ? existing.trail : []), entry]
    .slice(-LOCATION_TRAIL_CAP);
  await ref.set({
    ...existing, jobId, uid, role, sharing: true,
    latest: entry, trail, expiresAt, updatedAt: now(),
  }, { merge: true });
  return { job_id: jobId, recorded_at: entry.at, expires_at: expiresAt.toISOString() };
}

function locationView(data: any, nowDate: any = new Date()): DocData | null {
  if (!data || data.sharing !== true || !data.latest) return null;
  const expiresAt = toDate(data.expiresAt);
  if (expiresAt && expiresAt < nowDate) return null;
  return {
    lat: data.latest.lat, lng: data.latest.lng,
    accuracy_m: data.latest.accuracy_m ?? null,
    at: data.latest.at,
    expires_at: toIso(data.expiresAt),
  };
}

/** Counterparty's latest shared location (participants only). */
async function counterpartyLocation(jobId: any, uid: any, nowDate: any = new Date()): Promise<DocData> {
  const { job } = await loadJob(jobId);
  const role = assertParticipant(job, uid);
  const otherId = role === 'client' ? job.artisanId : job.clientId;
  const [mineSnap, otherSnap] = await Promise.all([
    fb.db.collection('jobLocations').doc(locationIdFor(jobId, uid)).get(),
    otherId
      ? fb.db.collection('jobLocations').doc(locationIdFor(jobId, otherId)).get()
      : Promise.resolve(null),
  ]);
  const mine = mineSnap.exists ? mineSnap.data() : null;
  const other = otherSnap?.exists ? otherSnap.data() : null;
  return {
    job_id: jobId,
    my_sharing: mine?.sharing === true,
    my_latest: locationView(mine, nowDate),
    counterparty_sharing: other?.sharing === true,
    counterparty_location: locationView(other, nowDate),
  };
}

/** Cron: delete expired location docs (job end + 1h). Idempotent. */
async function runSafetyTasks(nowDate: any = new Date()): Promise<DocData> {
  const snap = await fb.db.collection('jobLocations')
    .where('expiresAt', '<', nowDate).limit(500).get();
  let deleted = 0;
  for (const doc of snap.docs) {
    await doc.ref.delete().catch(() => {});
    deleted++;
  }
  return { locations_deleted: deleted };
}

/* ---------------- Job safety panel state ---------------- */

async function jobSafetyState(jobId: any, uid: any, nowDate: any = new Date()): Promise<DocData> {
  const { job } = await loadJob(jobId);
  const role = assertParticipant(job, uid);
  const [state, links, contacts, location, incidentsSnap] = await Promise.all([
    safetyJobState(jobId),
    listShareLinks(jobId, uid),
    listEmergencyContacts(uid),
    counterpartyLocation(jobId, uid, nowDate),
    fb.db.collection('safetyIncidents').where('triggererId', '==', uid).limit(50).get(),
  ]);
  const counterpartyId = role === 'client' ? job.artisanId : job.clientId;
  const blocked = counterpartyId ? await isBlockedPair(uid, counterpartyId) : false;
  const myBlockSnap = counterpartyId
    ? await fb.db.collection('userBlocks').doc(blockIdFor(uid, counterpartyId)).get()
    : null;
  const funded = isFunded(job);
  const arrived = Boolean(job.trackingArrivedAt || job.tracking_state === 'arrived');
  const lockedUntil = toDate(state.codeLockedUntil);
  // Timeline: SOS / report / block / code-failure events are never shown to
  // the counterparty — only the actor sees their own safety actions.
  const privateTypes = new Set([
    'sos_triggered', 'sos_cancelled', 'arrival_code_failed', 'arrival_code_rotated',
    'share_link_created', 'share_link_revoked',
    'location_sharing_started', 'location_sharing_stopped',
  ]);
  const timeline = (Array.isArray(state.timeline) ? state.timeline : [])
    .filter((e: any) => !privateTypes.has(e.type) || e.actorUid === uid)
    .map((e: any) => ({ type: e.type, at: e.at, mine: e.actorUid === uid }));
  const openIncident = incidentsSnap.docs
    .map((d: any) => ({ id: d.id, ...d.data() }))
    .find((i: any) => i.jobId === jobId && ['open', 'acknowledged'].includes(i.status));
  return {
    job_id: jobId,
    role,
    counterparty_id: counterpartyId || null,
    job_status: job.status,
    tracking_state: job.tracking_state || 'awaiting_departure',
    funded,
    arrival: {
      // The code is shown to the client only, once payment is held.
      code: role === 'client' && funded && !arrived
        ? arrivalCodeFor(jobId, job, state)
        : null,
      confirmed: arrived,
      arrived_at: toIso(job.trackingArrivedAt),
      attempts_remaining: Math.max(
        ARRIVAL_CODE_MAX_ATTEMPTS - Number(state.codeAttempts || 0), 0,
      ),
      locked_until: lockedUntil && lockedUntil > nowDate ? lockedUntil.toISOString() : null,
    },
    share_links: links,
    emergency_contacts_count: contacts.length,
    location,
    blocked_with_counterparty: blocked,
    i_blocked_counterparty: Boolean(myBlockSnap?.exists),
    open_incident: openIncident ? incidentView(openIncident.id, openIncident) : null,
    timeline,
    emergency_number: '112',
    honest_note: 'Artiva alerts its admin team and your emergency contacts. '
      + 'It is not connected to police or emergency services — in immediate danger call 112.',
  };
}

/* ---------------- Suspension ---------------- */

async function isSuspended(uid: any): Promise<boolean> {
  if (!uid) return false;
  const snap = await fb.db.collection('users').doc(uid).get();
  return snap.exists && snap.data().suspended === true;
}

async function assertNotSuspended(uid: any): Promise<void> {
  if (await isSuspended(uid)) {
    throw new ApiError(403, 'Your account is suspended. Contact Artiva support.', 'ACCOUNT_SUSPENDED');
  }
}

/* ---------------- Admin safety queue ---------------- */

async function auditSafety(adminUid: any, action: any, targetType: any, targetId: any, notes: any = ''): Promise<void> {
  await fb.db.collection('safetyAuditLog').add({
    adminUid, action, targetType, targetId, notes: cleanText(notes, 1000),
    createdAt: now(),
  }).catch(() => {});
}

function reportView(id: any, r: DocData, { admin = false }: any = {}): DocData {
  return {
    id,
    category: r.category,
    status: r.status,
    job_id: r.jobId || null,
    ...(admin ? {
      reporter_id: r.reporterId,
      reported_id: r.reportedId,
      description: r.description || '',
      acknowledged_by: r.acknowledgedBy || null,
      acknowledged_at: toIso(r.acknowledgedAt),
      resolved_by: r.resolvedBy || null,
      resolution_notes: r.resolutionNotes || '',
      // Metadata only; voice notes flagged, no text/audio content copied.
      evidence_messages: (r.evidenceMessages || []).map((e: any) => ({
        message_id: e.messageId, type: e.type,
        is_voice_note: e.isVoiceNote === true,
        sender_uid: e.senderUid || null, sent_at: e.sentAt || null,
        deleted: e.deleted === true,
        voice: e.voice ? {
          duration_seconds: e.voice.durationSeconds ?? null,
          mime_type: e.voice.mimeType || null,
          size_bytes: e.voice.sizeBytes ?? null,
        } : null,
      })),
    } : {}),
    created_at: toIso(r.createdAt),
    updated_at: toIso(r.updatedAt),
  };
}

async function adminSafetyQueue(): Promise<DocData> {
  const [incidentsSnap, reportsSnap] = await Promise.all([
    fb.db.collection('safetyIncidents').limit(500).get(),
    fb.db.collection('safetyReports').limit(500).get(),
  ]);
  const byOldest = (a: any, b: any) => String(a.created_at || '').localeCompare(String(b.created_at || ''));
  const incidents = incidentsSnap.docs
    .map((d: any) => incidentView(d.id, d.data(), { admin: true }))
    .sort(byOldest);
  const reports = reportsSnap.docs
    .map((d: any) => reportView(d.id, d.data(), { admin: true }))
    .sort(byOldest);
  const openIncidents = incidents.filter((i: any) => ['open', 'acknowledged'].includes(i.status));
  const openReports = reports.filter((r: any) => ['open', 'acknowledged'].includes(r.status));
  // Attach job context + any shared locations for open incidents (admin on
  // incident is the only non-participant who may see locations).
  for (const incident of openIncidents) {
    const jobSnap = await fb.db.collection('jobs').doc(incident.job_id).get();
    const job = jobSnap.exists ? jobSnap.data() : {};
    incident.trade = job.trade || '';
    incident.area = areaOf(job);
    incident.job_status = job.status || null;
    const locSnap = await fb.db.collection('jobLocations')
      .where('jobId', '==', incident.job_id).limit(10).get();
    incident.shared_locations = locSnap.docs.map((d: any) => {
      const data = d.data();
      return {
        uid: data.uid, role: data.role, sharing: data.sharing === true,
        latest: data.latest || null,
        trail: Array.isArray(data.trail) ? data.trail.slice(-LOCATION_TRAIL_CAP) : [],
        expires_at: toIso(data.expiresAt),
      };
    });
  }
  return {
    counts: {
      open_incidents: openIncidents.length,
      open_reports: openReports.length,
      total_incidents: incidents.length,
      total_reports: reports.length,
    },
    incidents: openIncidents,
    reports: openReports,
    recent_incidents: incidents.slice(-20).reverse(),
    recent_reports: reports.slice(-20).reverse(),
  };
}

async function adminUpdateIncident(adminUid: any, incidentId: any, action: any, body: any = {}): Promise<DocData> {
  const ref = fb.db.collection('safetyIncidents').doc(incidentId);
  const snap = await ref.get();
  if (!snap.exists) throw new ApiError(404, 'Safety incident not found', 'INCIDENT_NOT_FOUND');
  const incident = snap.data();
  const notes = cleanText(body.notes, 2000);
  if (action === 'acknowledge') {
    if (incident.status !== 'open') {
      throw new ApiError(409, `Incident is ${incident.status}; it cannot be acknowledged.`, 'INCIDENT_NOT_OPEN');
    }
    await ref.update({
      status: 'acknowledged', acknowledgedBy: adminUid, acknowledgedAt: now(), updatedAt: now(),
    });
  } else if (action === 'resolve') {
    if (!['open', 'acknowledged'].includes(incident.status)) {
      throw new ApiError(409, `Incident is ${incident.status}; it cannot be resolved.`, 'INCIDENT_CLOSED');
    }
    if (!notes) throw new ApiError(400, 'Resolution notes are required.', 'NOTES_REQUIRED');
    await ref.update({
      status: 'resolved', resolvedBy: adminUid, resolvedAt: now(),
      resolutionNotes: notes, updatedAt: now(),
    });
    await notify(incident.triggererId, {
      type: 'safety_incident_resolved',
      message: 'The Artiva team has reviewed your SOS incident and marked it resolved. Reply in the job chat if you still need help.',
      jobId: incident.jobId, dedupeState: incidentId,
    }).catch(() => {});
  } else {
    throw new ApiError(400, 'Unknown safety action', 'INVALID_ACTION');
  }
  await auditSafety(adminUid, `incident_${action}`, 'incident', incidentId, notes);
  const fresh = (await ref.get()).data();
  return incidentView(incidentId, fresh, { admin: true });
}

async function adminUpdateReport(adminUid: any, reportId: any, action: any, body: any = {}): Promise<DocData> {
  const ref = fb.db.collection('safetyReports').doc(reportId);
  const snap = await ref.get();
  if (!snap.exists) throw new ApiError(404, 'Report not found', 'REPORT_NOT_FOUND');
  const report = snap.data();
  const notes = cleanText(body.notes, 2000);
  if (action === 'acknowledge') {
    if (report.status !== 'open') {
      throw new ApiError(409, `Report is ${report.status}; it cannot be acknowledged.`, 'REPORT_NOT_OPEN');
    }
    await ref.update({
      status: 'acknowledged', acknowledgedBy: adminUid, acknowledgedAt: now(), updatedAt: now(),
    });
  } else if (action === 'resolve') {
    if (!['open', 'acknowledged'].includes(report.status)) {
      throw new ApiError(409, `Report is ${report.status}; it cannot be resolved.`, 'REPORT_CLOSED');
    }
    if (!notes) throw new ApiError(400, 'Resolution notes are required.', 'NOTES_REQUIRED');
    await ref.update({
      status: 'resolved', resolvedBy: adminUid, resolvedAt: now(),
      resolutionNotes: notes, updatedAt: now(),
    });
  } else {
    throw new ApiError(400, 'Unknown safety action', 'INVALID_ACTION');
  }
  await auditSafety(adminUid, `report_${action}`, 'report', reportId, notes);
  const fresh = (await ref.get()).data();
  return reportView(reportId, fresh, { admin: true });
}

async function adminSuspendUser(adminUid: any, uid: any, body: any = {}): Promise<DocData> {
  const target = cleanText(uid, 128);
  if (!target) throw new ApiError(400, 'user id is required');
  if (target === adminUid) throw new ApiError(400, 'You cannot suspend yourself.', 'SELF_SUSPEND');
  const reason = cleanText(body.reason, 1000);
  if (!reason) throw new ApiError(400, 'A suspension reason is required.', 'REASON_REQUIRED');
  const userRef = fb.db.collection('users').doc(target);
  const [userSnap, profSnap] = await Promise.all([
    userRef.get(),
    fb.db.collection('artisanProfiles').doc(target).get(),
  ]);
  if (!userSnap.exists && !profSnap.exists) {
    throw new ApiError(404, 'User not found', 'USER_NOT_FOUND');
  }
  await userRef.set({
    suspended: true, suspendedAt: now(), suspendedBy: adminUid,
    suspensionReason: reason, updatedAt: now(),
  }, { merge: true });
  if (profSnap.exists) {
    await fb.db.collection('artisanProfiles').doc(target).update({
      is_available: false, available: false, suspended: true, updatedAt: now(),
    }).catch(() => {});
  }
  await auditSafety(adminUid, 'user_suspended', 'user', target, reason);
  Logger.warn(`User ${target} suspended by admin ${adminUid}`);
  return { uid: target, suspended: true };
}

async function adminUnsuspendUser(adminUid: any, uid: any, body: any = {}): Promise<DocData> {
  const target = cleanText(uid, 128);
  const userRef = fb.db.collection('users').doc(target);
  const snap = await userRef.get();
  if (!snap.exists) throw new ApiError(404, 'User not found', 'USER_NOT_FOUND');
  await userRef.set({
    suspended: false, unsuspendedAt: now(), unsuspendedBy: adminUid, updatedAt: now(),
  }, { merge: true });
  const profRef = fb.db.collection('artisanProfiles').doc(target);
  if ((await profRef.get()).exists) {
    // Availability stays off until the artisan turns it back on themselves.
    await profRef.update({ suspended: false, updatedAt: now() }).catch(() => {});
  }
  await auditSafety(adminUid, 'user_unsuspended', 'user', target, cleanText(body.notes, 1000));
  return { uid: target, suspended: false };
}

export {
  MAX_EMERGENCY_CONTACTS,
  REPORT_CATEGORIES,
  listEmergencyContacts,
  createEmergencyContact,
  updateEmergencyContact,
  deleteEmergencyContact,
  createShareLink,
  listShareLinks,
  revokeShareLink,
  viewSharedJob,
  arrivalCodeFor,
  rotateArrivalCode,
  confirmArrival,
  triggerSos,
  cancelSos,
  myIncidents,
  isBlockedPair,
  blockedCounterpartIds,
  blockUser,
  unblockUser,
  listBlocks,
  reportUser,
  myReports,
  setLocationSharing,
  pingLocation,
  counterpartyLocation,
  runSafetyTasks,
  jobSafetyState,
  recordSafetyEvent,
  recordCheckoutEvent,
  isSuspended,
  assertNotSuspended,
  adminSafetyQueue,
  adminUpdateIncident,
  adminUpdateReport,
  adminSuspendUser,
  adminUnsuspendUser,
  areaOf,
};
