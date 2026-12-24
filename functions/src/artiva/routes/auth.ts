/** Ported from Artiva backend routes/auth.js (contract preserved). */
import express from 'express';
const router = express.Router();
import { fb } from '../db';
import { requireAuth, requireAdmin } from '../auth';
import { otpLimiter, authLimiter } from '../security';
import { ApiError, asyncHandler } from '../errors';
import { Logger } from '../logger';
import { isAdminUser } from '../helpers';
import * as ReferralsService from '../services/referrals';
import * as LanguageService from '../services/language';

const referralCodeFrom = (req: any) => req.body?.referral_code || req.body?.referralCode || null;

const now = () => fb.FieldValue.serverTimestamp();
const VALID_ROLES = ['client', 'artisan', 'admin'];

/** Role is derived server-side only — never from the request body. */
async function deriveRole(decoded: any) {
  if (isAdminUser(decoded)) return 'admin';
  if (['client', 'artisan'].includes(decoded.role)) return decoded.role; // 'admin' claim alone never suffices
  const [userSnap, profileSnap] = await Promise.all([
    fb.db.collection('users').doc(decoded.uid).get(),
    fb.db.collection('artisanProfiles').doc(decoded.uid).get(),
  ]);
  const stored = userSnap.exists ? userSnap.data().role : null;
  if (VALID_ROLES.includes(stored)) return stored;
  if (profileSnap.exists) return 'artisan';
  return null;
}

async function userView(decoded: any, role: any) {
  const snap = await fb.db.collection('users').doc(decoded.uid).get();
  const u = snap.exists ? snap.data() : {};
  const phone = u.phone || decoded.phone_number || '';
  return {
    uid: decoded.uid,
    first_name: u.first_name || u.firstName || '',
    last_name: u.last_name || u.lastName || '',
    email: u.email || decoded.email || '',
    phone, phone_number: phone,
    role,
    referral_code: u.referralCode || null,
    language: LanguageService.normalizeLanguage(u.language) || 'en',
  };
}

async function verifyBodyOrHeaderToken(req: any) {
  const idToken = req.body?.idToken || (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!idToken) throw new ApiError(400, 'Firebase ID token is required', 'TOKEN_REQUIRED');
  try {
    return await fb.auth.verifyIdToken(idToken);
  } catch (err: any) {
    if (err.status === 503) throw err;
    throw new ApiError(401, 'Invalid or expired authentication token.', 'UNAUTHENTICATED');
  }
}

/** Login / token exchange. Requested role is ignored for privilege purposes. */
async function loginHandler(req: any, res: any) {
  const decoded = await verifyBodyOrHeaderToken(req);
  let role = await deriveRole(decoded);
  let referral = null;
  if (!role) {
    role = 'client'; // brand-new account defaults to client; artisan only via artisan registration
    await fb.db.collection('users').doc(decoded.uid).set({
      uid: decoded.uid, role, phone: decoded.phone_number || null, email: decoded.email || null,
      createdAt: now(), updatedAt: now(),
    }, { merge: true });
    // Referral attribution only at account creation, stored once.
    referral = await ReferralsService.attributeReferral(decoded.uid, referralCodeFrom(req));
  }
  const user = await userView(decoded, role);
  return res.json({ success: true, user, data: user, ...(referral ? { referral } : {}) });
}

router.post('/login', authLimiter, asyncHandler(loginHandler));
router.post('/phone/verify-otp', otpLimiter, asyncHandler(loginHandler));

/** Phone OTP is sent by the Firebase client SDK; there is no server SMS sender. */
router.post('/phone/send-otp', otpLimiter, asyncHandler(async () => {
  throw new ApiError(501, 'OTP is sent by Firebase phone sign-in in the app; this endpoint does not send SMS.', 'NOT_IMPLEMENTED');
}));

router.post('/register/client', authLimiter, asyncHandler(async (req, res) => {
  const decoded = await verifyBodyOrHeaderToken(req);
  const firstName = String(req.body.first_name || req.body.firstName || '').trim();
  const lastName = String(req.body.last_name || req.body.lastName || '').trim();
  if (!firstName) throw new ApiError(400, 'first_name is required');
  const existingRole = await deriveRole(decoded);
  const role = existingRole && existingRole !== 'client' ? existingRole : 'client'; // never downgrade artisan/admin
  await fb.db.collection('users').doc(decoded.uid).set({
    uid: decoded.uid, first_name: firstName, last_name: lastName, role,
    phone: decoded.phone_number || null, email: decoded.email || null, updatedAt: now(),
  }, { merge: true });
  // Stored once; a second code (or self-referral) never overwrites it.
  const referral = await ReferralsService.attributeReferral(decoded.uid, referralCodeFrom(req));
  const user = await userView(decoded, role);
  return res.status(existingRole ? 200 : 201).json({ success: true, user, data: user, referral });
}));

/** Own language preference (en/ha/yo/ig/pcm); drives UI + notifications. */
router.patch('/me/language', requireAuth, asyncHandler(async (req, res) => {
  const language = LanguageService.normalizeLanguage(req.body?.language);
  if (!language) {
    throw new ApiError(400, `language must be one of: ${LanguageService.SUPPORTED_LANGUAGES.join(', ')}`, 'INVALID_LANGUAGE');
  }
  await LanguageService.setLanguage(req.user.uid, language);
  return res.json({ success: true, data: { language } });
}));

router.get('/me', requireAuth, asyncHandler(async (req, res) => {
  const role = await deriveRole(req.user);
  if (!role) throw new ApiError(403, 'Account setup is incomplete.', 'ACCOUNT_SETUP_INCOMPLETE');
  const user = await userView(req.user, role);
  return res.json({ success: true, user, data: user });
}));

/**
 * Password reset email must be sent by Firebase client SDK
 * (sendPasswordResetEmail). Generating a link server-side and returning it
 * would hand account takeover to anyone who knows an email; we have no mailer
 * configured to deliver it privately, so this is honestly not implemented.
 */
router.post('/reset-password', authLimiter, asyncHandler(async () => {
  throw new ApiError(501, 'Password reset is handled by Firebase in the app (sendPasswordResetEmail).', 'NOT_IMPLEMENTED');
}));

router.post('/bootstrap-admin', requireAuth, asyncHandler(async (req, res) => {
  if (!process.env.ADMIN_UID) throw new ApiError(500, 'ADMIN_UID environment variable is not configured');
  if (req.user.uid !== process.env.ADMIN_UID) throw new ApiError(403, 'Your UID does not match the configured ADMIN_UID');
  const existing = await fb.auth.getUser(req.user.uid);
  await fb.auth.setCustomUserClaims(req.user.uid, { ...(existing.customClaims || {}), admin: true });
  await fb.db.collection('users').doc(req.user.uid).set({ role: 'admin', isAdmin: true, updatedAt: now() }, { merge: true });
  Logger.info(`Admin custom claim granted to UID: ${req.user.uid}`);
  return res.json({ success: true, message: 'Admin claim set. Please refresh token or re-login.' });
}));

router.post('/set-admin-claim', requireAdmin, asyncHandler(async (req, res) => {
  const { targetUid, isAdmin } = req.body;
  if (!targetUid) throw new ApiError(400, 'targetUid is required');
  const target = await fb.auth.getUser(targetUid);
  await fb.auth.setCustomUserClaims(targetUid, { ...(target.customClaims || {}), admin: Boolean(isAdmin) });
  let role = 'admin';
  if (!isAdmin) {
    const profileSnap = await fb.db.collection('artisanProfiles').doc(targetUid).get();
    role = profileSnap.exists ? 'artisan' : 'client';
  }
  await fb.db.collection('users').doc(targetUid).set({ role, isAdmin: Boolean(isAdmin), updatedAt: now() }, { merge: true });
  return res.json({ success: true, message: `Admin claim updated for ${targetUid}` });
}));

export default router;
export { deriveRole };
