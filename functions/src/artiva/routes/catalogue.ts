/** Ported from Artiva backend routes/catalogue.js (contract preserved). */
import express from 'express';
import { requireAuth, optionalAuth } from '../auth';
import { asyncHandler } from '../errors';
import { isAdminUser } from '../helpers';
import * as Catalogue from '../services/catalogue';

/**
 * Fixed-price catalogue routes (mounted at /api/catalogue):
 * - GET    /                  public browse (active only; ?trade&category&city&search&sort)
 * - GET    /:slug             public service detail (active only unless admin)
 * - POST   /:id/book          client books at the frozen catalogue price
 * - GET    /inbox             artisan invitations (own only)
 * - GET/PATCH /preferences    artisan catalogue opt-in + per-service opt-outs
 * - POST   /jobs/:id/accept   artisan first-accept (transactional)
 * - POST   /jobs/:id/decline  artisan declines an invitation
 * - POST   /jobs/:id/close    client cancels or converts to open matching
 * Admin CRUD lives under /api/admin/catalogue (see routes/admin.js).
 */

const router = express.Router();

router.get('/', optionalAuth, asyncHandler(async (req, res) => {
  const admin = isAdminUser(req.user) && req.query.include_inactive === 'true';
  const { services, total } = await Catalogue.listServices({
    admin,
    trade: req.query.trade,
    category: req.query.category,
    city: req.query.city,
    search: req.query.search || req.query.q,
    sort: req.query.sort,
    limit: req.query.limit,
    offset: req.query.offset,
  });
  return res.json({ success: true, count: services.length, total, data: { services } });
}));

// Defined before /:slug so "inbox"/"preferences" are never treated as slugs.
router.get('/inbox', requireAuth, asyncHandler(async (req, res) => {
  const invitations = await Catalogue.inbox(req.user.uid);
  return res.json({ success: true, count: invitations.length, data: { invitations } });
}));

router.get('/preferences', requireAuth, asyncHandler(async (req, res) => {
  const preferences = await Catalogue.getPreferences(req.user.uid);
  return res.json({ success: true, data: { preferences } });
}));

router.patch('/preferences', requireAuth, asyncHandler(async (req, res) => {
  const preferences = await Catalogue.updatePreferences(req.user.uid, req.body || {});
  return res.json({
    success: true,
    message: preferences.opt_in
      ? 'You will now receive fixed-price catalogue bookings in your trade.'
      : 'Catalogue bookings are off. You will not receive new fixed-price invitations.',
    data: { preferences },
  });
}));

router.post('/jobs/:id/accept', requireAuth, asyncHandler(async (req, res) => {
  const data = await Catalogue.acceptBooking(req.params.id, req.user.uid);
  return res.json({
    success: true,
    message: 'Booking accepted at the fixed catalogue price. The client pays through escrow to confirm.',
    data,
  });
}));

router.post('/jobs/:id/decline', requireAuth, asyncHandler(async (req, res) => {
  const data = await Catalogue.declineBooking(req.params.id, req.user.uid);
  return res.json({ success: true, message: 'Invitation declined', data });
}));

router.post('/jobs/:id/close', requireAuth, asyncHandler(async (req, res) => {
  const action = String(req.body?.action || '').trim().toLowerCase();
  const job = await Catalogue.closeBooking(req.params.id, req.user.uid, action);
  return res.json({
    success: true,
    message: action === 'cancel'
      ? 'Catalogue booking cancelled. No payment was taken.'
      : 'Converted to an open job. The catalogue price is now your target budget.',
    data: { job, ...job },
  });
}));

router.get('/:slug', optionalAuth, asyncHandler(async (req, res) => {
  const { id, service } = await Catalogue.loadService(req.params.slug);
  if (service.active !== true && !isAdminUser(req.user)) {
    return res.status(404).json({
      success: false, status: 404,
      error: 'Catalogue service not found', message: 'Catalogue service not found',
      code: 'SERVICE_NOT_FOUND',
    });
  }
  const view = Catalogue.serviceView(id, service, { admin: isAdminUser(req.user) });
  return res.json({ success: true, data: { service: view } });
}));

router.post('/:id/book', requireAuth, asyncHandler(async (req, res) => {
  const result = await Catalogue.bookService(req.params.id, req.user.uid, {
    ...(req.body || {}), catalogue_service_id: req.params.id,
  });
  if (result.approval_required) {
    return res.status(202).json({
      success: true,
      message: 'This booking is over your organisation spend limit, so it needs owner/admin approval first. No job has been created and no artisan invited yet.',
      data: result,
    });
  }
  return res.status(201).json({
    success: true,
    message: result.invited_count > 0
      ? `Booked at the fixed price. ${result.invited_count} artisan${result.invited_count === 1 ? '' : 's'} invited — the first to accept gets the job. No payment is taken until you confirm through escrow.`
      : 'Booked at the fixed price, but no eligible artisan is available to invite right now. If nobody accepts in time you can convert this to an open job — no payment has been taken.',
    data: result,
  });
}));

export default router;
