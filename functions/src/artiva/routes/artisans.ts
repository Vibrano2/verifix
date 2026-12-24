/** Ported from Artiva backend routes/artisans.js (contract preserved). */
import express from 'express';
import * as Trust from '../services/trust';
const router = express.Router();
import { fb } from '../db';
import { requireAuth, optionalAuth } from '../auth';
import { uploadImage, uploadDocument, removeUpload, serveUpload } from '../upload';
import { PaystackService } from '../services/paystack';
import { MatchingService, normalizeTrade } from '../services/matching';
import { EarningsService } from '../services/earnings';
import * as FavoritesService from '../services/favorites';
import * as ReferralsService from '../services/referrals';
import * as Scheduling from '../services/scheduling';
import { ApiError, asyncHandler } from '../errors';
import { Logger } from '../logger';
import { publicArtisan, isAdminUser, toIso } from '../helpers';

const now = () => fb.FieldValue.serverTimestamp();

function parseBankDetails(raw: any) {
  if (!raw) return null;
  const accountNumber = String(raw.account_number || raw.accountNumber || '').trim();
  const bankCode = String(raw.bank_code || raw.bankCode || '').trim();
  const accountName = String(raw.account_name || raw.accountName || '').trim();
  if (!accountNumber && !bankCode && !accountName) return null;
  if (!/^\d{10}$/.test(accountNumber)) throw new ApiError(400, 'bank_details.account_number must be 10 digits');
  if (!bankCode) throw new ApiError(400, 'bank_details.bank_code is required');
  return { accountNumber, bankCode, accountName };
}

/** Resolve + create recipient when Paystack is configured; otherwise store honestly unverified. */
async function prepareBank(bank: any) {
  if (!bank) return null;
  if (!PaystackService.hasKey()) return { ...bank, bankVerified: false, recipientCode: null };
  const resolved = await PaystackService.resolveAccount({ accountNumber: bank.accountNumber, bankCode: bank.bankCode });
  const recipient = await PaystackService.createTransferRecipient({
    name: resolved.account_name, accountNumber: bank.accountNumber, bankCode: bank.bankCode,
  });
  return { ...bank, accountName: resolved.account_name, bankVerified: true, recipientCode: recipient.recipient_code };
}

/**
 * Artisan registration (frontend payload: first_name/last_name, trade,
 * experience_years, services, bank_details, nin, ndpr_consent).
 * Re-registration preserves verification, reputation and flags.
 */
router.post('/', requireAuth, asyncHandler(async (req, res) => {
  const uid = req.user.uid;
  const body = req.body || {};
  if (body.ndprConsent !== true && body.ndpr_consent !== true) {
    throw new ApiError(400, 'NDPR consent is required: send ndpr_consent: true after the user accepts.', 'NDPR_CONSENT_REQUIRED');
  }
  const firstName = String(body.first_name || body.firstName || (body.name ? String(body.name).split(' ')[0] : '')).trim();
  const lastName = String(body.last_name || body.lastName || (body.name ? String(body.name).split(' ').slice(1).join(' ') : '')).trim();
  if (!firstName) throw new ApiError(400, 'first_name is required');
  const trade = String(body.trade || '').trim();
  if (!trade) throw new ApiError(400, 'trade is required');
  const nin = String(body.nin || '').replace(/\D/g, '');
  if (nin.length !== 11) throw new ApiError(400, 'A valid 11-digit NIN is required for verification.');
  const experienceYears = Number(body.experience_years ?? body.experienceYears ?? 0);
  if (!Number.isFinite(experienceYears) || experienceYears < 0 || experienceYears > 60) {
    throw new ApiError(400, 'experience_years must be between 0 and 60');
  }
  const hourlyRate = Number(body.hourly_rate ?? body.hourlyRate ?? 0);
  if (!Number.isFinite(hourlyRate) || hourlyRate < 0) throw new ApiError(400, 'hourly_rate must be a non-negative number');
  const services = Array.isArray(body.services) ? body.services : (Array.isArray(body.skills) ? body.skills : []);
  const location = body.location_details || body.location || null;
  const bank = await prepareBank(parseBankDetails(body.bank_details || body.bankDetails));

  const profileRef = fb.db.collection('artisanProfiles').doc(uid);
  const existingSnap = await profileRef.get();
  const existing = existingSnap.exists ? existingSnap.data() : null;

  const profile = {
    uid,
    first_name: firstName, last_name: lastName, name: [firstName, lastName].filter(Boolean).join(' '),
    trade, services: services.map(String).slice(0, 50), skills: services.map(String).slice(0, 50),
    tagline: String(body.tagline || '').trim().slice(0, 300),
    experience_years: experienceYears, experienceYears,
    hourly_rate: hourlyRate,
    location, location_details: location,
    is_available: existing?.is_available ?? existing?.available ?? true,
    available: existing?.available ?? existing?.is_available ?? true,
    // Trust fields are preserved on re-registration, never reset by the client:
    isVerified: existing?.isVerified ?? false,
    verified: existing?.verified ?? false,
    verificationStatus: existing?.verificationStatus || 'pending',
    reputation_score: existing?.reputation_score ?? 0,
    completed_jobs: existing?.completed_jobs ?? 0,
    no_response_flags: existing?.no_response_flags ?? 0,
    priority_score: existing?.priority_score ?? MatchingService.calculatePriorityScore({}),
    work_photos: existing?.work_photos || existing?.workPhotos || [],
    workPhotos: existing?.workPhotos || existing?.work_photos || [],
    createdAt: existing?.createdAt || now(),
    updatedAt: now(),
  };

  const privateData: Record<string, any> = {
    uid, nin,
    phone: req.user.phone_number || String(body.phone || ''),
    ndprConsent: true, ndprConsentAt: now(),
    updatedAt: now(),
  };
  if (bank) privateData.bankDetails = bank;
  if (!existingSnap.exists) privateData.submittedAt = now();

  await Promise.all([
    profileRef.set(profile, { merge: true }),
    fb.db.collection('privateArtisans').doc(uid).set(privateData, { merge: true }),
    fb.db.collection('users').doc(uid).set({
      first_name: firstName, last_name: lastName,
      role: isAdminUser(req.user) ? 'admin' : 'artisan',
      phone: req.user.phone_number || String(body.phone || '') || null,
      updatedAt: now(),
    }, { merge: true }),
  ]);

  // Referral attribution (once only; no-op if already attributed).
  await ReferralsService.attributeReferral(uid, body.referral_code || body.referralCode || null);
  Logger.info(`Artisan ${existing ? 're-registered' : 'registered'}: ${uid} (${trade})`);
  const view = publicArtisan(uid, profile);
  return res.status(existing ? 200 : 201).json({
    success: true, message: 'Artisan profile submitted for verification',
    data: { profile: view, ...view },
  });
}));

/**
 * Public list: verified artisans only (admin sees all), sensitive fields
 * stripped. ?tier=trusted|top_pro|elite|verified filters by trust tier;
 * ?sort=recommended|tier|rating|completed (default recommended: tier,
 * then priority score, rating, completed jobs).
 */
router.get('/', optionalAuth, asyncHandler(async (req, res) => {
  const { trade, available, location, tier, sort } = req.query;
  const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 100);
  const snap = await fb.db.collection('artisanProfiles').get();
  const admin = isAdminUser(req.user);
  let list = snap.docs.map((d: any) => ({ id: d.id, data: d.data() }));
  if (!admin) list = list.filter(({ data }: any) => data.isVerified || data.verified);
  if (trade && trade !== 'All') list = list.filter(({ data }: any) => normalizeTrade(data.trade) === normalizeTrade(trade));
  if (available !== undefined) {
    const want = available === 'true';
    list = list.filter(({ data }: any) => Boolean(data.is_available ?? data.available) === want);
  }
  if (location && location !== 'All') {
    const needle = String(location).toLowerCase();
    list = list.filter(({ data }: any) => JSON.stringify(data.location_details || data.location || '').toLowerCase().includes(needle.split('(')[0].trim()));
  }
  if (tier && tier !== 'All') {
    if (!Trust.TIERS.includes(tier)) {
      throw new ApiError(400, `tier must be one of: ${Trust.TIERS.join(', ')}`, 'INVALID_TIER');
    }
    list = list.filter(({ data }: any) => Trust.storedTrust(data).tier === tier);
  }
  const tierOf = (data: any) => Trust.tierRank(Trust.storedTrust(data).tier);
  const byTier = (a: any, b: any) => tierOf(b.data) - tierOf(a.data);
  const byRating = (a: any, b: any) => Number(b.data.reputation_score || 0) - Number(a.data.reputation_score || 0);
  const byCompleted = (a: any, b: any) => Number(b.data.completed_jobs || 0) - Number(a.data.completed_jobs || 0);
  if (sort === 'tier') list.sort((a: any, b: any) => byTier(a, b) || byRating(a, b) || byCompleted(a, b));
  else if (sort === 'rating') list.sort((a: any, b: any) => byRating(a, b) || byCompleted(a, b));
  else if (sort === 'completed') list.sort((a: any, b: any) => byCompleted(a, b) || byRating(a, b));
  else if (!sort || sort === 'recommended') {
    list.sort((a: any, b: any) => byTier(a, b)
      || Number(b.data.priority_score || 0) - Number(a.data.priority_score || 0)
      || byRating(a, b) || byCompleted(a, b));
  } else {
    throw new ApiError(400, 'sort must be one of: recommended, tier, rating, completed', 'INVALID_SORT');
  }
  // Heart state for a signed-in client (one favorites query; ids endpoint
  // also exists for hydration). Anonymous/artisan viewers get false.
  const favoriteSet = req.user
    ? new Set(await FavoritesService.favoriteIds(req.user.uid).catch(() => [] as string[]))
    : new Set();
  const artisans = list.slice(0, limit).map(({ id, data }: any) => ({
    ...publicArtisan(id, data), is_favorite: favoriteSet.has(id),
  }));
  return res.json({ success: true, count: artisans.length, data: { artisans } });
}));

/** Own earnings summary, derived from real payment/proforma/dispute records. */
router.get('/me/earnings', requireAuth, asyncHandler(async (req, res) => {
  const earnings = await EarningsService.artisanEarnings(req.user.uid);
  return res.json({ success: true, data: { earnings } });
}));

/** Own payout history: payout rows + proforma disbursement rows (type filter). */
router.get('/me/payouts', requireAuth, asyncHandler(async (req, res) => {
  const data = await EarningsService.artisanPayouts(req.user.uid, req.query);
  return res.json({ success: true, data });
}));

/**
 * Own trust tier + badges, recomputed fresh: stats, criteria checklist for
 * the current and next tier, earned/locked badges, tier history.
 * Admin-internal detail (override reason, provider note) is never included.
 */
router.get('/me/trust', requireAuth, asyncHandler(async (req, res) => {
  const trust = await Trust.recompute(req.user.uid, { reason: 'own_view', notifyArtisan: false });
  const record = await Trust.loadRecord(req.user.uid);
  return res.json({
    success: true,
    data: { trust: { ...trust, ...Trust.ownAttestationView(record) } },
  });
}));

router.get('/:uid/reviews', optionalAuth, asyncHandler(async (req, res) => {
  const { uid } = req.params;
  const snap = await fb.db.collection('ratings').where('artisanId', '==', uid).get();
  const reviews = snap.docs.map((d: any) => {
    const r = d.data();
    return {
      id: d.id, job_id: r.jobId, rating: Number(r.score), score: Number(r.score),
      review: r.review || '', created_at: toIso(r.createdAt),
    };
  });
  return res.json({ success: true, count: reviews.length, data: { reviews, ratings: reviews } });
}));

router.get('/:uid/dashboard', requireAuth, asyncHandler(async (req, res) => {
  const { uid } = req.params;
  if (req.user.uid !== uid && !isAdminUser(req.user)) throw new ApiError(403, 'Access denied');
  const [profileSnap, paymentsSnap, jobsSnap] = await Promise.all([
    fb.db.collection('artisanProfiles').doc(uid).get(),
    fb.db.collection('payments').where('artisanId', '==', uid).get(),
    fb.db.collection('jobs').where('artisanId', '==', uid).get(),
  ]);
  if (!profileSnap.exists) throw new ApiError(404, 'Artisan profile not found');
  const profile = profileSnap.data();
  let held = 0; let released = 0;
  paymentsSnap.forEach((d: any) => {
    const p = d.data();
    if (['HELD', 'DISBURSED_PARTIAL', 'RELEASING'].includes(p.escrowStatus)) {
      held += Math.max(0, Number(p.artisanLabor ?? (Number(p.jobValue || 0) * 0.9)) - Number(p.proformaDisbursedTotal || 0));
    }
    if (p.escrowStatus === 'RELEASED') released += Number(p.artisanNetLabor || 0);
  });
  let completed = 0;
  jobsSnap.forEach((d: any) => { if (d.data().status === 'completed') completed++; });
  const view = publicArtisan(uid, profile);
  return res.json({
    success: true,
    data: {
      profile: view,
      finances: { held: Math.round(held * 100) / 100, released: Math.round(released * 100) / 100 },
      matches: { completed, total: jobsSnap.size },
      held_total: Math.round(held * 100) / 100,
      released_total: Math.round(released * 100) / 100,
      completed_jobs: completed,
      reputation_score: view.reputation_score,
      is_verified: view.is_verified,
      is_available: view.is_available,
    },
  });
}));

router.get('/:uid', optionalAuth, asyncHandler(async (req, res) => {
  const { uid } = req.params;
  const doc = await fb.db.collection('artisanProfiles').doc(uid).get();
  if (!doc.exists) throw new ApiError(404, 'Artisan profile not found');
  const view = publicArtisan(uid, doc.data());
  view.is_favorite = req.user
    ? (await FavoritesService.favoriteIds(req.user.uid).catch(() => [] as string[])).includes(uid)
    : false;
  // Owner/admin additionally see their own phone + masked bank summary (never NIN/ID here).
  if (req.user && (req.user.uid === uid || isAdminUser(req.user))) {
    const privSnap = await fb.db.collection('privateArtisans').doc(uid).get();
    const priv = privSnap.exists ? privSnap.data() : {};
    view.phone = priv.phone || null;
    if (priv.bankDetails) {
      view.bank_registered = true;
      view.bank_verified = Boolean(priv.bankDetails.bankVerified);
      view.bank_account_last4 = String(priv.bankDetails.accountNumber || '').slice(-4);
    }
  }
  return res.json({ success: true, data: { profile: view, ...view } });
}));

/** Update own profile (frontend PATCH /api/artisans/me). */
router.patch('/me', requireAuth, asyncHandler(async (req, res) => {
  const uid = req.user.uid;
  const ref = fb.db.collection('artisanProfiles').doc(uid);
  const snap = await ref.get();
  if (!snap.exists) throw new ApiError(404, 'Artisan profile not found. Register first.');
  const body = req.body || {};
  const update: Record<string, any> = { updatedAt: now() };
  if (body.is_available !== undefined || body.available !== undefined) {
    const v = Boolean(body.is_available ?? body.available);
    update.is_available = v; update.available = v;
  }
  if (body.tagline !== undefined) update.tagline = String(body.tagline).trim().slice(0, 300);
  if (body.first_name !== undefined) update.first_name = String(body.first_name).trim();
  if (body.last_name !== undefined) update.last_name = String(body.last_name).trim();
  if (body.services !== undefined || body.skills !== undefined) {
    const services = body.services ?? body.skills;
    if (!Array.isArray(services)) throw new ApiError(400, 'services must be an array');
    update.services = services.map(String).slice(0, 50);
    update.skills = update.services;
  }
  if (body.hourly_rate !== undefined) {
    const rate = Number(body.hourly_rate);
    if (!Number.isFinite(rate) || rate < 0) throw new ApiError(400, 'hourly_rate must be a non-negative number');
    update.hourly_rate = rate;
  }
  if (body.experience_years !== undefined) {
    const years = Number(body.experience_years);
    if (!Number.isFinite(years) || years < 0 || years > 60) throw new ApiError(400, 'experience_years must be between 0 and 60');
    update.experience_years = years; update.experienceYears = years;
  }
  if (body.location !== undefined || body.location_details !== undefined) {
    const location = body.location_details ?? body.location;
    update.location = location; update.location_details = location;
  }
  if (update.first_name !== undefined || update.last_name !== undefined) {
    const current = snap.data();
    update.name = [update.first_name ?? current.first_name ?? '', update.last_name ?? current.last_name ?? ''].filter(Boolean).join(' ');
  }
  await ref.update(update);
  const view = publicArtisan(uid, { ...snap.data(), ...update });
  return res.json({ success: true, data: { profile: view, ...view } });
}));

/** Weekly availability + blocked dates (private record, own only). */
router.get('/me/availability', requireAuth, asyncHandler(async (req, res) => {
  const profileSnap = await fb.db.collection('artisanProfiles').doc(req.user.uid).get();
  if (!profileSnap.exists) throw new ApiError(404, 'Artisan profile not found. Register first.');
  const availability = await Scheduling.getAvailability(req.user.uid);
  return res.json({ success: true, data: { availability, ...availability } });
}));

router.patch('/me/availability', requireAuth, asyncHandler(async (req, res) => {
  const availability = await Scheduling.setAvailability(req.user.uid, req.body || {});
  return res.json({ success: true, message: 'Availability schedule updated', data: { availability, ...availability } });
}));

router.patch('/:uid/availability', requireAuth, asyncHandler(async (req, res) => {
  const { uid } = req.params;
  if (req.user.uid !== uid && !isAdminUser(req.user)) throw new ApiError(403, 'You can only update your own availability');
  const value = Boolean(req.body.is_available ?? req.body.available);
  const ref = fb.db.collection('artisanProfiles').doc(uid);
  if (!(await ref.get()).exists) throw new ApiError(404, 'Artisan profile not found');
  await ref.update({ is_available: value, available: value, updatedAt: now() });
  return res.json({ success: true, message: `Availability updated to ${value}`, data: { is_available: value, available: value } });
}));

/** Register payout bank account: name resolved via Paystack, never faked. */
router.post('/bank-account', requireAuth, asyncHandler(async (req, res) => {
  const uid = req.user.uid;
  const bank = parseBankDetails(req.body.bank_details || req.body);
  if (!bank) throw new ApiError(400, 'account_number and bank_code are required');
  if (!PaystackService.hasKey()) {
    throw new ApiError(503, 'Bank verification is not configured on this server (PAYSTACK_SECRET_KEY missing).', 'PAYSTACK_NOT_CONFIGURED');
  }
  const prepared = await prepareBank(bank);
  await fb.db.collection('privateArtisans').doc(uid).set({ uid, bankDetails: prepared, updatedAt: now() }, { merge: true });
  return res.json({
    success: true, message: 'Bank account registered successfully',
    data: { account_name: prepared.accountName, account_number_last4: prepared.accountNumber.slice(-4), bank_verified: true },
  });
}));

/** Public work photo by index (marketing image; ID docs stay private). */
router.get('/:uid/work-photos/:index', asyncHandler(async (req, res) => {
  const snap = await fb.db.collection('artisanProfiles').doc(req.params.uid).get();
  if (!snap.exists) throw new ApiError(404, 'Artisan not found', 'ARTISAN_NOT_FOUND');
  const photos = snap.data().work_photos || snap.data().workPhotos || [];
  return serveUpload(res, photos[Number(req.params.index)], ['artisan-photos']);
}));

function ownerOnly(req: any, uid: any) {
  if (req.user.uid !== uid && !isAdminUser(req.user)) throw new ApiError(403, 'You can only upload for your own profile.');
}

router.post('/:uid/photo', requireAuth, uploadImage('artisan-photos'), asyncHandler(async (req, res) => {
  const { uid } = req.params;
  try {
    ownerOnly(req, uid);
    const ref = fb.db.collection('artisanProfiles').doc(uid);
    const snap = await ref.get();
    if (!snap.exists) throw new ApiError(404, 'Artisan profile not found. Register first.');
    const photos = [...(snap.data().work_photos || snap.data().workPhotos || []), req.uploadPath].slice(-10);
    await Promise.all([
      ref.update({ work_photos: photos, workPhotos: photos, updatedAt: now() }),
      fb.db.collection('uploads').add({ path: req.uploadPath, uid, kind: 'artisan-photo', createdAt: now() }),
    ]);
    return res.status(201).json({ success: true, data: { path: req.uploadPath, work_photos: photos } });
  } catch (err: any) {
    removeUpload(req.uploadPath);
    throw err;
  }
}));

router.post('/:uid/id-document', requireAuth, uploadDocument('id-documents'), asyncHandler(async (req, res) => {
  const { uid } = req.params;
  try {
    ownerOnly(req, uid);
    const profileSnap = await fb.db.collection('artisanProfiles').doc(uid).get();
    if (!profileSnap.exists) throw new ApiError(404, 'Artisan profile not found. Register first.');
    await Promise.all([
      fb.db.collection('privateArtisans').doc(uid).set({
        uid, idDocumentPath: req.uploadPath, id_document_path: req.uploadPath, updatedAt: now(),
      }, { merge: true }),
      fb.db.collection('uploads').add({ path: req.uploadPath, uid, kind: 'id-document', createdAt: now() }),
    ]);
    return res.status(201).json({ success: true, data: { path: req.uploadPath } });
  } catch (err: any) {
    removeUpload(req.uploadPath);
    throw err;
  }
}));

export default router;
