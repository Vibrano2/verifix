import * as crypto from 'crypto';
import { fb, DocData } from '../db';
import { ApiError } from '../errors';
import { Logger } from '../logger';
import { toIso, notify } from '../helpers';
import * as Notifications from './notifications';
import * as LanguageService from './language';

/** Ported from Artiva backend/src/services/support.js (contract preserved). */

/**
 * Support tickets + help centre.
 *
 * Storage (backend-only; Firestore rules deny client access):
 * - supportTickets/{id}   one ticket. `requesterUid` for signed-in users,
 *                         or `guest` {name,email,phone} for guests.
 *                         Reference code SUP-XXXXXX is shown to everyone.
 * - supportMessages/{id}  thread messages; `internal:true` notes are
 *                         admin-only and are filtered out of every
 *                         user/guest view (never serialized for them).
 * - supportAuditLog/{id}  append-only record of every ticket action.
 * - helpArticles/{slug}   help-centre articles with per-language
 *                         translations {en:{title,body}, ha:{...}, ...};
 *                         missing languages fall back to English honestly.
 *
 * Guest access: creating a guest ticket returns a signed, expiring token
 * link (HMAC over ticket id + expiry, like the safety share links). The
 * token is the guest's only credential — anyone holding it can read and
 * reply to that one ticket, nothing else. Set SUPPORT_LINK_SECRET (or
 * FILE_LINK_SECRET) in production so links survive restarts; unset means
 * a per-boot secret and links rotate on restart (fail-closed).
 *
 * Notifications: admin replies notify the signed-in user in-app and via
 * the artiva_support_reply WhatsApp template when configured (guests with
 * a phone get the template via the external-phone path; no in-app copy is
 * possible for them). New tickets / user replies notify admins in-app
 * only. Everything dedupes per message id in notificationLog.
 */

const now = () => fb.FieldValue.serverTimestamp();
const DAY_MS = 24 * 60 * 60 * 1000;

const TICKET_CATEGORIES = [
  'account', 'payment_escrow', 'job_dispute', 'safety',
  'verification', 'payout', 'technical', 'other',
];
const TICKET_STATUSES = ['open', 'pending_user', 'pending_admin', 'resolved', 'closed'];
const TICKET_PRIORITIES = ['low', 'normal', 'high', 'urgent'];
const HELP_CATEGORIES = [
  'payments_escrow', 'disputes_refunds', 'safety', 'account_verification',
  'jobs_quotes', 'scheduling', 'catalogue', 'promo_wallet',
  'payouts_earnings', 'referrals', 'support',
];

const GUEST_MAX_PER_HOUR = 5; // per contact (email/phone)
const GUEST_IP_MAX_PER_HOUR = 15; // per IP hash (shared NATs exist)
const USER_MAX_PER_HOUR = 20;
const GUEST_TOKEN_DAYS = 30;
const MAX_MESSAGES_PER_TICKET = 200;

const linkSecret = process.env.SUPPORT_LINK_SECRET || process.env.FILE_LINK_SECRET
  || crypto.randomBytes(32).toString('hex');
if (!process.env.SUPPORT_LINK_SECRET && !process.env.FILE_LINK_SECRET
  && process.env.NODE_ENV === 'production') {
  Logger.warn('[support] SUPPORT_LINK_SECRET/FILE_LINK_SECRET not set; guest ticket links will rotate on restart.');
}

const cleanText = (value: any, max: any) => String(value ?? '').trim().slice(0, max);

function toDate(value: any) {
  if (!value) return null;
  if (value instanceof Date) return value;
  if (typeof value.toDate === 'function') return value.toDate();
  if (typeof value._seconds === 'number') return new Date(value._seconds * 1000);
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

const hashValue = (value: any) => crypto.createHash('sha256').update(String(value)).digest('hex');

/* ---------------- Reference codes + guest tokens ---------------- */

const REF_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no 0/O/1/I/L

function randomReference() {
  const bytes = crypto.randomBytes(6);
  let code = '';
  for (const b of bytes) code += REF_ALPHABET[b % REF_ALPHABET.length];
  return `SUP-${code}`;
}

async function uniqueReference() {
  for (let attempt = 0; attempt < 10; attempt++) {
    const reference = randomReference();
    const snap = await fb.db.collection('supportTickets')
      .where('reference', '==', reference).limit(1).get();
    if (snap.empty) return reference;
  }
  throw new ApiError(500, 'Could not allocate a ticket reference. Please try again.', 'REFERENCE_FAILED');
}

function guestSignature(ticketId: any, exp: any) {
  return crypto.createHmac('sha256', linkSecret)
    .update(`${ticketId}.${exp}`).digest('hex');
}

function makeGuestToken(ticketId: any, expiresAtMs: any = Date.now() + GUEST_TOKEN_DAYS * DAY_MS) {
  const exp = Math.floor(expiresAtMs / 1000);
  return `${ticketId}.${exp}.${guestSignature(ticketId, exp)}`;
}

/** Returns the ticket id for a valid, unexpired token, else throws 404. */
function parseGuestToken(token: any) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) throw new ApiError(404, 'Ticket link not found', 'TICKET_NOT_FOUND');
  const [ticketId, expRaw, sig] = parts;
  const exp = Number(expRaw);
  const expected = guestSignature(ticketId, exp);
  const a = Buffer.from(sig); const b = Buffer.from(expected);
  if (!Number.isFinite(exp) || a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    throw new ApiError(404, 'Ticket link not found', 'TICKET_NOT_FOUND');
  }
  if (exp * 1000 < Date.now()) {
    throw new ApiError(410, 'This ticket link has expired. Contact support with your reference code to continue.', 'TICKET_LINK_EXPIRED');
  }
  return ticketId;
}

/* ---------------- Views ---------------- */

function ticketView(id: any, t: any, { admin = false }: any = {}) {
  return {
    id,
    reference: t.reference,
    category: t.category,
    subject: t.subject,
    status: t.status,
    priority: t.priority || 'normal',
    job_id: t.jobId || null,
    requester: t.requesterUid
      ? { type: 'user', uid: admin ? t.requesterUid : undefined }
      : { type: 'guest', name: t.guest?.name || null },
    ...(admin ? {
      requester_uid: t.requesterUid || null,
      guest: t.guest || null,
      assigned_to: t.assignedToUid || null,
    } : {}),
    assigned: Boolean(t.assignedToUid),
    message_count: t.messageCount || 0,
    last_reply_by: t.lastReplyBy || null,
    created_at: toIso(t.createdAt),
    updated_at: toIso(t.updatedAt),
    last_message_at: toIso(t.lastMessageAt),
    resolved_at: toIso(t.resolvedAt),
    closed_at: toIso(t.closedAt),
  };
}

function messageView(id: any, m: any, { admin = false }: any = {}) {
  return {
    id,
    author_type: m.authorType, // user | guest | admin
    ...(admin ? { author_uid: m.authorUid || null } : {}),
    body: m.body,
    internal: m.internal === true,
    created_at: toIso(m.createdAt),
  };
}

async function loadTicket(ticketId: any) {
  const ref = fb.db.collection('supportTickets').doc(ticketId);
  const snap = await ref.get();
  if (!snap.exists) throw new ApiError(404, 'Ticket not found', 'TICKET_NOT_FOUND');
  return { ref, ticket: snap.data() };
}

async function threadMessages(ticketId: any, { admin = false }: any = {}) {
  const snap = await fb.db.collection('supportMessages')
    .where('ticketId', '==', ticketId).limit(MAX_MESSAGES_PER_TICKET + 50).get();
  return snap.docs
    .map((d: any) => ({ id: d.id, data: d.data() }))
    // Internal notes never leave the admin view.
    .filter(({ data }: any) => admin || data.internal !== true)
    .sort((a: any, b: any) => (toDate(a.data.createdAt)?.getTime() || 0) - (toDate(b.data.createdAt)?.getTime() || 0))
    .map(({ id, data }: any) => messageView(id, data, { admin }));
}

async function audit(ticketId: any, action: any, actor: any, details: any = {}) {
  try {
    await fb.db.collection('supportAuditLog').add({
      ticketId, action,
      actorType: actor.type, actorUid: actor.uid || null,
      details, createdAt: now(),
    });
  } catch (err: any) {
    Logger.warn(`Support audit ${action} for ${ticketId} failed: ${err.message}`);
  }
}

async function adminUids() {
  const uids = new Set<string>();
  if (process.env.ADMIN_UID) uids.add(process.env.ADMIN_UID);
  const snap = await fb.db.collection('users').where('role', '==', 'admin').limit(50).get()
    .catch(() => null);
  for (const doc of snap?.docs || []) uids.add(doc.id);
  return [...uids];
}

async function notifyAdmins(ticketId: any, ticket: any, messageId: any, kind: any, actorUid: any) {
  const isNew = kind === 'created';
  for (const adminUid of await adminUids()) {
    if (adminUid === actorUid) continue;
    // In-app only (no WhatsApp template for internal alerts), deduped
    // per ticket (creation) or per message (reply).
    await notify(adminUid, {
      type: isNew ? 'support_ticket_admin' : 'support_reply_admin',
      message: isNew
        ? `New support ticket ${ticket.reference} (${ticket.category}): ${ticket.subject}`
        : `New reply on support ticket ${ticket.reference}: ${ticket.subject}`,
      dedupeState: isNew ? `ticket_${ticketId}` : `message_${messageId}`,
      extra: { supportTicketId: ticketId, supportReference: ticket.reference },
    }).catch(() => {});
  }
}

/* ---------------- Validation helpers ---------------- */

function parseTicketFields(body: any = {}) {
  const category = cleanText(body.category, 40).toLowerCase();
  if (!TICKET_CATEGORIES.includes(category)) {
    throw new ApiError(400, `category must be one of: ${TICKET_CATEGORIES.join(', ')}`, 'INVALID_CATEGORY');
  }
  const subject = cleanText(body.subject, 160);
  if (subject.length < 3) throw new ApiError(400, 'subject is required (at least 3 characters)', 'SUBJECT_REQUIRED');
  const message = cleanText(body.message, 5000);
  if (message.length < 10) throw new ApiError(400, 'message is required (at least 10 characters)', 'MESSAGE_REQUIRED');
  let priority = cleanText(body.priority || 'normal', 20).toLowerCase();
  if (!TICKET_PRIORITIES.includes(priority)) {
    throw new ApiError(400, `priority must be one of: ${TICKET_PRIORITIES.join(', ')}`, 'INVALID_PRIORITY');
  }
  // Safety-category tickets are urgent by default unless set otherwise.
  if (category === 'safety' && !body.priority) priority = 'urgent';
  return { category, subject, message, priority };
}

function parseGuestContact(body: any = {}) {
  const name = cleanText(body.name, 80) || null;
  const emailRaw = cleanText(body.email, 160).toLowerCase();
  const phoneRaw = cleanText(body.phone, 32);
  let email: any = null; let phone: any = null;
  if (emailRaw) {
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailRaw)) {
      throw new ApiError(400, 'email does not look valid', 'INVALID_EMAIL');
    }
    email = emailRaw;
  }
  if (phoneRaw) {
    phone = Notifications.normalizePhoneNG(phoneRaw);
    if (!phone) throw new ApiError(400, 'phone must be a valid Nigerian mobile number (e.g. 0803 000 0000).', 'INVALID_PHONE');
  }
  if (!email && !phone) {
    throw new ApiError(400, 'Give an email address or phone number so support can reach you.', 'CONTACT_REQUIRED');
  }
  return { name, email, phone };
}

async function assertJobParticipant(jobId: any, uid: any) {
  const snap = await fb.db.collection('jobs').doc(jobId).get();
  if (!snap.exists) throw new ApiError(404, 'Job not found', 'JOB_NOT_FOUND');
  const job = snap.data();
  if (job.clientId !== uid && job.artisanId !== uid) {
    throw new ApiError(403, 'You can only link a support ticket to a job you are part of.', 'PERMISSION_DENIED');
  }
}

/** Count recent tickets matching a field, for throttling. */
async function recentCount(field: any, value: any, sinceMs: any) {
  if (!value) return 0;
  const snap = await fb.db.collection('supportTickets')
    .where(field, '==', value).limit(50).get();
  return snap.docs.filter((d: any) => (toDate(d.data().createdAt)?.getTime() || 0) >= sinceMs).length;
}

/* ---------------- Ticket creation ---------------- */

async function createTicket({ uid = null, body = {}, ip = null }: any = {}) {
  // Honeypot: a hidden field humans never fill. Reject without creating.
  if (cleanText(body.website, 200) || cleanText(body.company_website, 200)) {
    throw new ApiError(400, 'Your message could not be submitted. Please try again.', 'SUBMISSION_REJECTED');
  }
  const fields = parseTicketFields(body);
  const jobId = cleanText(body.job_id ?? body.jobId, 128) || null;

  let guest: any = null;
  if (uid) {
    if (jobId) await assertJobParticipant(jobId, uid);
    const since = Date.now() - 60 * 60 * 1000;
    if (await recentCount('requesterUid', uid, since) >= USER_MAX_PER_HOUR) {
      throw new ApiError(429, 'You have opened several tickets in the last hour. Please reply on an existing ticket instead.', 'TICKET_RATE_LIMITED');
    }
  } else {
    if (jobId) {
      throw new ApiError(400, 'Sign in to link a ticket to a specific job, or mention the job details in your message.', 'JOB_LINK_REQUIRES_AUTH');
    }
    guest = parseGuestContact(body);
    const since = Date.now() - 60 * 60 * 1000;
    const ipHash = ip ? hashValue(ip) : null;
    const [byEmail, byPhone, byIp] = await Promise.all([
      recentCount('guestEmail', guest.email, since),
      recentCount('guestPhone', guest.phone, since),
      recentCount('guestIpHash', ipHash, since),
    ]);
    if (Math.max(byEmail, byPhone) >= GUEST_MAX_PER_HOUR || byIp >= GUEST_IP_MAX_PER_HOUR) {
      throw new ApiError(429, 'Too many support tickets from this contact in the last hour. Please wait, or reply on your existing ticket link.', 'TICKET_RATE_LIMITED');
    }
    guest = { ...guest, ipHash };
  }

  const reference = await uniqueReference();
  const ticketData = {
    reference,
    category: fields.category,
    subject: fields.subject,
    status: 'open',
    priority: fields.priority,
    requesterUid: uid || null,
    guest: guest ? { name: guest.name, email: guest.email, phone: guest.phone } : null,
    guestEmail: guest?.email || null,
    guestPhone: guest?.phone || null,
    guestIpHash: guest?.ipHash || null,
    jobId: jobId || null,
    assignedToUid: null,
    messageCount: 1,
    lastReplyBy: uid ? 'user' : 'guest',
    createdAt: now(), updatedAt: now(), lastMessageAt: now(),
    resolvedAt: null, closedAt: null,
  };
  const ref = await fb.db.collection('supportTickets').add(ticketData);
  const msgRef = await fb.db.collection('supportMessages').add({
    ticketId: ref.id,
    authorType: uid ? 'user' : 'guest',
    authorUid: uid || null,
    body: fields.message,
    internal: false,
    createdAt: now(),
  });
  await audit(ref.id, 'created', { type: uid ? 'user' : 'guest', uid },
    { reference, category: fields.category, priority: fields.priority });
  await notifyAdmins(ref.id, ticketData, msgRef.id, 'created', uid);

  const view = ticketView(ref.id, { ...ticketData, createdAt: new Date(), updatedAt: new Date(), lastMessageAt: new Date() });
  return {
    ticket: view,
    messages: await threadMessages(ref.id),
    ...(guest ? {
      guest_token: makeGuestToken(ref.id),
      guest_link_note: 'Keep this private link to read replies and continue the conversation. Anyone with the link can view this ticket.',
    } : {}),
  };
}

/* ---------------- User / guest thread actions ---------------- */

async function ownTicket(ticketId: any, uid: any) {
  const { ref, ticket } = await loadTicket(ticketId);
  // Own-only, indistinguishable from missing for other users.
  if (!uid || ticket.requesterUid !== uid) {
    throw new ApiError(404, 'Ticket not found', 'TICKET_NOT_FOUND');
  }
  return { ref, ticket };
}

async function guestTicket(token: any) {
  const ticketId = parseGuestToken(token);
  const { ref, ticket } = await loadTicket(ticketId);
  if (ticket.requesterUid) throw new ApiError(404, 'Ticket not found', 'TICKET_NOT_FOUND');
  return { ref, ticket, ticketId };
}

async function getUserTicket(ticketId: any, uid: any) {
  const { ticket } = await ownTicket(ticketId, uid);
  return { ticket: ticketView(ticketId, ticket), messages: await threadMessages(ticketId) };
}

async function getGuestTicket(token: any) {
  const { ticket, ticketId } = await guestTicket(token);
  return { ticket: ticketView(ticketId, ticket), messages: await threadMessages(ticketId) };
}

async function listUserTickets(uid: any, { status = null }: any = {}) {
  const snap = await fb.db.collection('supportTickets')
    .where('requesterUid', '==', uid).limit(100).get();
  return snap.docs
    .map((d: any) => ticketView(d.id, d.data()))
    .filter((t: any) => !status || t.status === status)
    .sort((a: any, b: any) => String(b.last_message_at || '').localeCompare(String(a.last_message_at || '')));
}

async function addRequesterReply({ ref, ticket, ticketId, actor, body }: any) {
  const message = cleanText(body?.message ?? body?.body, 5000);
  if (message.length < 2) throw new ApiError(400, 'message is required', 'MESSAGE_REQUIRED');
  if (ticket.status === 'closed') {
    throw new ApiError(409, 'This ticket is closed. Reopen it to continue the conversation.', 'TICKET_CLOSED');
  }
  if ((ticket.messageCount || 0) >= MAX_MESSAGES_PER_TICKET) {
    throw new ApiError(409, 'This ticket has reached its message limit. Please open a new ticket.', 'TICKET_MESSAGE_LIMIT');
  }
  const msgRef = await fb.db.collection('supportMessages').add({
    ticketId, authorType: actor.type, authorUid: actor.uid || null,
    body: message, internal: false, createdAt: now(),
  });
  const updates = {
    status: 'pending_admin',
    lastReplyBy: actor.type,
    messageCount: (ticket.messageCount || 0) + 1,
    lastMessageAt: now(), updatedAt: now(),
    resolvedAt: null,
  };
  await ref.update(updates);
  await audit(ticketId, 'requester_reply', actor, { messageId: msgRef.id, fromStatus: ticket.status });
  await notifyAdmins(ticketId, ticket, msgRef.id, 'reply', actor.uid);
  const updated = { ...ticket, ...updates };
  return { ticket: ticketView(ticketId, updated), messages: await threadMessages(ticketId) };
}

async function replyAsUser(ticketId: any, uid: any, body: any) {
  const { ref, ticket } = await ownTicket(ticketId, uid);
  return addRequesterReply({ ref, ticket, ticketId, actor: { type: 'user', uid }, body });
}

async function replyAsGuest(token: any, body: any) {
  const { ref, ticket, ticketId } = await guestTicket(token);
  return addRequesterReply({ ref, ticket, ticketId, actor: { type: 'guest', uid: null }, body });
}

async function setRequesterStatus({ ref, ticket, ticketId, actor, action }: any) {
  let updates;
  if (action === 'close') {
    if (ticket.status === 'closed') throw new ApiError(409, 'This ticket is already closed.', 'TICKET_CLOSED');
    updates = { status: 'closed', closedAt: now(), updatedAt: now() };
  } else { // reopen
    if (!['closed', 'resolved'].includes(ticket.status)) {
      throw new ApiError(409, 'Only a resolved or closed ticket can be reopened.', 'TICKET_NOT_CLOSED');
    }
    updates = { status: 'open', closedAt: null, resolvedAt: null, updatedAt: now() };
  }
  await ref.update(updates);
  await audit(ticketId, action === 'close' ? 'closed_by_requester' : 'reopened_by_requester',
    actor, { fromStatus: ticket.status });
  const updated = { ...ticket, ...updates };
  return { ticket: ticketView(ticketId, updated), messages: await threadMessages(ticketId) };
}

async function closeAsUser(ticketId: any, uid: any) {
  const { ref, ticket } = await ownTicket(ticketId, uid);
  return setRequesterStatus({ ref, ticket, ticketId, actor: { type: 'user', uid }, action: 'close' });
}
async function reopenAsUser(ticketId: any, uid: any) {
  const { ref, ticket } = await ownTicket(ticketId, uid);
  return setRequesterStatus({ ref, ticket, ticketId, actor: { type: 'user', uid }, action: 'reopen' });
}
async function closeAsGuest(token: any) {
  const { ref, ticket, ticketId } = await guestTicket(token);
  return setRequesterStatus({ ref, ticket, ticketId, actor: { type: 'guest', uid: null }, action: 'close' });
}
async function reopenAsGuest(token: any) {
  const { ref, ticket, ticketId } = await guestTicket(token);
  return setRequesterStatus({ ref, ticket, ticketId, actor: { type: 'guest', uid: null }, action: 'reopen' });
}

/* ---------------- Admin queue + actions ---------------- */

async function adminQueue({ status = null, priority = null, category = null, assigned = null, search = null, limit = 100 }: any = {}) {
  const snap = await fb.db.collection('supportTickets').limit(1000).get();
  const q = cleanText(search, 120).toLowerCase();
  const tickets = snap.docs
    .map((d: any) => ({ id: d.id, data: d.data(), view: ticketView(d.id, d.data(), { admin: true }) }))
    .filter(({ view }: any) => (!status || view.status === status)
      && (!priority || view.priority === priority)
      && (!category || view.category === category)
      && (assigned === null || assigned === undefined || assigned === ''
        || (assigned === 'unassigned' ? !view.assigned_to : view.assigned_to === assigned))
      && (!q || view.reference.toLowerCase().includes(q)
        || view.subject.toLowerCase().includes(q)))
    // Oldest first: the longest-waiting ticket is worked first.
    .sort((a: any, b: any) => (toDate(a.data.createdAt)?.getTime() || 0) - (toDate(b.data.createdAt)?.getTime() || 0))
    .slice(0, Math.min(Math.max(Number(limit) || 100, 1), 500))
    .map(({ view }: any) => view);
  const counts: Record<string, number> = { total: tickets.length, open: 0, pending_admin: 0, pending_user: 0, unassigned: 0 };
  for (const t of tickets) {
    if (counts[t.status] !== undefined) counts[t.status]++;
    if (!t.assigned_to && !['resolved', 'closed'].includes(t.status)) counts.unassigned++;
  }
  return { tickets, counts };
}

async function adminGetTicket(ticketId: any) {
  const { ticket } = await loadTicket(ticketId);
  const auditSnap = await fb.db.collection('supportAuditLog')
    .where('ticketId', '==', ticketId).limit(200).get();
  const auditLog = auditSnap.docs
    .map((d: any) => ({ id: d.id, ...d.data() }))
    .sort((a: any, b: any) => (toDate(a.createdAt)?.getTime() || 0) - (toDate(b.createdAt)?.getTime() || 0))
    .map((e: any) => ({
      id: e.id, action: e.action, actor_type: e.actorType,
      actor_uid: e.actorUid, details: e.details || {}, created_at: toIso(e.createdAt),
    }));
  return {
    ticket: ticketView(ticketId, ticket, { admin: true }),
    messages: await threadMessages(ticketId, { admin: true }),
    audit_log: auditLog,
  };
}

async function notifyRequesterOfAdminReply(ticketId: any, ticket: any, messageId: any) {
  const message = `Support replied to your ticket ${ticket.reference}. Open Artiva to read the reply.`;
  if (ticket.requesterUid) {
    return Notifications.notifyUser({
      uid: ticket.requesterUid,
      event: 'support_reply',
      message,
      entityId: ticketId,
      dedupeState: `message_${messageId}`,
      reference: ticket.reference,
      extra: { supportTicketId: ticketId, supportReference: ticket.reference },
    });
  }
  if (ticket.guest?.phone) {
    // Guest gave this number for support contact; template carries STOP.
    return Notifications.notifyExternalPhone({
      phone: ticket.guest.phone,
      event: 'support_reply',
      entityId: ticketId,
      dedupeState: `message_${messageId}`,
      name: ticket.guest.name || 'there',
      reference: ticket.reference,
    });
  }
  return { status: 'in-app-only', note: 'Guest ticket with email-only contact; no WhatsApp/in-app channel. Reply is visible on the guest ticket link.' };
}

async function adminReply(adminUid: any, ticketId: any, body: any = {}) {
  const { ref, ticket } = await loadTicket(ticketId);
  const message = cleanText(body.message ?? body.body, 5000);
  if (message.length < 2) throw new ApiError(400, 'message is required', 'MESSAGE_REQUIRED');
  if (ticket.status === 'closed') {
    throw new ApiError(409, 'This ticket is closed. Reopen it (set status) before replying.', 'TICKET_CLOSED');
  }
  const msgRef = await fb.db.collection('supportMessages').add({
    ticketId, authorType: 'admin', authorUid: adminUid,
    body: message, internal: false, createdAt: now(),
  });
  const updates = {
    status: 'pending_user',
    lastReplyBy: 'admin',
    messageCount: (ticket.messageCount || 0) + 1,
    lastMessageAt: now(), updatedAt: now(),
    resolvedAt: null,
    ...(ticket.assignedToUid ? {} : { assignedToUid: adminUid }),
  };
  await ref.update(updates);
  await audit(ticketId, 'admin_reply', { type: 'admin', uid: adminUid },
    { messageId: msgRef.id, fromStatus: ticket.status });
  const notification = await notifyRequesterOfAdminReply(ticketId, ticket, msgRef.id)
    .catch((err: any) => ({ status: 'error', error: err.message }));
  return {
    ticket: ticketView(ticketId, { ...ticket, ...updates }, { admin: true }),
    messages: await threadMessages(ticketId, { admin: true }),
    notification_status: notification.status,
  };
}

async function adminNote(adminUid: any, ticketId: any, body: any = {}) {
  const { ticket } = await loadTicket(ticketId);
  const message = cleanText(body.message ?? body.body ?? body.note, 5000);
  if (message.length < 2) throw new ApiError(400, 'note is required', 'MESSAGE_REQUIRED');
  const msgRef = await fb.db.collection('supportMessages').add({
    ticketId, authorType: 'admin', authorUid: adminUid,
    body: message, internal: true, createdAt: now(),
  });
  await audit(ticketId, 'internal_note', { type: 'admin', uid: adminUid },
    { messageId: msgRef.id, ticketStatus: ticket.status });
  return {
    ticket: ticketView(ticketId, ticket, { admin: true }),
    messages: await threadMessages(ticketId, { admin: true }),
  };
}

async function adminUpdate(adminUid: any, ticketId: any, body: any = {}) {
  const { ref, ticket } = await loadTicket(ticketId);
  const updates: DocData = {};
  const changes: DocData = {};
  if (body.status !== undefined) {
    const status = cleanText(body.status, 30).toLowerCase();
    if (!TICKET_STATUSES.includes(status)) {
      throw new ApiError(400, `status must be one of: ${TICKET_STATUSES.join(', ')}`, 'INVALID_STATUS');
    }
    updates.status = status;
    changes.status = { from: ticket.status, to: status };
    if (status === 'resolved') updates.resolvedAt = now();
    if (status === 'closed') updates.closedAt = now();
    if (['open', 'pending_user', 'pending_admin'].includes(status)) {
      updates.resolvedAt = null; updates.closedAt = null;
    }
  }
  if (body.priority !== undefined) {
    const priority = cleanText(body.priority, 20).toLowerCase();
    if (!TICKET_PRIORITIES.includes(priority)) {
      throw new ApiError(400, `priority must be one of: ${TICKET_PRIORITIES.join(', ')}`, 'INVALID_PRIORITY');
    }
    updates.priority = priority;
    changes.priority = { from: ticket.priority || 'normal', to: priority };
  }
  const assignRaw = body.assigned_to ?? body.assignedToUid ?? body.assigned_to_uid;
  if (assignRaw !== undefined) {
    const assignee = cleanText(assignRaw, 128) || null;
    if (assignee && assignee !== process.env.ADMIN_UID) {
      const snap = await fb.db.collection('users').doc(assignee).get();
      if (!snap.exists || snap.data().role !== 'admin') {
        throw new ApiError(400, 'assigned_to must be an admin user (or empty to unassign).', 'INVALID_ASSIGNEE');
      }
    }
    updates.assignedToUid = assignee;
    changes.assigned_to = { from: ticket.assignedToUid || null, to: assignee };
  }
  if (Object.keys(updates).length === 0) {
    throw new ApiError(400, 'Nothing to update: pass status, priority and/or assigned_to.', 'NOTHING_TO_UPDATE');
  }
  updates.updatedAt = now();
  await ref.update(updates);
  await audit(ticketId, 'admin_update', { type: 'admin', uid: adminUid }, changes);
  return {
    ticket: ticketView(ticketId, { ...ticket, ...updates }, { admin: true }),
    messages: await threadMessages(ticketId, { admin: true }),
  };
}

/* ---------------- Help centre ---------------- */

function slugify(value: any) {
  return cleanText(value, 120).toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80);
}

function parseTranslations(body: any = {}, existing: any = {}) {
  const input = body.translations && typeof body.translations === 'object'
    ? body.translations : {};
  // Flat title/body fields are the English source.
  if (body.title !== undefined || body.body !== undefined) {
    input.en = {
      title: body.title ?? existing.en?.title,
      body: body.body ?? existing.en?.body,
    };
  }
  const out: DocData = { ...existing };
  for (const lang of LanguageService.SUPPORTED_LANGUAGES) {
    if (input[lang] === undefined) continue;
    const title = cleanText(input[lang]?.title, 200);
    const text = cleanText(input[lang]?.body, 20000);
    if (!title && !text) { delete out[lang]; continue; }
    if (!title || !text) {
      throw new ApiError(400, `translations.${lang} needs both title and body (or neither).`, 'INVALID_TRANSLATION');
    }
    out[lang] = { title, body: text };
  }
  if (!out.en?.title || !out.en?.body) {
    throw new ApiError(400, 'An English title and body are required (other languages fall back to English).', 'ENGLISH_REQUIRED');
  }
  return out;
}

function articleView(slug: any, a: any, { lang = 'en', admin = false }: any = {}) {
  const code = LanguageService.normalizeLanguage(lang) || 'en';
  const translations = a.translations || {};
  const used = translations[code] ? code : 'en';
  const content = translations[used] || { title: '', body: '' };
  return {
    slug,
    category: a.category,
    title: content.title,
    body: content.body,
    language: used,
    requested_language: code,
    available_languages: Object.keys(translations),
    published: a.published === true,
    sort_order: a.sortOrder ?? 0,
    ...(admin ? { translations, seeded: a.seeded === true } : {}),
    created_at: toIso(a.createdAt),
    updated_at: toIso(a.updatedAt),
  };
}

async function loadArticles() {
  const snap = await fb.db.collection('helpArticles').limit(500).get();
  return snap.docs.map((d: any) => ({ slug: d.id, data: d.data() }));
}

async function listArticles({ search = null, category = null, lang = 'en', admin = false }: any = {}) {
  let articles = await loadArticles();
  if (articles.length === 0 && !admin) {
    // First run: publish the seeded set so the help centre is never an
    // empty shell. Only when completely empty — admin deletions stick.
    await seedArticles('system');
    articles = await loadArticles();
  }
  const q = cleanText(search, 120).toLowerCase();
  const tokens = q.split(/\s+/).filter(Boolean);
  const views = articles
    .filter(({ data }: any) => admin || data.published === true)
    .filter(({ data }: any) => !category || data.category === category)
    .map(({ slug, data }: any) => articleView(slug, data, { lang, admin }))
    .filter((view: any) => {
      if (!tokens.length) return true;
      const haystack = `${view.title} ${view.body} ${view.category} ${view.slug}`.toLowerCase();
      return tokens.every((t: any) => haystack.includes(t));
    })
    .sort((a: any, b: any) => (a.sort_order - b.sort_order)
      || a.category.localeCompare(b.category)
      || a.title.localeCompare(b.title));
  return views;
}

async function getArticle(slug: any, { lang = 'en', admin = false }: any = {}) {
  const clean = slugify(slug);
  let snap = await fb.db.collection('helpArticles').doc(clean).get();
  if (!snap.exists && !admin) {
    const all = await loadArticles();
    if (all.length === 0) {
      await seedArticles('system');
      snap = await fb.db.collection('helpArticles').doc(clean).get();
    }
  }
  if (!snap.exists || (!admin && snap.data().published !== true)) {
    throw new ApiError(404, 'Help article not found', 'ARTICLE_NOT_FOUND');
  }
  return articleView(clean, snap.data(), { lang, admin });
}

async function listCategories({ lang = 'en' }: any = {}) {
  const articles = await listArticles({ lang });
  const counts = new Map(HELP_CATEGORIES.map((c: any) => [c, 0]));
  for (const a of articles) counts.set(a.category, (counts.get(a.category) || 0) + 1);
  return [...counts.entries()]
    .filter(([, count]) => count > 0)
    .map(([category, count]) => ({ category, article_count: count }));
}

function parseArticleFields(body: any = {}, existing: any = null) {
  const category = cleanText(body.category ?? existing?.category, 60).toLowerCase();
  if (!/^[a-z][a-z0-9_]{1,59}$/.test(category)) {
    throw new ApiError(400, 'category must be a lowercase slug (letters, numbers, underscores).', 'INVALID_CATEGORY');
  }
  const translations = parseTranslations(body, existing?.translations || {});
  const published = body.published !== undefined ? body.published === true
    : (existing ? existing.published === true : false);
  const sortOrder = body.sort_order !== undefined || body.sortOrder !== undefined
    ? Number(body.sort_order ?? body.sortOrder) : (existing?.sortOrder ?? 0);
  if (!Number.isFinite(sortOrder)) throw new ApiError(400, 'sort_order must be a number', 'INVALID_SORT_ORDER');
  return { category, translations, published, sortOrder };
}

async function createArticle(adminUid: any, body: any = {}) {
  const slug = slugify(body.slug || body.title || body.translations?.en?.title);
  if (!slug || slug.length < 3) throw new ApiError(400, 'slug (or a title to derive it from) is required', 'SLUG_REQUIRED');
  const ref = fb.db.collection('helpArticles').doc(slug);
  if ((await ref.get()).exists) {
    throw new ApiError(409, `A help article with slug "${slug}" already exists.`, 'ARTICLE_EXISTS');
  }
  const fields = parseArticleFields(body);
  const data = {
    ...fields, seeded: false,
    createdBy: adminUid, updatedBy: adminUid, createdAt: now(), updatedAt: now(),
  };
  await ref.set(data);
  return articleView(slug, { ...data, createdAt: new Date(), updatedAt: new Date() }, { admin: true });
}

async function updateArticle(adminUid: any, slug: any, body: any = {}) {
  const clean = slugify(slug);
  const ref = fb.db.collection('helpArticles').doc(clean);
  const snap = await ref.get();
  if (!snap.exists) throw new ApiError(404, 'Help article not found', 'ARTICLE_NOT_FOUND');
  if (body.slug !== undefined && slugify(body.slug) !== clean) {
    throw new ApiError(400, 'slug is immutable; create a new article instead.', 'SLUG_IMMUTABLE');
  }
  const fields = parseArticleFields(body, snap.data());
  const data = { ...snap.data(), ...fields, updatedBy: adminUid, updatedAt: now() };
  await ref.set(data, { merge: true });
  return articleView(clean, data, { admin: true });
}

async function deleteArticle(slug: any) {
  const clean = slugify(slug);
  const ref = fb.db.collection('helpArticles').doc(clean);
  if (!(await ref.get()).exists) throw new ApiError(404, 'Help article not found', 'ARTICLE_NOT_FOUND');
  await ref.delete();
  return { slug: clean, deleted: true };
}

/* Seed articles: written from actual product behaviour (docs/ + code).
 * English source; ha/yo/ig/pcm fall back to English until an admin adds
 * translations. Idempotent: existing slugs are never overwritten. */
const SEED_ARTICLES = [
  {
    slug: 'how-escrow-payment-works', category: 'payments_escrow', sortOrder: 10,
    title: 'How escrow payment works on Artiva',
    body: 'When you confirm a job, you pay through Paystack and the money is held for that job — it is not paid to the artisan yet.\n\nThe artisan can see that payment is held and start work. When the work is done, the artisan marks it complete and you confirm completion in the app. Only then is the payout released to the artisan\'s bank account.\n\nIf something goes wrong before you confirm, do not confirm completion. You can open a dispute on the job, which freezes the held money until Artiva reviews it, or contact support with your job details.',
  },
  {
    slug: 'platform-fee-and-commission', category: 'payments_escrow', sortOrder: 20,
    title: 'The ₦500 platform fee and 10% commission',
    body: 'The amount a client pays for a job is the agreed job value plus a flat ₦500 platform fee. If a guarantee levy line is shown at checkout, that amount is added as well and appears on your receipt — when no levy line is shown, no levy is charged.\n\nWhen the job is released, the artisan receives the job value minus a 10% commission, and minus any approved materials (proforma) amount already paid to a supplier for that job.\n\nPromo discounts are funded by Artiva, not the artisan: a promo reduces what the client pays (and Artiva\'s revenue), never the artisan\'s payout. Wallet credit works the same way at checkout.',
  },
  {
    slug: 'disputes-and-refunds', category: 'disputes_refunds', sortOrder: 10,
    title: 'Opening a dispute and how refunds work',
    body: 'A dispute can be opened on a job while payment is held in escrow. Opening one freezes the money: it cannot be released, refunded or spent on materials until the dispute is decided.\n\nBoth sides can add their account and evidence. An admin then decides one of three outcomes: release (artisan is paid), refund (client is repaid, including the platform fee and commission, minus any materials already disbursed), or split (the admin sets how the remaining amount is divided; the fee and commission are kept, as on a normal release).\n\nRefunds return what you actually paid: cash goes back through Paystack, wallet credit is re-credited to your wallet, and a promo discount portion is not paid out as cash. A dispute can also be withdrawn or rejected, which unfreezes the job without moving money.',
  },
  {
    slug: 'safety-sos-and-arrival-code', category: 'safety', sortOrder: 10,
    title: 'Staying safe: SOS, arrival code and sharing job status',
    body: 'Artiva alerts its admin team and your own emergency contacts — it is not connected to police or emergency services and cannot send help itself. In immediate danger, call 112.\n\nYou can save up to 3 emergency contacts in the Safety Centre. During an active job, either side can press SOS; admins and the presser\'s emergency contacts are alerted, and the other party is not told who pressed it.\n\nFor funded jobs the client sees a 4-digit arrival code. Share it only when the artisan has actually arrived; the artisan enters it to confirm arrival. You can also create a signed share link (24 hours by default, up to 72) so a trusted person can see the job status, trade, scheduled time and area — never your exact address, phone number or amounts. You can revoke the link at any time.\n\nLive location sharing is opt-in, only during the job window, and expires after the job ends. Reporting or blocking a user is done from the job or Safety Centre; blocking prevents future matching and new chats between you.',
  },
  {
    slug: 'promo-codes-and-wallet-credit', category: 'promo_wallet', sortOrder: 10,
    title: 'Promo codes and wallet credit',
    body: 'At checkout you can apply one promo code and/or wallet credit toward the job total (job value + ₦500 fee, plus a guarantee levy only when one is shown). Together they cannot exceed the total; if they cover everything, no card payment is needed and escrow is funded immediately.\n\nPercent promos apply to the job value, not the fee, and may have a maximum discount, a minimum job value, a trade restriction, a first-job-only rule, per-user and total limits, and a validity window. The checkout preview shows the exact discount before you pay.\n\nWallet credit is issued in lots that expire (90 days by default). It is spent oldest-expiring first, and your wallet screen shows your balance, lots and expiry dates. If a job is refunded, the wallet portion is re-credited as a new lot; a promo portion is not returned as cash or credit.',
  },
  {
    slug: 'scheduling-reminders-and-recurring-jobs', category: 'scheduling', sortOrder: 10,
    title: 'Scheduling a job, reminders and recurring visits',
    body: 'Jobs can be booked as soon as possible or scheduled for a date and time. Artisans set their availability and blocked dates; matching, quote invites and fixed-price bookings respect them, and a slot that clashes with an existing job cannot be double-booked.\n\nBoth sides get a reminder the day before and 2 hours before a scheduled job. Rescheduling is by agreement: one side proposes a new time and the other accepts or declines.\n\nFor regular work you can set up a recurring plan (weekly, every two weeks, or monthly). Each visit becomes its own job with its own escrow payment — there is no automatic charging, so each visit must be paid to confirm it. Plans can be paused, a visit skipped, or the plan cancelled.',
  },
  {
    slug: 'getting-and-giving-quotes', category: 'jobs_quotes', sortOrder: 10,
    title: 'How quotes work for clients and artisans',
    body: 'In quote mode, a client posts the job with a target budget and up to 5 eligible artisans are invited to quote before a deadline. Quotes are sealed: artisans cannot see each other\'s prices.\n\nThe client compares the quotes received and accepts one. Accepting is final for that round — the accepted price becomes the job value and payment goes through escrow as normal. Quotes must be between 10% and 300% of the target budget, so extreme prices are rejected automatically.\n\nIf no quote is accepted before the deadline, the round closes and the client can extend it once, close it, or post the job for normal matching instead. No payment is taken for a quote round that does not result in an accepted quote.',
  },
  {
    slug: 'fixed-price-services', category: 'catalogue', sortOrder: 10,
    title: 'Booking a fixed-price service',
    body: 'Fixed-price services have a set price shown upfront, including what is and is not included. Optional add-ons (for example an extra room) are priced before you book, and the total is frozen on your booking — later price changes never change what you agreed.\n\nNo payment is taken at booking. Verified artisans in that trade who have opted in to fixed-price work are invited, and the first to accept gets the job. You then pay through escrow, and promo codes and wallet credit apply as usual.\n\nIf nobody accepts within the accept window, the booking expires with no charge. You can convert it to an open job (the fixed price becomes your target budget) or cancel it. The fixed price covers the listed inclusions only; extra work or materials go through the proforma flow, agreed before purchase — the price is not renegotiated in chat.',
  },
  {
    slug: 'artisan-verification', category: 'account_verification', sortOrder: 10,
    title: 'How artisan verification works',
    body: 'Before an artisan profile becomes available for jobs, an administrator reviews the submitted identity document, NIN details, payout-account setup and work samples. This is an identity and profile review — it is not a criminal background check, and Artiva does not claim otherwise.\n\nVerified artisans can receive matches, quote invitations and fixed-price bookings, and get a public profile page they can share. If verification is not approved, the artisan is told what to fix and can resubmit.\n\nTrust tiers (Verified, Trusted, Top Pro, Elite) and badges are computed from real completed jobs, ratings and dispute history. A background-check badge is only shown when an admin has recorded an attestation with an expiry date.',
  },
  {
    slug: 'artisan-payouts-and-earnings', category: 'payouts_earnings', sortOrder: 10,
    title: 'Artisan payouts and earnings',
    body: 'You are paid from escrow after the client confirms completion (or after a dispute is decided in your favour). Your payout is the job value minus the 10% commission, minus any approved materials amount already paid to a supplier for that job. The client\'s ₦500 platform fee is separate and is not deducted from you.\n\nMaterials for a job go through a proforma: you submit the supplier invoice, an admin approves it, and the supplier is paid from the held funds before your final payout.\n\nYour earnings screen shows what you have earned, what is still held in escrow, what is pending, and your payout history. Payouts go to the bank account from your payout setup, and the final status is recorded from Paystack.',
  },
  {
    slug: 'referrals', category: 'referrals', sortOrder: 10,
    title: 'Referring people to Artiva',
    body: 'Every account has a referral code and share link. When someone signs up with your code, they are attributed to you.\n\nA referral qualifies when the referred client\'s first job completes with payment released. If a referral reward is active at that time, it is credited to your Artiva wallet automatically, once. If no reward is active, the referral is tracked only and no amount is promised — check your referral card for the current status before sharing.',
  },
  {
    slug: 'guarantee-fund-and-claims', category: 'payments_escrow', sortOrder: 30,
    title: 'The guarantee fund and making a claim',
    body: 'The guarantee fund only covers jobs where a guarantee levy line was shown at checkout and appears on the receipt. If your receipt has no levy line, that job has no guarantee coverage — the guarantee page in the app shows whether the fund is currently active, the levy percent, the per-job cap and the claim window.\n\nFor a covered job, the client can open a claim after the job is completed and escrow has settled, within the claim window on the receipt, for eligible damage, incomplete work or theft connected to the job. A claim needs a description, photo evidence, and an amount no higher than the cap and no higher than the job value. The artisan can respond with their side and evidence, and an admin decides whether to approve in full, approve partially, or reject, with a reason. Approval is not automatic.\n\nIf a job is refunded in full and no claim was made, the levy is refunded with the rest of your payment. While payment is still held in escrow, use a dispute on the job instead of a guarantee claim — that freezes the held funds for review.',
  },
  {
    slug: 'contacting-support', category: 'support', sortOrder: 10,
    title: 'Contacting support and tracking your ticket',
    body: 'Use the support form in the app or on the help centre page. Signed-in users can link a ticket to a specific job they are part of; guests should leave an email address or phone number and keep the private ticket link shown after submitting — anyone with that link can view the ticket, so do not share it publicly.\n\nEvery ticket gets a reference code like SUP-XXXXXX. Quote it if you contact us again about the same issue. You can reply, close and reopen your ticket from My tickets (or your guest link). When support replies, signed-in users get an in-app notification, and a WhatsApp message if WhatsApp alerts are configured and enabled for your account.\n\nFor a job problem where money is held, also consider opening a dispute on the job itself — that freezes the funds while it is reviewed. For immediate danger, call 112; support tickets are not an emergency channel.',
  },
];

async function seedArticles(actorUid: any = 'system') {
  const created: string[] = []; const existing: string[] = [];
  for (const seed of SEED_ARTICLES) {
    const ref = fb.db.collection('helpArticles').doc(seed.slug);
    if ((await ref.get()).exists) { existing.push(seed.slug); continue; }
    await ref.set({
      category: seed.category,
      translations: { en: { title: seed.title, body: seed.body } },
      published: true,
      sortOrder: seed.sortOrder,
      seeded: true,
      createdBy: actorUid, updatedBy: actorUid,
      createdAt: now(), updatedAt: now(),
    });
    created.push(seed.slug);
  }
  return { created, existing, total: SEED_ARTICLES.length };
}

export {
  TICKET_CATEGORIES, TICKET_STATUSES, TICKET_PRIORITIES, HELP_CATEGORIES,
  SEED_ARTICLES,
  createTicket, listUserTickets, getUserTicket, getGuestTicket,
  replyAsUser, replyAsGuest, closeAsUser, reopenAsUser, closeAsGuest, reopenAsGuest,
  adminQueue, adminGetTicket, adminReply, adminNote, adminUpdate,
  listArticles, getArticle, listCategories,
  createArticle, updateArticle, deleteArticle, seedArticles,
  // exported for tests
  makeGuestToken as _makeGuestToken,
  parseGuestToken as _parseGuestToken,
};
