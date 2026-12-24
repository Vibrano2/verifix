import express from 'express';
import { requireAuth, optionalAuth } from '../auth';
import { uploadImage, removeUpload } from '../upload';
import { asyncHandler } from '../errors';
import { isAdminUser } from '../helpers';
import * as Materials from '../services/materials';

/**
 * Materials + supplier orders (mounted at /api/materials; docs/MATERIALS.md):
 * - GET    /items                 public/artisan browse (active item+supplier)
 * - GET    /suppliers             active suppliers (no private contact details)
 * - GET    /items/:id             active item detail (inactive: admin only)
 * - POST   /orders                assigned artisan builds an order on a funded job
 * - GET    /orders                own orders (client or artisan)
 * - GET    /orders/job/:jobId     orders on a job (participants/admin)
 * - GET    /orders/:id            order detail (participants/admin)
 * - POST   /orders/:id/approve-pay  client approves + pays (wallet/cash, no promo)
 * - POST   /orders/:id/reject     client rejects before payment
 * - POST   /orders/:id/cancel     cancel/refund per rules (admin partial via /api/admin)
 * - POST   /orders/:id/confirm-delivery  client confirm, or code/photo proof
 * - POST   /orders/:id/delivery-proof    upload delivery photo (participant)
 * - GET    /payments/:reference/verify   verify materials checkout
 * Admin catalogue/fulfilment/payouts live under /api/admin/materials.
 */

/** Ported from Artiva backend routes/materials.js (contract preserved). */
const router = express.Router();

router.get('/items', optionalAuth, asyncHandler(async (req, res) => {
  const { items, total } = await Materials.listItems({
    search: req.query.search || req.query.q,
    category: req.query.category,
    trade: req.query.trade,
    supplierId: req.query.supplier_id || req.query.supplierId,
    city: req.query.city,
    stockStatus: req.query.stock_status || req.query.stockStatus,
    sort: req.query.sort,
    limit: req.query.limit,
    offset: req.query.offset,
  });
  return res.json({ success: true, count: items.length, total, data: { items } });
}));

router.get('/suppliers', optionalAuth, asyncHandler(async (req, res) => {
  const { suppliers, total } = await Materials.listSuppliers({
    city: req.query.city,
    search: req.query.search || req.query.q,
    limit: req.query.limit,
    offset: req.query.offset,
  });
  return res.json({ success: true, count: suppliers.length, total, data: { suppliers } });
}));

router.get('/items/:id', optionalAuth, asyncHandler(async (req, res) => {
  const item = await Materials.getItem(req.params.id, { admin: isAdminUser(req.user) });
  return res.json({ success: true, data: { item } });
}));

router.post('/orders', requireAuth, asyncHandler(async (req, res) => {
  const order = await Materials.createOrder(req.user.uid, req.body || {});
  return res.status(201).json({
    success: true,
    message: 'Materials order created. The client must approve and pay into the separate materials escrow before fulfilment starts.',
    data: { order },
  });
}));

router.get('/orders', requireAuth, asyncHandler(async (req, res) => {
  const { orders, total } = await Materials.listOrdersForUser(req.user.uid, {
    jobId: req.query.job_id || req.query.jobId,
    status: req.query.status,
    limit: req.query.limit,
    offset: req.query.offset,
  });
  return res.json({ success: true, count: orders.length, total, data: { orders } });
}));

router.get('/orders/job/:jobId', requireAuth, asyncHandler(async (req, res) => {
  const orders = await Materials.listOrdersForJob(
    req.params.jobId, req.user.uid, isAdminUser(req.user),
  );
  return res.json({ success: true, count: orders.length, data: { orders } });
}));

router.get('/orders/:id', requireAuth, asyncHandler(async (req, res) => {
  const order = await Materials.getOrder(req.params.id, req.user.uid, isAdminUser(req.user));
  return res.json({ success: true, data: { order } });
}));

router.post('/orders/:id/approve-pay', requireAuth, asyncHandler(async (req, res) => {
  const result = await Materials.approveAndPay(req.params.id, req.user.uid, req.body || {});
  return res.json({
    success: true,
    message: result.funded
      ? 'Materials order approved and paid from wallet into the separate materials escrow.'
      : 'Materials order approved. Complete the Paystack checkout to fund the separate materials escrow.',
    authorization_url: result.authorization_url,
    access_code: result.access_code,
    reference: result.reference,
    funded: result.funded,
    data: result,
  });
}));

router.post('/orders/:id/reject', requireAuth, asyncHandler(async (req, res) => {
  const order = await Materials.rejectOrder(req.params.id, req.user.uid, req.body || {});
  return res.json({ success: true, message: 'Materials order rejected. No money was taken.', data: { order } });
}));

router.post('/orders/:id/cancel', requireAuth, asyncHandler(async (req, res) => {
  const order = await Materials.cancelOrder(
    req.params.id,
    { uid: req.user.uid, isAdmin: isAdminUser(req.user) },
    req.body || {},
  );
  return res.json({ success: true, message: 'Materials order cancelled.', data: { order } });
}));

router.post('/orders/:id/confirm-delivery', requireAuth, asyncHandler(async (req, res) => {
  const order = await Materials.confirmDelivery(
    req.params.id, req.user.uid, isAdminUser(req.user), req.body || {},
  );
  return res.json({ success: true, message: 'Materials delivery confirmed.', data: { order } });
}));

router.post(
  '/orders/:id/delivery-proof',
  requireAuth,
  uploadImage('materials-delivery'),
  asyncHandler(async (req, res) => {
    try {
      const order = await Materials.recordDeliveryProof(
        req.params.id, req.user.uid, isAdminUser(req.user), req.uploadPath,
      );
      return res.status(201).json({
        success: true,
        message: 'Delivery photo uploaded.',
        data: { order, path: req.uploadPath },
      });
    } catch (err) {
      removeUpload(req.uploadPath);
      throw err;
    }
  }),
);

router.get('/payments/:reference/verify', requireAuth, asyncHandler(async (req, res) => {
  const data = await Materials.verifyPayment(
    req.params.reference, req.user.uid, isAdminUser(req.user),
  );
  return res.json({ success: true, message: 'Materials payment verified', data });
}));

export default router;
