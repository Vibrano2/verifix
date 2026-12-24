import * as crypto from 'crypto';
import { fb, DocData } from '../db';
import { ApiError } from '../errors';
import { Logger } from '../logger';
import { publicArtisan, jobView, toIso, notify } from '../helpers';

/** B2B property-manager organisations ported from Artiva backend services/organizations. */

/**
 * B2B property-manager accounts (docs/ORGANIZATIONS.md).
 *
 * Collections:
 * - organizations/{id} {name,type estate|agency|company,contactEmail,
 *   contactPhone,city,ownerId,status}
 * - orgMembers/{orgId}_{uid} {orgId,uid,role owner|admin|member|viewer,
 *   status active, perJobLimitKobo, monthlyLimitKobo} (null = no limit)
 * - orgInvites/{id} {orgId,email,phone,role,tokenHash,expiresAt,status
 *   pending|accepted|revoked|expired,invitedBy,acceptedBy}
 * - orgProperties/{id} {orgId,name,address,city,area,unitsCount,notes,
 *   accessInstructions,status active|archived} — address/notes/access are
 *   private to org members; only the address is copied onto a job as its
 *   location (visible to job participants, like any job location).
 * - orgPreferredArtisans/{orgId}_{artisanId} {orgId,artisanId,addedBy}
 * - orgApprovalRequests/{id} {orgId,propertyId,requestedBy,mode,amountKobo,
 *   reasons,payload,status pending|approved|rejected|consumed|expired,
 *   decidedBy,decisionReason,expiresAt,jobId}
 * - orgAuditLog/{id} {orgId,actorUid,action,targetUid,details,createdAt}
 *
 * Permission matrix (enforced here, server-side):
 *   view org/properties/jobs/analytics/statement : owner admin member viewer
 *   book jobs for a property                     : owner admin member
 *   export statement CSV                         : owner admin member
 *   manage properties / preferred pool           : owner admin
 *   invite / manage member+viewer / set limits   : owner admin
 *   manage admins / transfer ownership           : owner only
 *   decide approval requests (never own)         : owner admin
 *
 * Approval flow: a booking whose job value exceeds the member's per-job
 * limit, or would push their committed spend this Lagos month over their
 * monthly limit, creates NO job. It creates a pending approval request
 * holding the booking payload. An owner/admin (not the requester) approves
 * or rejects. After approval the requester completes the booking by
 * resubmitting the payload with approval_request_id; the approval is
 * single-use, bound to org/property/mode/requester and an amount ceiling,
 * and expires. Until then nothing is matched, invited or paid.
 */

const nowTs = (): any => fb.FieldValue.serverTimestamp();
const ORG_TYPES = ['estate', 'agency', 'company'];
const ROLES = ['owner', 'admin', 'member', 'viewer'];
const INVITABLE_ROLES = ['admin', 'member', 'viewer'];
const PLATFORM_FEE_KOBO = 50000; // ₦500, mirrors escrow PLATFORM_MATCH_FEE
const DAY_MS = 24 * 60 * 60 * 1000;

const memberIdFor = (orgId: string, uid: string): string => `${orgId}_${uid}`;
const poolIdFor = (orgId: string, artisanId: string): string => `${orgId}_${artisanId}`;
const clean = (v: any, max: number): string => String(v ?? '').trim().slice(0, max);
const isVerified = (p: DocData | null | undefined): boolean => Boolean(p && (p.isVerified || p.verified || p.is_verified));

function inviteExpiryDays(): number {
  const n = Number(process.env.ORG_INVITE_EXPIRY_DAYS);
  return Number.isInteger(n) && n >= 1 && n <= 30 ? n : 7;
}
function approvalExpiryDays(): number {
  const n = Number(process.env.ORG_APPROVAL_EXPIRY_DAYS);
  return Number.isInteger(n) && n >= 1 && n <= 30 ? n : 7;
}

function normalizeEmail(raw: any): string | null {
  const email = clean(raw, 254).toLowerCase();
  if (!email) return null;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new ApiError(400, 'A valid email address is required.', 'INVALID_EMAIL');
  }
  return email;
}

/** Nigerian numbers normalized to +234XXXXXXXXXX; other +intl kept as-is. */
function normalizePhone(raw: any): string | null {
  const text = clean(raw, 32);
  if (!text) return null;
  let digits = text.replace(/[^\d+]/g, '');
  if (digits.startsWith('+234')) digits = digits.slice(1);
  if (/^234[789]\d{9}$/.test(digits)) return `+${digits}`;
  if (/^0[789]\d{9}$/.test(digits)) return `+234${digits.slice(1)}`;
  if (/^[789]\d{9}$/.test(digits)) return `+234${digits}`;
  if (/^\+\d{8,15}$/.test(text.replace(/[\s()-]/g, ''))) return text.replace(/[\s()-]/g, '');
  throw new ApiError(400, 'A valid phone number is required.', 'INVALID_PHONE');
}

function parseLimitKobo(raw: any, field: string): number | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null || raw === '') return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > 10_000_000_000) {
    throw new ApiError(400, `${field} must be a non-negative integer kobo amount, or null for no limit.`, 'INVALID_LIMIT');
  }
  return n;
}

function permissionsFor(role: string): Record<string, boolean> {
  const manage = role === 'owner' || role === 'admin';
  return {
    view: true,
    book: role !== 'viewer',
    export_statement: role !== 'viewer',
    manage_properties: manage,
    manage_pool: manage,
    manage_team: manage,
    manage_admins: role === 'owner',
    transfer_ownership: role === 'owner',
    decide_approvals: manage,
  };
}

/* ---------------- Loading + authorization ---------------- */

async function loadOrg(orgId: string) {
  const ref = fb.db.collection('organizations').doc(orgId);
  const snap = await ref.get();
  if (!snap.exists) throw new ApiError(404, 'Organisation not found.', 'ORG_NOT_FOUND');
  return { ref, org: snap.data() };
}

async function getMembership(orgId: string, uid: string) {
  const snap = await fb.db.collection('orgMembers').doc(memberIdFor(orgId, uid)).get();
  if (!snap.exists || snap.data().status !== 'active') return null;
  return snap.data();
}

/** Non-members get 404 so org existence/contents never leak across orgs. */
async function requireMember(orgId: string, uid: string) {
  const { ref, org } = await loadOrg(orgId).catch((err: any) => {
    if (err.code === 'ORG_NOT_FOUND') throw err;
    throw err;
  });
  const member = await getMembership(orgId, uid);
  if (!member) throw new ApiError(404, 'Organisation not found.', 'ORG_NOT_FOUND');
  return { ref, org, member };
}

function requirePermission(member: DocData, permission: string) {
  if (!permissionsFor(member.role)[permission]) {
    throw new ApiError(403, `Your ${member.role} role cannot do that in this organisation.`, 'ORG_PERMISSION_DENIED');
  }
}

async function listMembers(orgId: string) {
  const snap = await fb.db.collection('orgMembers').where('orgId', '==', orgId).get();
  return snap.docs.map((d: any) => d.data()).filter((m: any) => m.status === 'active');
}

async function audit(orgId: string, actorUid: string, action: string, details: DocData = {}) {
  try {
    await fb.db.collection('orgAuditLog').add({
      orgId, actorUid, action,
      targetUid: details.targetUid || null,
      details: details.details || {},
      createdAt: nowTs(),
    });
  } catch (err: any) {
    Logger.error(`Org audit write failed (${orgId}/${action}): ${err.message}`);
  }
}

async function notifyMembers(orgId: string, uids: string[], options: DocData) {
  await Promise.all([...new Set(uids.filter(Boolean))].map((uid) => notify(uid, {
    ...options, extra: { ...(options.extra || {}), orgId },
  }).catch(() => {})));
}

/* ---------------- Views ---------------- */

function orgView(id: string, org: DocData, member: DocData | null): DocData {
  return {
    id, org_id: id,
    name: org.name, type: org.type,
    contact_email: org.contactEmail || null,
    contact_phone: org.contactPhone || null,
    city: org.city || '',
    owner_id: org.ownerId,
    status: org.status || 'active',
    my_role: member ? member.role : null,
    permissions: member ? permissionsFor(member.role) : null,
    per_job_limit_kobo: member?.perJobLimitKobo ?? null,
    monthly_limit_kobo: member?.monthlyLimitKobo ?? null,
    created_at: toIso(org.createdAt),
    updated_at: toIso(org.updatedAt),
  };
}

function memberView(m: DocData, user: DocData = {}): DocData {
  return {
    uid: m.uid,
    name: user.name || [user.first_name, user.last_name].filter(Boolean).join(' ') || null,
    email: user.email || null,
    phone: user.phone || null,
    role: m.role,
    status: m.status,
    per_job_limit_kobo: m.perJobLimitKobo ?? null,
    monthly_limit_kobo: m.monthlyLimitKobo ?? null,
    joined_at: toIso(m.joinedAt),
  };
}

function propertyView(id: string, p: DocData): DocData {
  return {
    id, property_id: id, org_id: p.orgId,
    name: p.name, address: p.address, city: p.city || '', area: p.area || '',
    units_count: p.unitsCount ?? null,
    notes: p.notes || '',
    access_instructions: p.accessInstructions || '',
    status: p.status || 'active',
    created_by: p.createdBy || null,
    created_at: toIso(p.createdAt), updated_at: toIso(p.updatedAt),
  };
}

function inviteView(id: string, inv: DocData): DocData {
  return {
    id, invite_id: id, org_id: inv.orgId,
    email: inv.email || null, phone: inv.phone || null,
    role: inv.role, status: inv.status,
    invited_by: inv.invitedBy,
    expires_at: toIso(inv.expiresAt),
    accepted_by: inv.acceptedBy || null,
    created_at: toIso(inv.createdAt),
  };
}

function approvalView(id: string, r: DocData, { includePayload = false }: { includePayload?: boolean } = {}): DocData {
  return {
    id, approval_id: id, org_id: r.orgId, property_id: r.propertyId || null,
    requested_by: r.requestedBy, mode: r.mode,
    amount_kobo: r.amountKobo, amount_naira: r.amountKobo / 100,
    reasons: r.reasons || [],
    status: r.status,
    decided_by: r.decidedBy || null,
    decision_reason: r.decisionReason || null,
    job_id: r.jobId || null,
    expires_at: toIso(r.expiresAt),
    created_at: toIso(r.createdAt), updated_at: toIso(r.updatedAt),
    ...(includePayload ? { payload: r.payload || {} } : {}),
  };
}

/* ---------------- Organisations ---------------- */

async function createOrg(uid: string, body: DocData = {}) {
  const name = clean(body.name, 120);
  if (!name) throw new ApiError(400, 'name is required.');
  const type = clean(body.type, 20).toLowerCase();
  if (!ORG_TYPES.includes(type)) {
    throw new ApiError(400, `type must be one of: ${ORG_TYPES.join(', ')}.`, 'INVALID_ORG_TYPE');
  }
  const contactEmail = normalizeEmail(body.contact_email ?? body.contactEmail);
  const contactPhone = normalizePhone(body.contact_phone ?? body.contactPhone);
  if (!contactEmail && !contactPhone) {
    throw new ApiError(400, 'A contact email or phone is required.', 'CONTACT_REQUIRED');
  }
  const city = clean(body.city, 80);
  if (!city) throw new ApiError(400, 'city is required.');
  const org = {
    name, type, contactEmail, contactPhone, city,
    ownerId: uid, status: 'active', createdAt: nowTs(), updatedAt: nowTs(),
  };
  const ref = await fb.db.collection('organizations').add(org);
  const member = {
    orgId: ref.id, uid, role: 'owner', status: 'active',
    perJobLimitKobo: null, monthlyLimitKobo: null,
    invitedBy: null, joinedAt: nowTs(), createdAt: nowTs(), updatedAt: nowTs(),
  };
  await fb.db.collection('orgMembers').doc(memberIdFor(ref.id, uid)).set(member);
  await audit(ref.id, uid, 'org_created', { details: { name, type } });
  Logger.info(`Organisation created: ${ref.id} (${type}) by ${uid}`);
  return orgView(ref.id, org, member);
}

async function listMyOrgs(uid: string) {
  const snap = await fb.db.collection('orgMembers').where('uid', '==', uid).get();
  const rows: DocData[] = [];
  for (const doc of snap.docs) {
    const m = doc.data();
    if (m.status !== 'active') continue;
    const orgSnap = await fb.db.collection('organizations').doc(m.orgId).get();
    if (orgSnap.exists) rows.push(orgView(m.orgId, orgSnap.data(), m));
  }
  rows.sort((a: any, b: any) => String(a.name).localeCompare(String(b.name)));
  return rows;
}

async function getOrg(orgId: string, uid: string) {
  const { org, member } = await requireMember(orgId, uid);
  const members = await listMembers(orgId);
  return { ...orgView(orgId, org, member), member_count: members.length };
}

async function updateOrg(orgId: string, uid: string, body: DocData = {}) {
  const { ref, org, member } = await requireMember(orgId, uid);
  requirePermission(member, 'manage_team');
  const update: DocData = { updatedAt: nowTs() };
  if (body.name !== undefined) {
    update.name = clean(body.name, 120);
    if (!update.name) throw new ApiError(400, 'name cannot be empty.');
  }
  if (body.type !== undefined) {
    const type = clean(body.type, 20).toLowerCase();
    if (!ORG_TYPES.includes(type)) throw new ApiError(400, `type must be one of: ${ORG_TYPES.join(', ')}.`);
    update.type = type;
  }
  if (body.contact_email !== undefined || body.contactEmail !== undefined) {
    update.contactEmail = normalizeEmail(body.contact_email ?? body.contactEmail);
  }
  if (body.contact_phone !== undefined || body.contactPhone !== undefined) {
    update.contactPhone = normalizePhone(body.contact_phone ?? body.contactPhone);
  }
  if (body.city !== undefined) {
    update.city = clean(body.city, 80);
    if (!update.city) throw new ApiError(400, 'city cannot be empty.');
  }
  const merged = { ...org, ...update };
  if (!merged.contactEmail && !merged.contactPhone) {
    throw new ApiError(400, 'A contact email or phone is required.', 'CONTACT_REQUIRED');
  }
  await ref.update(update);
  await audit(orgId, uid, 'org_updated', { details: { fields: Object.keys(update) } });
  return orgView(orgId, merged, member);
}

/* ---------------- Team: invites, roles, limits, transfer ---------------- */

async function teamList(orgId: string, uid: string) {
  const { member } = await requireMember(orgId, uid);
  const members = await listMembers(orgId);
  const rows = await Promise.all(members.map(async (m: DocData) => {
    const snap = await fb.db.collection('users').doc(m.uid).get();
    return memberView(m, snap.exists ? snap.data() : {});
  }));
  const order: Record<string, number> = { owner: 0, admin: 1, member: 2, viewer: 3 };
  rows.sort((a: any, b: any) => (order[a.role] - order[b.role]) || String(a.name || a.uid).localeCompare(String(b.name || b.uid)));
  let invites: DocData[] = [];
  if (permissionsFor(member.role).manage_team) {
    const snap = await fb.db.collection('orgInvites').where('orgId', '==', orgId).get();
    invites = snap.docs
      .map((d: any) => inviteView(d.id, d.data()))
      .filter((i: any) => i.status === 'pending')
      .sort((a: any, b: any) => String(b.created_at).localeCompare(String(a.created_at)));
  }
  return { members: rows, invites, my_role: member.role, permissions: permissionsFor(member.role) };
}

async function createInvite(orgId: string, uid: string, body: DocData = {}) {
  const { org, member } = await requireMember(orgId, uid);
  requirePermission(member, 'manage_team');
  const role = clean(body.role || 'member', 20).toLowerCase();
  if (!INVITABLE_ROLES.includes(role)) {
    throw new ApiError(400, `role must be one of: ${INVITABLE_ROLES.join(', ')} (ownership is transferred, never invited).`, 'INVALID_ROLE');
  }
  if (role === 'admin' && member.role !== 'owner') {
    throw new ApiError(403, 'Only the owner can invite an admin.', 'ORG_PERMISSION_DENIED');
  }
  const email = normalizeEmail(body.email);
  const phone = normalizePhone(body.phone);
  if (!email && !phone) throw new ApiError(400, 'Invite by email or phone.', 'CONTACT_REQUIRED');

  // Already a member? Say so honestly instead of minting a dead invite.
  const members = await listMembers(orgId);
  for (const m of members) {
    const snap = await fb.db.collection('users').doc(m.uid).get();
    const u = snap.exists ? snap.data() : {};
    if ((email && normalizeEmail(u.email) === email)
      || (phone && u.phone && normalizePhone(u.phone) === phone)) {
      throw new ApiError(409, 'That person is already a member of this organisation.', 'ALREADY_MEMBER');
    }
  }
  const token = crypto.randomBytes(32).toString('hex');
  const invite = {
    orgId, email, phone, role,
    tokenHash: crypto.createHash('sha256').update(token).digest('hex'),
    status: 'pending', invitedBy: uid,
    expiresAt: new Date(Date.now() + inviteExpiryDays() * DAY_MS),
    acceptedBy: null, createdAt: nowTs(), updatedAt: nowTs(),
  };
  const ref = await fb.db.collection('orgInvites').add(invite);
  await audit(orgId, uid, 'invite_created', { details: { inviteId: ref.id, role, email, phone } });
  const frontend = (process.env.FRONTEND_URL || '').replace(/\/$/, '');
  // No mailer/SMS sender is configured for invites: the link is returned to
  // the inviter to share. We never claim it was emailed or texted.
  return {
    invite: inviteView(ref.id, invite),
    invite_token: token,
    invite_link: frontend ? `${frontend}/org-invite/${token}` : `/org-invite/${token}`,
    delivery: 'share_link_manually',
    organisation_name: org.name,
  };
}

async function revokeInvite(orgId: string, uid: string, inviteId: string) {
  const { member } = await requireMember(orgId, uid);
  requirePermission(member, 'manage_team');
  const ref = fb.db.collection('orgInvites').doc(inviteId);
  const snap = await ref.get();
  if (!snap.exists || snap.data().orgId !== orgId) {
    throw new ApiError(404, 'Invite not found.', 'INVITE_NOT_FOUND');
  }
  if (snap.data().status !== 'pending') {
    throw new ApiError(409, `Invite is ${snap.data().status}; it cannot be revoked.`, 'INVITE_NOT_PENDING');
  }
  await ref.update({ status: 'revoked', updatedAt: nowTs() });
  await audit(orgId, uid, 'invite_revoked', { details: { inviteId } });
  return inviteView(inviteId, { ...snap.data(), status: 'revoked' });
}

async function findInviteByToken(token: string) {
  const text = clean(token, 200);
  if (!/^[a-f0-9]{64}$/.test(text)) throw new ApiError(404, 'Invite not found.', 'INVITE_NOT_FOUND');
  const tokenHash = crypto.createHash('sha256').update(text).digest('hex');
  const snap = await fb.db.collection('orgInvites').where('tokenHash', '==', tokenHash).limit(1).get();
  if (snap.empty) throw new ApiError(404, 'Invite not found.', 'INVITE_NOT_FOUND');
  const doc = snap.docs[0];
  return { ref: doc.ref, id: doc.id, invite: doc.data() };
}

/** Public preview for the accept page (no contact details echoed back). */
async function invitePreview(token: string) {
  const { invite } = await findInviteByToken(token);
  const orgSnap = await fb.db.collection('organizations').doc(invite.orgId).get();
  const expiresAt = invite.expiresAt instanceof Date ? invite.expiresAt : new Date(invite.expiresAt);
  return {
    organisation_name: orgSnap.exists ? orgSnap.data().name : null,
    role: invite.role,
    status: invite.status,
    expired: invite.status === 'pending' && expiresAt.getTime() < Date.now(),
    expires_at: toIso(invite.expiresAt),
    invited_via: invite.email ? 'email' : 'phone',
  };
}

/**
 * Accept an invite as the signed-in user (existing or newly signed up).
 * The account's email/phone must match the invited contact — a forwarded
 * link alone does not grant membership to a different account.
 */
async function acceptInvite(token: string, user: DocData) {
  const { ref, id, invite } = await findInviteByToken(token);
  if (invite.status !== 'pending') {
    throw new ApiError(409, `This invite is ${invite.status} and cannot be accepted.`, 'INVITE_NOT_PENDING');
  }
  const expiresAt = invite.expiresAt instanceof Date ? invite.expiresAt : new Date(invite.expiresAt);
  if (expiresAt.getTime() < Date.now()) {
    await ref.update({ status: 'expired', updatedAt: nowTs() });
    throw new ApiError(410, 'This invite has expired. Ask the organisation to send a new one.', 'INVITE_EXPIRED');
  }
  const userSnap = await fb.db.collection('users').doc(user.uid).get();
  const record = userSnap.exists ? userSnap.data() : {};
  const myEmail = normalizeEmail(record.email || user.email);
  const myPhoneRaw = record.phone || user.phone_number || user.phone;
  const myPhone = myPhoneRaw ? normalizePhone(myPhoneRaw) : null;
  const matches = (invite.email && myEmail === invite.email)
    || (invite.phone && myPhone === invite.phone);
  if (!matches) {
    throw new ApiError(
      403,
      'This invite was sent to a different email/phone. Sign in (or sign up) with the invited contact to accept it.',
      'INVITE_CONTACT_MISMATCH',
    );
  }
  const existing = await getMembership(invite.orgId, user.uid);
  if (existing) {
    await ref.update({ status: 'accepted', acceptedBy: user.uid, updatedAt: nowTs() });
    const { org } = await loadOrg(invite.orgId);
    return { organisation: orgView(invite.orgId, org, existing), already_member: true };
  }
  const member = {
    orgId: invite.orgId, uid: user.uid, role: invite.role, status: 'active',
    perJobLimitKobo: null, monthlyLimitKobo: null,
    invitedBy: invite.invitedBy, joinedAt: nowTs(), createdAt: nowTs(), updatedAt: nowTs(),
  };
  await fb.db.collection('orgMembers').doc(memberIdFor(invite.orgId, user.uid)).set(member);
  await ref.update({ status: 'accepted', acceptedBy: user.uid, updatedAt: nowTs() });
  await audit(invite.orgId, user.uid, 'invite_accepted', { details: { inviteId: id, role: invite.role } });
  const { org } = await loadOrg(invite.orgId);
  await notifyMembers(invite.orgId, [invite.invitedBy, org.ownerId], {
    type: 'org_member_joined',
    message: `A new ${invite.role} joined ${org.name} on Artiva.`,
  });
  return { organisation: orgView(invite.orgId, org, member), already_member: false };
}

/** Admins manage member/viewer only; the owner manages everyone but self-role. */
function assertCanManageTarget(actor: DocData, target: DocData) {
  if (target.role === 'owner') {
    throw new ApiError(403, 'The owner cannot be removed or re-roled. Transfer ownership first.', 'ORG_PERMISSION_DENIED');
  }
  if (actor.role === 'admin' && target.role === 'admin') {
    throw new ApiError(403, 'Admins cannot manage other admins; only the owner can.', 'ORG_PERMISSION_DENIED');
  }
}

async function loadTargetMember(orgId: string, targetUid: string) {
  const ref = fb.db.collection('orgMembers').doc(memberIdFor(orgId, targetUid));
  const snap = await ref.get();
  if (!snap.exists || snap.data().status !== 'active') {
    throw new ApiError(404, 'Team member not found.', 'MEMBER_NOT_FOUND');
  }
  return { ref, target: snap.data() };
}

async function updateMember(orgId: string, uid: string, targetUid: string, body: DocData = {}) {
  const { member } = await requireMember(orgId, uid);
  requirePermission(member, 'manage_team');
  const { ref, target } = await loadTargetMember(orgId, targetUid);
  const update: DocData = { updatedAt: nowTs() };
  if (body.role !== undefined) {
    if (targetUid === uid) throw new ApiError(403, 'You cannot change your own role.', 'ORG_PERMISSION_DENIED');
    assertCanManageTarget(member, target);
    const role = clean(body.role, 20).toLowerCase();
    if (!INVITABLE_ROLES.includes(role)) {
      throw new ApiError(400, `role must be one of: ${INVITABLE_ROLES.join(', ')}.`, 'INVALID_ROLE');
    }
    if (role === 'admin' && member.role !== 'owner') {
      throw new ApiError(403, 'Only the owner can make someone an admin.', 'ORG_PERMISSION_DENIED');
    }
    update.role = role;
  }
  const perJob = parseLimitKobo(body.per_job_limit_kobo ?? body.perJobLimitKobo, 'per_job_limit_kobo');
  const monthly = parseLimitKobo(body.monthly_limit_kobo ?? body.monthlyLimitKobo, 'monthly_limit_kobo');
  if (perJob !== undefined || monthly !== undefined) {
    // Nobody raises their own limits; admins cannot set owner/admin limits.
    if (targetUid === uid && member.role !== 'owner') {
      throw new ApiError(403, 'You cannot change your own spend limits.', 'ORG_PERMISSION_DENIED');
    }
    if (target.role === 'owner' && member.role !== 'owner') {
      throw new ApiError(403, 'Only the owner can set the owner\u2019s limits.', 'ORG_PERMISSION_DENIED');
    }
    if (member.role === 'admin' && target.role === 'admin' && targetUid !== uid) {
      throw new ApiError(403, 'Admins cannot set other admins\u2019 limits; only the owner can.', 'ORG_PERMISSION_DENIED');
    }
    if (perJob !== undefined) update.perJobLimitKobo = perJob;
    if (monthly !== undefined) update.monthlyLimitKobo = monthly;
  }
  if (Object.keys(update).length === 1) throw new ApiError(400, 'Nothing to update.');
  await ref.update(update);
  await audit(orgId, uid, 'member_updated', {
    targetUid, details: { role: update.role || target.role, perJobLimitKobo: update.perJobLimitKobo, monthlyLimitKobo: update.monthlyLimitKobo },
  });
  const userSnap = await fb.db.collection('users').doc(targetUid).get();
  return memberView({ ...target, ...update }, userSnap.exists ? userSnap.data() : {});
}

async function removeMember(orgId: string, uid: string, targetUid: string) {
  const { member } = await requireMember(orgId, uid);
  if (targetUid === uid) {
    if (member.role === 'owner') {
      throw new ApiError(403, 'The owner cannot leave. Transfer ownership first.', 'ORG_PERMISSION_DENIED');
    }
    // Self-removal (leaving) is allowed for non-owners.
  } else {
    requirePermission(member, 'manage_team');
  }
  const { ref, target } = await loadTargetMember(orgId, targetUid);
  if (targetUid !== uid) assertCanManageTarget(member, target);
  await ref.update({ status: 'removed', removedBy: uid, updatedAt: nowTs() });
  await audit(orgId, uid, targetUid === uid ? 'member_left' : 'member_removed', { targetUid });
  if (targetUid !== uid) {
    await notifyMembers(orgId, [targetUid], {
      type: 'org_member_removed',
      message: 'You were removed from an organisation team on Artiva.',
    });
  }
  return { uid: targetUid, removed: true };
}

async function transferOwnership(orgId: string, uid: string, body: DocData = {}) {
  const { ref, org, member } = await requireMember(orgId, uid);
  if (member.role !== 'owner' || org.ownerId !== uid) {
    throw new ApiError(403, 'Only the owner can transfer ownership.', 'ORG_PERMISSION_DENIED');
  }
  const targetUid = clean(body.new_owner_uid ?? body.newOwnerUid ?? body.uid, 128);
  if (!targetUid || targetUid === uid) throw new ApiError(400, 'new_owner_uid must be another team member.');
  const { ref: targetRef, target } = await loadTargetMember(orgId, targetUid);
  const myRef = fb.db.collection('orgMembers').doc(memberIdFor(orgId, uid));
  await fb.db.runTransaction(async (tx: any) => {
    tx.update(ref, { ownerId: targetUid, updatedAt: nowTs() });
    tx.update(targetRef, { role: 'owner', updatedAt: nowTs() });
    tx.update(myRef, { role: 'admin', updatedAt: nowTs() });
  });
  await audit(orgId, uid, 'ownership_transferred', { targetUid, details: { previousRole: target.role } });
  await notifyMembers(orgId, [targetUid], {
    type: 'org_ownership_transferred',
    message: `You are now the owner of ${org.name} on Artiva.`,
  });
  return getOrg(orgId, uid);
}

async function auditLog(orgId: string, uid: string, { limit = 100 }: { limit?: any } = {}) {
  const { member } = await requireMember(orgId, uid);
  requirePermission(member, 'manage_team');
  const snap = await fb.db.collection('orgAuditLog').where('orgId', '==', orgId).get();
  const rows = snap.docs.map((d: any) => {
    const a = d.data();
    return {
      id: d.id, action: a.action, actor_uid: a.actorUid,
      target_uid: a.targetUid || null, details: a.details || {},
      created_at: toIso(a.createdAt),
    };
  }).sort((a: any, b: any) => String(b.created_at).localeCompare(String(a.created_at)));
  return rows.slice(0, Math.min(Math.max(Number(limit) || 100, 1), 500));
}

/* ---------------- Properties ---------------- */

function parsePropertyFields(body: DocData = {}, existing: DocData | null = null): DocData {
  const out: DocData = {};
  const pick = (snake: string, camel: string): any => (body[snake] !== undefined ? body[snake] : body[camel]);
  const name = pick('name', 'name');
  if (name !== undefined || !existing) {
    out.name = clean(name, 120);
    if (!out.name) throw new ApiError(400, 'Property name is required.');
  }
  const address = pick('address', 'address');
  if (address !== undefined || !existing) {
    out.address = clean(address, 300);
    if (!out.address) throw new ApiError(400, 'Property address is required (private to your organisation).');
  }
  const city = pick('city', 'city');
  if (city !== undefined || !existing) {
    out.city = clean(city, 80);
    if (!out.city) throw new ApiError(400, 'Property city is required.');
  }
  const area = pick('area', 'area');
  if (area !== undefined) out.area = clean(area, 80);
  const units = pick('units_count', 'unitsCount');
  if (units !== undefined) {
    if (units === null || units === '') out.unitsCount = null;
    else {
      const n = Number(units);
      if (!Number.isInteger(n) || n < 0 || n > 100000) {
        throw new ApiError(400, 'units_count must be a whole number.', 'INVALID_UNITS');
      }
      out.unitsCount = n;
    }
  }
  const notes = pick('notes', 'notes');
  if (notes !== undefined) out.notes = clean(notes, 2000);
  const access = pick('access_instructions', 'accessInstructions');
  if (access !== undefined) out.accessInstructions = clean(access, 2000);
  return out;
}

async function createProperty(orgId: string, uid: string, body: DocData = {}) {
  const { member } = await requireMember(orgId, uid);
  requirePermission(member, 'manage_properties');
  const fields = parsePropertyFields(body);
  const property: DocData = {
    orgId, ...fields,
    area: fields.area || '', unitsCount: fields.unitsCount ?? null,
    notes: fields.notes || '', accessInstructions: fields.accessInstructions || '',
    status: 'active', createdBy: uid, createdAt: nowTs(), updatedAt: nowTs(),
  };
  const ref = await fb.db.collection('orgProperties').add(property);
  await audit(orgId, uid, 'property_created', { details: { propertyId: ref.id, name: property.name } });
  return propertyView(ref.id, property);
}

async function listProperties(orgId: string, uid: string, { includeArchived = false }: { includeArchived?: boolean } = {}) {
  await requireMember(orgId, uid);
  const snap = await fb.db.collection('orgProperties').where('orgId', '==', orgId).get();
  return snap.docs
    .map((d: any) => propertyView(d.id, d.data()))
    .filter((p: any) => includeArchived || p.status === 'active')
    .sort((a: any, b: any) => String(a.name).localeCompare(String(b.name)));
}

async function loadProperty(orgId: string, propertyId: string) {
  const ref = fb.db.collection('orgProperties').doc(propertyId);
  const snap = await ref.get();
  // Cross-org property ids are indistinguishable from missing ones.
  if (!snap.exists || snap.data().orgId !== orgId) {
    throw new ApiError(404, 'Property not found.', 'PROPERTY_NOT_FOUND');
  }
  return { ref, property: snap.data() };
}

async function getProperty(orgId: string, uid: string, propertyId: string) {
  await requireMember(orgId, uid);
  const { property } = await loadProperty(orgId, propertyId);
  return propertyView(propertyId, property);
}

async function updateProperty(orgId: string, uid: string, propertyId: string, body: DocData = {}) {
  const { member } = await requireMember(orgId, uid);
  requirePermission(member, 'manage_properties');
  const { ref, property } = await loadProperty(orgId, propertyId);
  const fields = parsePropertyFields(body, property);
  const update: DocData = { ...fields, updatedAt: nowTs() };
  if (body.status !== undefined) {
    const status = clean(body.status, 20).toLowerCase();
    if (!['active', 'archived'].includes(status)) throw new ApiError(400, 'status must be active or archived.');
    update.status = status;
  }
  await ref.update(update);
  await audit(orgId, uid, 'property_updated', { details: { propertyId, fields: Object.keys(update) } });
  return propertyView(propertyId, { ...property, ...update });
}

async function archiveProperty(orgId: string, uid: string, propertyId: string) {
  return updateProperty(orgId, uid, propertyId, { status: 'archived' });
}

/* ---------------- Preferred artisan pool ---------------- */

async function preferredArtisanIds(orgId: string) {
  if (!orgId) return new Set();
  const snap = await fb.db.collection('orgPreferredArtisans').where('orgId', '==', orgId).get()
    .catch(() => ({ docs: [] as any[] }));
  return new Set(snap.docs.map((d: any) => d.data().artisanId).filter(Boolean));
}

async function listPool(orgId: string, uid: string) {
  await requireMember(orgId, uid);
  const snap = await fb.db.collection('orgPreferredArtisans').where('orgId', '==', orgId).get();
  const rows = await Promise.all(snap.docs.map(async (d: any) => {
    const entry = d.data();
    const profileSnap = await fb.db.collection('artisanProfiles').doc(entry.artisanId).get();
    if (!profileSnap.exists) return null;
    return {
      ...publicArtisan(entry.artisanId, profileSnap.data()),
      preferred: true,
      added_by: entry.addedBy || null,
      added_at: toIso(entry.createdAt),
    };
  }));
  return rows.filter(Boolean).sort((a: any, b: any) => String(a.name).localeCompare(String(b.name)));
}

async function addToPool(orgId: string, uid: string, artisanId: string) {
  const { member } = await requireMember(orgId, uid);
  requirePermission(member, 'manage_pool');
  if (!artisanId) throw new ApiError(400, 'artisan_id is required.');
  const profileSnap = await fb.db.collection('artisanProfiles').doc(artisanId).get();
  if (!profileSnap.exists) throw new ApiError(404, 'Artisan not found.', 'ARTISAN_NOT_FOUND');
  if (!isVerified(profileSnap.data())) {
    throw new ApiError(409, 'Only verified artisans can join the preferred pool.', 'ARTISAN_NOT_VERIFIED');
  }
  const ref = fb.db.collection('orgPreferredArtisans').doc(poolIdFor(orgId, artisanId));
  const existing = await ref.get();
  if (!existing.exists) {
    await ref.set({ orgId, artisanId, addedBy: uid, createdAt: nowTs(), updatedAt: nowTs() });
    await audit(orgId, uid, 'pool_artisan_added', { details: { artisanId } });
  }
  return { artisan_id: artisanId, preferred: true, created: !existing.exists };
}

async function removeFromPool(orgId: string, uid: string, artisanId: string) {
  const { member } = await requireMember(orgId, uid);
  requirePermission(member, 'manage_pool');
  const ref = fb.db.collection('orgPreferredArtisans').doc(poolIdFor(orgId, artisanId));
  const existing = await ref.get();
  if (existing.exists) {
    await ref.delete();
    await audit(orgId, uid, 'pool_artisan_removed', { details: { artisanId } });
  }
  return { artisan_id: artisanId, preferred: false, removed: existing.exists };
}

/* ---------------- Booking context + approval limits ---------------- */

function lagosMonthKey(date: Date): string {
  const shifted = new Date(date.getTime() + 60 * 60 * 1000); // Africa/Lagos = UTC+1
  return `${shifted.getUTCFullYear()}-${String(shifted.getUTCMonth() + 1).padStart(2, '0')}`;
}

function jobAmountKobo(job: DocData): number {
  if (Number.isInteger(job.budgetKobo)) return job.budgetKobo;
  const naira = Number(job.locked_job_value ?? job.budget ?? job.job_value ?? 0);
  return Number.isFinite(naira) ? Math.round(naira * 100) : 0;
}

function toDate(value: any): Date | null {
  if (!value) return null;
  if (value instanceof Date) return value;
  if (typeof value.toDate === 'function') return value.toDate();
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * Committed spend by one member this Lagos month: org jobs they booked
 * (excluding cancelled/refunded) at job value, plus their still-pending
 * approval requests. Approved-but-not-yet-booked requests are not double
 * counted — they become jobs when completed.
 */
async function monthlyCommittedKobo(orgId: string, uid: string, nowDate: Date = new Date()) {
  const month = lagosMonthKey(nowDate);
  const [jobsSnap, approvalsSnap] = await Promise.all([
    fb.db.collection('jobs').where('orgId', '==', orgId).get(),
    fb.db.collection('orgApprovalRequests').where('orgId', '==', orgId).get(),
  ]);
  let total = 0;
  for (const doc of jobsSnap.docs) {
    const job = doc.data();
    if (job.bookedBy !== uid) continue;
    if (['cancelled', 'refunded'].includes(job.status)) continue;
    const created = toDate(job.createdAt || job.created_at);
    if (!created || lagosMonthKey(created) !== month) continue;
    total += jobAmountKobo(job);
  }
  for (const doc of approvalsSnap.docs) {
    const r = doc.data();
    if (r.requestedBy !== uid || r.status !== 'pending') continue;
    const created = toDate(r.createdAt);
    if (!created || lagosMonthKey(created) !== month) continue;
    total += Number(r.amountKobo) || 0;
  }
  return total;
}

function orgIdsFromBody(body: DocData = {}) {
  const orgId = clean(body.org_id ?? body.orgId, 128) || null;
  const propertyId = clean(body.property_id ?? body.propertyId, 128) || null;
  return { orgId, propertyId };
}

/**
 * Resolve an optional org booking context from a booking body.
 * Returns null for personal bookings (unchanged flow). For org bookings
 * returns { org, member, property, location, approvalId } or
 * { approvalRequired: true, approval } when limits require approval and no
 * valid approved request covers this booking. Callers must not create a
 * job in the approvalRequired case.
 */
async function resolveBookingContext(uid: string, body: DocData = {}, { mode, amountKobo, nowDate = new Date(), committedAdjustmentKobo = 0 }: { mode: string; amountKobo: number; nowDate?: Date; committedAdjustmentKobo?: number } = {} as any) {
  const { orgId, propertyId } = orgIdsFromBody(body);
  if (!orgId && !propertyId) return null;
  if (!orgId || !propertyId) {
    throw new ApiError(400, 'org_id and property_id are both required to book for a property.', 'ORG_CONTEXT_INCOMPLETE');
  }
  if (!Number.isInteger(amountKobo) || amountKobo <= 0) {
    throw new ApiError(400, 'A valid booking amount is required.', 'INVALID_AMOUNT');
  }
  const { org, member } = await requireMember(orgId, uid);
  requirePermission(member, 'book'); // viewer cannot book
  const { property } = await loadProperty(orgId, propertyId);
  if ((property.status || 'active') !== 'active') {
    throw new ApiError(409, 'This property is archived; bookings are closed for it.', 'PROPERTY_ARCHIVED');
  }
  const location = {
    address: property.address,
    area: property.area || '',
    city: property.city || '',
    property_name: property.name,
  };
  const base: DocData = {
    orgId, org, member, propertyId, property, location,
    bookedBy: uid, approvalId: null,
  };

  const approvalId = clean(body.approval_request_id ?? body.approvalRequestId, 128) || null;
  if (approvalId) {
    const ref = fb.db.collection('orgApprovalRequests').doc(approvalId);
    const snap = await ref.get();
    const r = snap.exists ? snap.data() : null;
    const expiresAt = r ? toDate(r.expiresAt) : null;
    const valid = r && r.orgId === orgId && r.propertyId === propertyId
      && r.requestedBy === uid && r.mode === mode
      && r.status === 'approved'
      && amountKobo <= Number(r.amountKobo)
      && expiresAt && expiresAt.getTime() >= nowDate.getTime();
    if (!valid) {
      throw new ApiError(
        409,
        'That approval does not cover this booking (it may be expired, already used, or for a different amount/property). Request approval again.',
        'APPROVAL_INVALID',
      );
    }
    return { ...base, approvalId };
  }

  const reasons = [];
  if (member.perJobLimitKobo !== null && member.perJobLimitKobo !== undefined
    && amountKobo > member.perJobLimitKobo) {
    reasons.push({
      type: 'per_job_limit',
      limit_kobo: member.perJobLimitKobo,
      amount_kobo: amountKobo,
    });
  }
  if (member.monthlyLimitKobo !== null && member.monthlyLimitKobo !== undefined) {
    const committed = Math.max(await monthlyCommittedKobo(orgId, uid, nowDate) - committedAdjustmentKobo, 0);
    if (committed + amountKobo > member.monthlyLimitKobo) {
      reasons.push({
        type: 'monthly_limit',
        limit_kobo: member.monthlyLimitKobo,
        committed_kobo: committed,
        amount_kobo: amountKobo,
      });
    }
  }
  if (reasons.length === 0) return base;

  // Strip approval linkage from the stored payload so completing the
  // booking always supplies the (then approved) request id explicitly.
  const payload = { ...body };
  delete payload.approval_request_id;
  delete payload.approvalRequestId;
  const request = {
    orgId, propertyId, requestedBy: uid, mode, amountKobo, reasons, payload,
    status: 'pending', decidedBy: null, decisionReason: null, jobId: null,
    expiresAt: new Date(nowDate.getTime() + approvalExpiryDays() * DAY_MS),
    createdAt: nowTs(), updatedAt: nowTs(),
  };
  const ref = await fb.db.collection('orgApprovalRequests').add(request);
  await audit(orgId, uid, 'approval_requested', {
    details: { approvalId: ref.id, mode, amountKobo, propertyId, reasons: reasons.map((r) => r.type) },
  });
  const members = await listMembers(orgId);
  const approvers = members
    .filter((m: any) => ['owner', 'admin'].includes(m.role) && m.uid !== uid)
    .map((m: any) => m.uid);
  await notifyMembers(orgId, approvers, {
    type: 'org_approval_requested',
    message: `Approval needed in ${org.name}: a ${mode} booking of ₦${(amountKobo / 100).toLocaleString('en-NG')} for ${property.name} is over the booker's limit. No job has been created yet.`,
    amount: amountKobo / 100,
    extra: { approvalId: ref.id },
  });
  return { ...base, approvalRequired: true, approval: approvalView(ref.id, request, { includePayload: true }) };
}

/** Job fields stamping an org booking (empty object for personal jobs). */
function jobStamp(context: DocData | null, amountKobo: number) {
  if (!context) return {};
  return {
    orgId: context.orgId,
    propertyId: context.propertyId,
    propertyName: context.property.name,
    bookedBy: context.bookedBy,
    budgetKobo: amountKobo,
    orgApprovalRequestId: context.approvalId || null,
  };
}

async function markApprovalConsumed(context: DocData | null, jobId: string) {
  if (!context?.approvalId) return;
  const ref = fb.db.collection('orgApprovalRequests').doc(context.approvalId);
  await ref.update({ status: 'consumed', jobId: jobId || null, updatedAt: nowTs() }).catch(() => {});
  await audit(context.orgId, context.bookedBy, 'approval_consumed', {
    details: { approvalId: context.approvalId, jobId },
  });
}

/* ---------------- Approvals queue ---------------- */

async function listApprovals(orgId: string, uid: string, { status = null }: { status?: string | null } = {}) {
  const { member } = await requireMember(orgId, uid);
  const snap = await fb.db.collection('orgApprovalRequests').where('orgId', '==', orgId).get();
  const canDecide = permissionsFor(member.role).decide_approvals;
  return snap.docs
    .map((d: any) => ({ id: d.id, r: d.data() }))
    .filter(({ r }: any) => canDecide || r.requestedBy === uid)
    .filter(({ r }: any) => !status || r.status === status)
    .sort((a: any, b: any) => String(toIso(b.r.createdAt)).localeCompare(String(toIso(a.r.createdAt))))
    .map(({ id, r }: any) => approvalView(id, r, { includePayload: r.requestedBy === uid || canDecide }));
}

async function decideApproval(orgId: string, uid: string, approvalId: string, { approve, reason = '' }: { approve: boolean; reason?: string } = {} as any) {
  const { org, member } = await requireMember(orgId, uid);
  requirePermission(member, 'decide_approvals');
  const ref = fb.db.collection('orgApprovalRequests').doc(approvalId);
  const snap = await ref.get();
  if (!snap.exists || snap.data().orgId !== orgId) {
    throw new ApiError(404, 'Approval request not found.', 'APPROVAL_NOT_FOUND');
  }
  const request = snap.data();
  if (request.requestedBy === uid) {
    throw new ApiError(403, 'You cannot approve your own booking. Another owner/admin must decide.', 'SELF_APPROVAL');
  }
  if (request.status !== 'pending') {
    throw new ApiError(409, `This request is ${request.status}; it cannot be decided again.`, 'APPROVAL_NOT_PENDING');
  }
  const expiresAt = toDate(request.expiresAt);
  if (expiresAt && expiresAt.getTime() < Date.now()) {
    await ref.update({ status: 'expired', updatedAt: nowTs() });
    throw new ApiError(410, 'This approval request has expired.', 'APPROVAL_EXPIRED');
  }
  const status = approve ? 'approved' : 'rejected';
  const update = {
    status, decidedBy: uid,
    decisionReason: clean(reason, 500) || null,
    decidedAt: nowTs(), updatedAt: nowTs(),
    ...(approve ? { expiresAt: new Date(Date.now() + approvalExpiryDays() * DAY_MS) } : {}),
  };
  await ref.update(update);
  await audit(orgId, uid, approve ? 'approval_approved' : 'approval_rejected', {
    targetUid: request.requestedBy,
    details: { approvalId, amountKobo: request.amountKobo, mode: request.mode },
  });
  await notifyMembers(orgId, [request.requestedBy], {
    type: approve ? 'org_approval_approved' : 'org_approval_rejected',
    message: approve
      ? `Your ${request.mode} booking of ₦${(request.amountKobo / 100).toLocaleString('en-NG')} in ${org.name} was approved. Open the organisation dashboard to complete the booking — no job exists until you do.`
      : `Your ${request.mode} booking of ₦${(request.amountKobo / 100).toLocaleString('en-NG')} in ${org.name} was rejected${update.decisionReason ? `: ${update.decisionReason}` : ''}. No job was created.`,
    amount: request.amountKobo / 100,
    extra: { approvalId },
  });
  return approvalView(approvalId, { ...request, ...update }, { includePayload: true });
}

/* ---------------- Org jobs, statement, analytics ---------------- */

async function orgJobs(orgId: string) {
  const snap = await fb.db.collection('jobs').where('orgId', '==', orgId).get();
  return snap.docs.map((d: any) => ({ id: d.id, job: d.data() }));
}

async function listOrgJobs(orgId: string, uid: string, { propertyId = null, status = null }: { propertyId?: string | null; status?: string | null } = {}) {
  await requireMember(orgId, uid);
  const rows = await orgJobs(orgId);
  return rows
    .filter(({ job }: any) => !propertyId || job.propertyId === propertyId)
    .filter(({ job }: any) => !status || job.status === status)
    .sort((a: any, b: any) => String(toIso(b.job.createdAt)).localeCompare(String(toIso(a.job.createdAt))))
    .map(({ id, job }: any) => jobView(id, job));
}

/** True when uid is an active member of the job's org (read access). */
async function isOrgMemberOfJob(job: DocData, uid: string) {
  if (!job?.orgId || !uid) return false;
  return Boolean(await getMembership(job.orgId, uid).catch(() => null));
}

function parseMonth(raw: any): string {
  const text = clean(raw, 7) || lagosMonthKey(new Date());
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(text)) {
    throw new ApiError(400, 'month must be YYYY-MM.', 'INVALID_MONTH');
  }
  return text;
}

/**
 * Money view of one org job from its payment record (integer kobo).
 * paid = gross escrow obligation actually funded (job value + ₦500 fee,
 * before promo/wallet split); held/released/refunded follow escrow state.
 * Fees = platform fee + commission actually snapshotted on a paid payment;
 * unpaid jobs contribute no fees (nothing was charged).
 */
function jobMoney(job: DocData, paymentIn: DocData | null | undefined): DocData {
  const payment: DocData = paymentIn || {};
  const jobValueKobo = jobAmountKobo(job);
  const escrow = job.escrowStatus || job.escrow_status || 'unfunded';
  const paid = Boolean(paymentIn && (payment.status === 'paid' || payment.status === 'refunded'
    || ['HELD', 'RELEASING', 'RELEASED', 'REFUNDING', 'REFUNDED', 'SPLIT_SETTLED'].includes(payment.escrowStatus)));
  const grossKobo = paid
    ? (Number(payment.grossTotalKobo) || Math.round(Number(payment.amount || 0) * 100) || (jobValueKobo + PLATFORM_FEE_KOBO))
    : 0;
  const platformFeeKobo = paid ? (Math.round(Number(payment.platformFee ?? 500) * 100) || PLATFORM_FEE_KOBO) : 0;
  const commissionKobo = paid
    ? (Number.isInteger(payment.commissionKobo) ? payment.commissionKobo : Math.round(Number(payment.commission || 0) * 100))
    : 0;
  let heldKobo = 0; let releasedKobo = 0; let refundedKobo = 0;
  if (paid && ['HELD', 'RELEASING', 'REFUNDING'].includes(escrow)) heldKobo = grossKobo;
  if (paid && escrow === 'RELEASED') {
    releasedKobo = Number.isFinite(Number(payment.artisanNetLabor))
      ? Math.round(Number(payment.artisanNetLabor) * 100)
      : Math.max(jobValueKobo - commissionKobo, 0);
  }
  if (paid && escrow === 'REFUNDED') {
    refundedKobo = (Number(payment.refundCashKobo) || 0) + (Number(payment.refundWalletKobo) || 0)
      || Math.max(grossKobo - (Number(payment.promoExtinguishedKobo) || 0), 0);
  }
  if (paid && escrow === 'SPLIT_SETTLED') {
    releasedKobo = Number(payment.splitArtisanKobo) || 0;
    refundedKobo = Number(payment.splitClientKobo) || 0;
  }
  return {
    job_value_kobo: jobValueKobo,
    paid_kobo: grossKobo,
    held_kobo: heldKobo,
    released_kobo: releasedKobo,
    refunded_kobo: refundedKobo,
    platform_fee_kobo: platformFeeKobo,
    commission_kobo: commissionKobo,
    fees_kobo: platformFeeKobo + commissionKobo,
  };
}

async function paymentsByJob(jobIds: any) {
  const map = new Map<string, DocData | null>();
  await Promise.all(jobIds.map(async (jobId: string) => {
    const snap = await fb.db.collection('payments').where('jobId', '==', jobId).get().catch(() => ({ docs: [] as any[] }));
    const payments = snap.docs.map((d: any) => d.data());
    // The funded payment wins; otherwise the latest record.
    const funded = payments.find((p: any) => p.status === 'paid' || p.status === 'refunded'
      || ['HELD', 'RELEASED', 'REFUNDED', 'SPLIT_SETTLED'].includes(p.escrowStatus));
    map.set(jobId, funded || payments[payments.length - 1] || null);
  }));
  return map;
}

const emptyTotals = (): DocData => ({
  jobs: 0, job_value_kobo: 0, paid_kobo: 0, held_kobo: 0,
  released_kobo: 0, refunded_kobo: 0, platform_fee_kobo: 0,
  commission_kobo: 0, fees_kobo: 0,
});

function addMoney(totals: DocData, money: DocData) {
  totals.jobs += 1;
  for (const key of Object.keys(money)) {
    totals[key] = (totals[key] || 0) + (money[key] || 0);
  }
  return totals;
}

/**
 * Monthly statement for jobs booked in the month (Africa/Lagos), with
 * amounts from their real payment records. This is a statement summary,
 * not a tax invoice: no VAT/tax figures are shown because none are
 * recorded on Artiva payments.
 */
async function statement(orgId: string, uid: string, { month: rawMonth }: { month?: any } = {}) {
  const { org, member } = await requireMember(orgId, uid);
  const month = parseMonth(rawMonth);
  const rows = (await orgJobs(orgId)).filter(({ job }: any) => {
    const created = toDate(job.createdAt || job.created_at);
    return created && lagosMonthKey(created) === month;
  });
  const payments = await paymentsByJob(rows.map((r: any) => r.id));
  const propertiesSnap = await fb.db.collection('orgProperties').where('orgId', '==', orgId).get();
  const propertyNames = new Map(propertiesSnap.docs.map((d: any) => [d.id, d.data().name]));

  const totals = emptyTotals();
  const byProperty = new Map<string, DocData>();
  const lines = rows
    .sort((a: any, b: any) => String(toIso(a.job.createdAt)).localeCompare(String(toIso(b.job.createdAt))))
    .map(({ id, job }: any) => {
      const money = jobMoney(job, payments.get(id));
      addMoney(totals, money);
      const key = job.propertyId || 'unknown';
      if (!byProperty.has(key)) {
        byProperty.set(key, {
          property_id: job.propertyId || null,
          property_name: propertyNames.get(job.propertyId) || job.propertyName || 'Unknown property',
          ...emptyTotals(),
        });
      }
      addMoney(byProperty.get(key) as DocData, money);
      return {
        job_id: id,
        date: toIso(job.createdAt),
        property_id: job.propertyId || null,
        property_name: propertyNames.get(job.propertyId) || job.propertyName || null,
        trade: job.trade || job.trade_needed || '',
        title: job.title || '',
        mode: job.mode || 'match',
        status: job.status || 'open',
        escrow_status: job.escrowStatus || job.escrow_status || 'unfunded',
        booked_by: job.bookedBy || job.clientId || null,
        artisan_id: job.artisanId || null,
        ...money,
      };
    });
  return {
    organisation: { id: orgId, name: org.name, type: org.type, city: org.city },
    month,
    currency: 'NGN',
    document_type: 'statement_summary',
    note: 'Statement summary of Artiva jobs and escrow payments booked in this month. '
      + 'This is not a tax invoice; Artiva does not record VAT/tax amounts on these payments, so none are shown.',
    totals,
    by_property: [...byProperty.values()].sort((a: any, b: any) => b.paid_kobo - a.paid_kobo),
    lines,
    can_export_csv: permissionsFor(member.role).export_statement,
  };
}

function csvCell(value: any): string {
  const text = String(value ?? '');
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

async function statementCsv(orgId: string, uid: string, { month }: { month?: any } = {}) {
  const { member } = await requireMember(orgId, uid);
  requirePermission(member, 'export_statement');
  const data = await statement(orgId, uid, { month });
  const header = [
    'job_id', 'date', 'property_name', 'trade', 'mode', 'status', 'escrow_status',
    'booked_by', 'job_value_kobo', 'paid_kobo', 'held_kobo', 'released_kobo',
    'refunded_kobo', 'platform_fee_kobo', 'commission_kobo', 'fees_kobo',
  ];
  const rows = data.lines.map((line: any) => header.map((key: string) => csvCell(line[key])).join(','));
  const totalRow = ['TOTAL', data.month, '', '', '', '', '', '',
    data.totals.job_value_kobo, data.totals.paid_kobo, data.totals.held_kobo,
    data.totals.released_kobo, data.totals.refunded_kobo,
    data.totals.platform_fee_kobo, data.totals.commission_kobo, data.totals.fees_kobo,
  ].map(csvCell).join(',');
  return {
    filename: `artiva-statement-${data.month}.csv`,
    csv: [header.join(','), ...rows, totalRow].join('\n') + '\n',
    statement: data,
  };
}

/** Spend analytics: KPIs + by property/trade/month/status (all-time org jobs). */
async function analytics(orgId: string, uid: string) {
  const { org, member } = await requireMember(orgId, uid);
  const rows = await orgJobs(orgId);
  const payments = await paymentsByJob(rows.map((r: any) => r.id));
  const propertiesSnap = await fb.db.collection('orgProperties').where('orgId', '==', orgId).get();
  const propertyNames = new Map(propertiesSnap.docs.map((d: any) => [d.id, d.data().name]));

  const totals = emptyTotals();
  const byProperty = new Map<string, DocData>();
  const byTrade = new Map<string, DocData>();
  const byMonth = new Map<string, DocData>();
  const byStatus = new Map<string, DocData>();
  const bucket = (map: Map<string, DocData>, key: string, label: string): DocData => {
    if (!map.has(key)) map.set(key, { key, label, ...emptyTotals() });
    return map.get(key) as DocData;
  };
  let completed = 0; let active = 0;
  for (const { id, job } of rows) {
    const money = jobMoney(job, payments.get(id));
    addMoney(totals, money);
    addMoney(bucket(byProperty, job.propertyId || 'unknown',
      propertyNames.get(job.propertyId) || job.propertyName || 'Unknown property'), money);
    const trade = job.trade || job.trade_needed || 'Unknown';
    addMoney(bucket(byTrade, trade.toLowerCase(), trade), money);
    const created = toDate(job.createdAt || job.created_at);
    const month = created ? lagosMonthKey(created) : 'unknown';
    addMoney(bucket(byMonth, month, month), money);
    addMoney(bucket(byStatus, job.status || 'open', job.status || 'open'), money);
    if (job.status === 'completed') completed += 1;
    if (['open', 'matched', 'in_progress'].includes(job.status)) active += 1;
  }
  const [members, properties, pool, approvals] = await Promise.all([
    listMembers(orgId),
    listProperties(orgId, uid),
    preferredArtisanIds(orgId),
    fb.db.collection('orgApprovalRequests').where('orgId', '==', orgId).get(),
  ]);
  return {
    organisation: orgView(orgId, org, member),
    kpis: {
      ...totals,
      properties: properties.length,
      team_members: members.length,
      preferred_artisans: pool.size,
      active_jobs: active,
      completed_jobs: completed,
      pending_approvals: approvals.docs.filter((d: any) => d.data().status === 'pending').length,
    },
    by_property: [...byProperty.values()].sort((a: any, b: any) => b.job_value_kobo - a.job_value_kobo),
    by_trade: [...byTrade.values()].sort((a: any, b: any) => b.job_value_kobo - a.job_value_kobo),
    by_month: [...byMonth.values()].sort((a: any, b: any) => String(a.key).localeCompare(String(b.key))),
    by_status: [...byStatus.values()].sort((a: any, b: any) => b.jobs - a.jobs),
  };
}

export {
  ORG_TYPES, ROLES, INVITABLE_ROLES, permissionsFor,
  createOrg, listMyOrgs, getOrg, updateOrg,
  teamList, createInvite, revokeInvite, invitePreview, acceptInvite,
  updateMember, removeMember, transferOwnership, auditLog,
  createProperty, listProperties, getProperty, updateProperty, archiveProperty,
  preferredArtisanIds, listPool, addToPool, removeFromPool,
  resolveBookingContext, jobStamp, markApprovalConsumed, monthlyCommittedKobo,
  listApprovals, decideApproval,
  listOrgJobs, isOrgMemberOfJob, statement, statementCsv, analytics,
  // exported for tests
  lagosMonthKey, jobMoney, normalizeEmail, normalizePhone,
};
