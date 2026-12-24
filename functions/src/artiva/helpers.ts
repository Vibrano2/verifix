/** Shared view helpers ported from Artiva backend utils/helpers. */
import { fb, DocData } from './db';
import { ApiError } from './errors';
import { signFilePath } from './fileLinks';

export const isAdminUser = (user: any): boolean => Boolean(user && (user.admin === true || (process.env.ADMIN_UID && user.uid === process.env.ADMIN_UID)));

export const round2 = (n: number): number => Math.round(Number(n) * 100) / 100;

export function toIso(value: any): string | null {
  if (!value) return null;
  if (typeof value.toDate === 'function') return value.toDate().toISOString();
  if (value instanceof Date) return value.toISOString();
  if (typeof value._seconds === 'number') return new Date(value._seconds * 1000).toISOString();
  return value;
}

function workPhotoUrls(id: string, d: DocData = {}): string[] {
  const raw = Array.isArray(d.work_photos) ? d.work_photos : (Array.isArray(d.workPhotos) ? d.workPhotos : []);
  return raw.map((entry: any, index: number) => {
    if (typeof entry !== 'string') return null;
    if (/^https?:\/\//.test(entry)) return entry;
    if (entry.startsWith('uploads/artisan-photos/')) return `/api/artisans/${id}/work-photos/${index}`;
    return null;
  }).filter(Boolean) as string[];
}

/** Public artisan shape: never bank details, phone, NIN, ID docs, recipient code. */
export function publicArtisan(id: string, d: DocData = {}): DocData {
  const first = d.first_name || d.firstName || (d.name ? String(d.name).split(' ')[0] : '');
  const last = d.last_name || d.lastName || (d.name ? String(d.name).split(' ').slice(1).join(' ') : '');
  const location = d.location_details || d.location || null;
  const available = d.is_available ?? d.available ?? false;
  const verified = Boolean(d.is_verified ?? d.isVerified ?? d.verified);
  return {
    id, uid: id,
    first_name: first, last_name: last,
    name: d.name || [first, last].filter(Boolean).join(' ') || 'Artisan',
    trade: d.trade || '',
    services: Array.isArray(d.services) ? d.services : (Array.isArray(d.skills) ? d.skills : []),
    skills: Array.isArray(d.skills) ? d.skills : (Array.isArray(d.services) ? d.services : []),
    tagline: d.tagline || '',
    experience_years: Number(d.experience_years ?? d.experienceYears ?? 0),
    experienceYears: Number(d.experience_years ?? d.experienceYears ?? 0),
    hourly_rate: Number(d.hourly_rate ?? d.hourlyRate ?? 0),
    location, location_details: location,
    // Stored private paths become public work-photo API URLs (marketing
    // images the artisan uploaded to be seen); external URLs pass through.
    work_photos: workPhotoUrls(id, d),
    workPhotos: workPhotoUrls(id, d),
    avatar_url: d.avatar_url || d.avatarUrl || null,
    is_available: Boolean(available), available: Boolean(available),
    is_verified: verified, isVerified: verified, verified,
    verification_status: d.verificationStatus || d.verification_status || (verified ? 'approved' : 'pending'),
    reputation_score: Number(d.reputation_score ?? d.reputationScore ?? 0),
    completed_jobs: Number(d.completed_jobs ?? d.completedJobs ?? 0),
    // Trust tier + earned badges (computed from real records / admin
    // attestation; see services/trust). Lazy require avoids a load cycle.
    ...(() => {
      const trust = require('./services/trust').storedTrust(d);
      return {
        trust_tier: trust.tier,
        trust_tier_label: trust.tier_label,
        trust_badges: trust.badges,
      };
    })(),
    // Artiva Pro chip: only while entitled (active/grace/cancelled-to-
    // period-end), recomputed from mirror dates at read time. Lazy require
    // avoids a load cycle (artivaPro -> notifications/paystack).
    ...(() => {
      const entitled = require('./services/artivaPro').profileProEntitled(d);
      return { is_pro: entitled, plan: entitled ? 'pro' : 'free' };
    })(),
    priority_score: Number(d.priority_score ?? d.priorityScore ?? 0),
    no_response_flags: Number(d.no_response_flags ?? 0),
    created_at: toIso(d.createdAt || d.created_at),
  };
}

export function jobView(id: string, j: DocData = {}): DocData {
  const budget = Number(j.budget ?? j.job_value ?? j.locked_job_value ?? 0);
  const location = j.location_details || j.location || null;
  return {
    id, job_id: id,
    client_id: j.clientId || j.client_id || null, clientId: j.clientId || j.client_id || null,
    artisan_id: j.artisanId || j.artisan_id || null, artisanId: j.artisanId || j.artisan_id || null,
    matched_artisan_uid: j.artisanId || j.artisan_id || null,
    assigned_artisan_uid: j.artisanId || j.artisan_id || null,
    trade: j.trade || j.trade_needed || '', trade_needed: j.trade_needed || j.trade || '',
    title: j.title || '', description: j.description || '',
    location, location_details: location,
    urgency: j.urgency || '', budget, job_value: budget,
    locked_job_value: j.locked_job_value != null ? Number(j.locked_job_value) : null,
    photos: Array.isArray(j.photos) ? j.photos : [],
    status: j.status || 'open',
    escrow_status: j.escrowStatus || j.escrow_status || 'unfunded',
    escrowStatus: j.escrowStatus || j.escrow_status || 'unfunded',
    tracking_state: j.tracking_state || 'awaiting_departure',
    progress_status: j.progressStatus || j.progress_status || null,
    payment_reference: j.paymentReference || null,
    open_dispute_id: j.openDisputeId || null,
    guarantee_levy_kobo: Number.isInteger(j.guaranteeLevyKobo) ? j.guaranteeLevyKobo : null,
    guarantee_levy_percent: j.guaranteeLevyPercent ?? null,
    guarantee_cap_kobo: Number.isInteger(j.guaranteeCapKobo) ? j.guaranteeCapKobo : null,
    guarantee_window_days: Number.isInteger(j.guaranteeWindowDays) ? j.guaranteeWindowDays : null,
    open_guarantee_claim_id: j.openGuaranteeClaimId || null,
    guarantee_claim_status: j.guaranteeClaimStatus || null,
    completed_at: toIso(j.completedAt),
    dispute_status: j.disputeStatus || null,
    rebooked_from_job_id: j.rebookedFromJobId || null,
    source: j.source || null,
    source_artisan_id: j.sourceArtisanId || null,
    source_artisan_slug: j.sourceArtisanSlug || null,
    scheduled_for: toIso(j.scheduledFor || j.scheduled_for),
    scheduledFor: toIso(j.scheduledFor || j.scheduled_for),
    scheduled_local: j.scheduledLocal || null,
    duration_minutes: j.durationMinutes != null ? Number(j.durationMinutes) : null,
    reschedule_proposal: j.rescheduleProposal ? {
      proposed_by: j.rescheduleProposal.proposedBy || null,
      proposed_for: toIso(j.rescheduleProposal.proposedFor),
      duration_minutes: j.rescheduleProposal.durationMinutes ?? null,
      status: j.rescheduleProposal.status || 'pending',
    } : null,
    mode: j.mode || 'match',
    quote_status: j.quoteStatus || j.quote_status || null,
    quoteStatus: j.quoteStatus || j.quote_status || null,
    quote_deadline: toIso(j.quoteDeadline || j.quote_deadline),
    quoteDeadline: toIso(j.quoteDeadline || j.quote_deadline),
    quote_invite_limit: j.quoteInviteLimit != null ? Number(j.quoteInviteLimit) : null,
    quote_extended: Boolean(j.quoteExtended),
    accepted_quote_id: j.acceptedQuoteId || null,
    catalogue_status: j.catalogueStatus || null,
    catalogueStatus: j.catalogueStatus || null,
    catalogue_service_id: j.catalogueServiceId || null,
    catalogue_slug: j.catalogueSlug || null,
    catalogue_snapshot: j.catalogueSnapshot || null,
    catalogue_deadline: toIso(j.catalogueDeadline),
    catalogue_city: j.catalogueCity || null,
    org_id: j.orgId || null, orgId: j.orgId || null,
    property_id: j.propertyId || null, propertyId: j.propertyId || null,
    property_name: j.propertyName || null,
    booked_by: j.bookedBy || null,
    budget_kobo: Number.isInteger(j.budgetKobo) ? j.budgetKobo : null,
    org_approval_request_id: j.orgApprovalRequestId || null,
    recurring_plan_id: j.recurringPlanId || null,
    occurrence_date: j.occurrenceDate || null,
    payment_deadline: toIso(j.paymentDeadline),
    no_response_timer_expiry: toIso(j.noResponseDeadline),
    rating: j.rating ?? null, review: j.review || '',
    created_at: toIso(j.createdAt || j.created_at),
    updated_at: toIso(j.updatedAt || j.updated_at),
  };
}

export function proformaView(id: string, p: DocData = {}, { admin = false }: { admin?: boolean } = {}): DocData {
  return {
    id,
    job_id: p.jobId || p.job_id, jobId: p.jobId || p.job_id,
    artisan_uid: p.artisanId || p.artisan_uid, artisanId: p.artisanId || p.artisan_uid,
    supplier_name: p.supplier_name || p.supplierName || '',
    total_amount: Number(p.total_amount ?? p.totalAmount ?? 0),
    materials_cost: p.materials_cost != null ? Number(p.materials_cost) : null,
    items: Array.isArray(p.items) ? p.items : [],
    // Invoice files are private; admins get a short-lived signed link.
    invoice_document_url: admin && (p.invoice_document_path || p.invoicePath)
      ? signFilePath(`/api/admin/proforma/${id}/invoice`)
      : null,
    status: p.status || 'pending',
    payout_status: p.payoutStatus || 'pending', payoutStatus: p.payoutStatus || 'pending',
    rejection_reason: p.rejectionReason || null,
    created_at: toIso(p.createdAt || p.created_at),
    updated_at: toIso(p.updatedAt || p.updated_at),
  };
}

/** In-app + WhatsApp notification (deduped; never throws). See services/notifications. */
export async function notify(recipientUid: string, options: DocData = {}): Promise<any> {
  if (!recipientUid) return { status: 'skipped-no-recipient' };
  // Required lazily to avoid a helpers<->notifications load cycle.
  return require('./services/notifications').notify(recipientUid, options);
}

export async function analytics(eventType: string, userId: string, metadata: DocData = {}): Promise<void> {
  try {
    await fb.db.collection('analyticsEvents').add({
      eventType, userId, metadata, timestamp: fb.FieldValue.serverTimestamp(),
    });
  } catch { /* analytics must never break money paths */ }
}

export function requirePositiveAmount(value: unknown, label: string): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) throw new ApiError(400, `${label} must be a positive number`, 'INVALID_AMOUNT');
  return round2(n);
}


