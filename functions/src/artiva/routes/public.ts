/** Ported from Artiva backend routes/public.js (contract preserved). */
import express from 'express';
const router = express.Router();
import { requireAuth, optionalAuth } from '../auth';
import { uploadImage, removeUpload, serveUpload } from '../upload';
import * as PublicProfiles from '../services/publicProfiles';
import { ApiError, asyncHandler } from '../errors';
import { isAdminUser } from '../helpers';
import { verifyFileLink } from '../fileLinks';

/**
 * Public artisan profiles + SEO.
 * - GET /api/public/artisans?trade=&city=&page=   directory (public)
 * - GET /api/public/artisans/:slug                profile (public; counts a
 *   deduped view; old slug 301s to the canonical slug)
 * - GET /api/public/artisans/:slug/portfolio/:i   portfolio photo (public
 *   only while the profile is public)
 * - POST /api/public/artisans/:slug/book          direct hire (auth)
 * - GET /api/public/services/:trade/:city         landing data (public)
 * - GET/PATCH /api/public/me                      own profile editor + stats
 * - POST/DELETE /api/public/me/portfolio[/:i]     portfolio upload/delete
 * - PATCH /api/public/me/portfolio/order          reorder
 * - GET /api/public/me/portfolio/:uid/:i          own photo (auth or signed link)
 * - PATCH /api/public/admin/artisans/:uid         admin slug/opt-out edit
 */

router.get('/artisans', optionalAuth, asyncHandler(async (req, res) => {
  const data = await PublicProfiles.listDirectory(req.query);
  return res.json({ success: true, count: data.artisans.length, data });
}));

router.get('/services/:trade/:city', optionalAuth, asyncHandler(async (req, res) => {
  const landing = await PublicProfiles.landingData(req.params.trade, req.params.city);
  return res.json({ success: true, data: { landing, ...landing } });
}));

/* Own editor (before /artisans/:slug so 'me' is never a slug lookup). */
router.get('/me', requireAuth, asyncHandler(async (req, res) => {
  const profile = await PublicProfiles.ownProfile(req.user.uid);
  return res.json({ success: true, data: { profile, ...profile } });
}));

router.patch('/me', requireAuth, asyncHandler(async (req, res) => {
  const profile = await PublicProfiles.updateOwnProfile(req.user.uid, req.body || {});
  return res.json({ success: true, message: 'Public profile updated', data: { profile, ...profile } });
}));

router.post('/me/portfolio', requireAuth, uploadImage('artisan-photos'), asyncHandler(async (req, res) => {
  try {
    const profile = await PublicProfiles.addPortfolioPhoto(req.user.uid, req.uploadPath);
    return res.status(201).json({ success: true, message: 'Portfolio photo added', data: { profile, ...profile } });
  } catch (err: any) {
    removeUpload(req.uploadPath);
    throw err;
  }
}));

router.patch('/me/portfolio/order', requireAuth, asyncHandler(async (req, res) => {
  const profile = await PublicProfiles.reorderPortfolio(req.user.uid, (req.body || {}).order);
  return res.json({ success: true, message: 'Portfolio reordered', data: { profile, ...profile } });
}));

router.delete('/me/portfolio/:index', requireAuth, asyncHandler(async (req, res) => {
  const { removed, profile } = await PublicProfiles.removePortfolioPhoto(req.user.uid, req.params.index);
  if (removed && removed.startsWith('uploads/')) removeUpload(removed);
  return res.json({ success: true, message: 'Portfolio photo removed', data: { profile, ...profile } });
}));

/** Own portfolio photo: Bearer auth (owner) or a short-lived signed link. */
router.get('/me/portfolio/:uid/:index', asyncHandler(async (req, res, next) => {
  const serve = async () => {
    const entry = await PublicProfiles.ownPortfolioEntry(req.params.uid, req.params.index);
    if (entry.external) return res.redirect(302, entry.external);
    return serveUpload(res, entry.path, ['artisan-photos']);
  };
  // Signed links (minted in ownProfile) sign the full uid+index path.
  if (verifyFileLink(req)) return serve();
  return requireAuth(req, res, (err) => {
    if (err) return next(err);
    if (req.user.uid !== req.params.uid && !isAdminUser(req.user)) {
      return next(new ApiError(403, 'You can only view your own portfolio photos.', 'PERMISSION_DENIED'));
    }
    return serve().catch(next);
  });
}));

router.patch('/admin/artisans/:uid', requireAuth, asyncHandler(async (req, res) => {
  if (!isAdminUser(req.user)) throw new ApiError(403, 'Administrator access required.', 'PERMISSION_DENIED');
  const profile = await PublicProfiles.updateOwnProfile(req.params.uid, req.body || {});
  return res.json({ success: true, message: 'Public profile updated', data: { profile, ...profile } });
}));

router.get('/artisans/:slug/portfolio/:index', asyncHandler(async (req, res) => {
  const entry = await PublicProfiles.portfolioEntry(req.params.slug, req.params.index);
  if (entry.external) return res.redirect(302, entry.external);
  return serveUpload(res, entry.path, ['artisan-photos']);
}));

router.post('/artisans/:slug/book', requireAuth, asyncHandler(async (req, res) => {
  const result = await PublicProfiles.bookFromProfile(req.params.slug, req.user.uid, req.body || {});
  if (result.approval_required) {
    return res.status(202).json({
      success: true,
      message: 'This booking is over your organisation spend limit, so it needs owner/admin approval first. The artisan has not been booked yet.',
      data: result,
    });
  }
  return res.status(201).json({
    success: true,
    message: 'Booked directly with this artisan. Pay through escrow to confirm.',
    data: { job: result.job, ...result.job, match_id: result.match_id, matched: true },
  });
}));

router.get('/artisans/:slug', optionalAuth, asyncHandler(async (req, res) => {
  const { profile, redirectedFrom } = await PublicProfiles.getPublicProfile(req.params.slug);
  if (redirectedFrom) {
    res.setHeader('Location', `/api/public/artisans/${profile.slug}`);
    return res.status(301).json({
      success: true,
      message: 'This profile link has moved.',
      data: { redirect_to: `/artisan/${profile.slug}`, slug: profile.slug },
    });
  }
  // Count a view (deduped per visitor per day; owner views don't count).
  // View counting must never break the profile read.
  let views = null;
  if (req.query.preview !== '1') {
    views = await PublicProfiles.recordView(req.params.slug, {
      ip: req.ip || req.socket?.remoteAddress || '',
      userAgent: req.headers['user-agent'] || '',
      viewerUid: req.user?.uid || null,
    }).catch(() => null);
  }
  return res.json({
    success: true,
    data: { profile, ...profile, ...(views ? { view_counted: views.counted } : {}) },
  });
}));

export default router;
