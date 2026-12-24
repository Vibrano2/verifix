/** Ported from Artiva backend routes/admin.js (contract preserved). */
import express from 'express';
const router = express.Router();
import { fb } from '../db';
import { requireAdmin } from '../auth';
import { MatchingService } from '../services/matching';
import { ProformaService } from '../services/proforma';
import { ApiError, asyncHandler } from '../errors';
import { Logger } from '../logger';
import { publicArtisan, proformaView, notify } from '../helpers';
import { signFilePath, verifyFileLink } from '../fileLinks';
import { AdminAnalyticsService } from '../services/adminAnalytics';
import { PromoService } from '../services/promos';
import { WalletService } from '../services/wallet';
import * as Catalogue from '../services/catalogue';
import * as PublicProfiles from '../services/publicProfiles';
import { serveUpload } from '../upload';
import * as Materials from '../services/materials';
import * as ArtivaPro from '../services/artivaPro';

const now = () => fb.FieldValue.serverTimestamp();

/** Private files: admin Bearer token OR short-lived signed link (browser nav). */
function adminOrSignedLink(req: any, res: any, next: any) {
  if (verifyFileLink(req)) return next();
  return requireAdmin(req, res, next);
}

router.get('/artisans/:uid/id-document', adminOrSignedLink, asyncHandler(async (req, res) => {
  const privSnap = await fb.db.collection('privateArtisans').doc(req.params.uid).get();
  const priv = privSnap.exists ? privSnap.data() : {};
  return serveUpload(res, priv.idDocumentPath || priv.id_document_path, ['id-documents']);
}));

router.get('/proforma/:id/invoice', adminOrSignedLink, asyncHandler(async (req, res) => {
  const snap = await fb.db.collection('proformas').doc(req.params.id).get();
  if (!snap.exists) throw new ApiError(404, 'Proforma not found', 'PROFORMA_NOT_FOUND');
  return serveUpload(res, snap.data().invoice_document_path, ['proforma']);
}));

router.get('/materials/orders/:id/delivery-proof', adminOrSignedLink, asyncHandler(async (req, res) => {
  const snap = await fb.db.collection('materialsOrders').doc(req.params.id).get();
  if (!snap.exists) throw new ApiError(404, 'Materials order not found', 'ORDER_NOT_FOUND');
  return serveUpload(res, snap.data().deliveryProofPath, ['materials-delivery']);
}));

router.use(requireAdmin);

/** Verification queue: shape per adminService (data.artisans[].verification). */
router.get('/verification-queue', asyncHandler(async (req, res) => {
  const limit = Math.min(Math.max(Number(req.query.limit) || 100, 1), 100);
  const snap = await fb.db.collection('artisanProfiles').get();
  const pending = snap.docs
    .filter((d: any) => !(d.data().isVerified || d.data().verified) && (d.data().verificationStatus || 'pending') !== 'rejected')
    .slice(0, limit);
  const artisans = await Promise.all(pending.map(async (doc: any) => {
    const privSnap = await fb.db.collection('privateArtisans').doc(doc.id).get();
    const priv = privSnap.exists ? privSnap.data() : {};
    return {
      ...publicArtisan(doc.id, doc.data()),
      phone: priv.phone || null,
      verification: {
        nin: priv.nin || '',
        // ID documents are private; admins get a short-lived signed link.
        id_document_url: (priv.idDocumentPath || priv.id_document_path)
          ? signFilePath(`/api/admin/artisans/${doc.id}/id-document`)
          : null,
        ndpr_consent: priv.ndprConsent === true,
        bank_verified: Boolean(priv.bankDetails?.bankVerified),
      },
    };
  }));
  return res.json({ success: true, count: artisans.length, data: { artisans } });
}));

async function setVerification(uid: any, approved: any, reason: any) {
  const ref = fb.db.collection('artisanProfiles').doc(uid);
  const snap = await ref.get();
  if (!snap.exists) throw new ApiError(404, 'Artisan not found', 'ARTISAN_NOT_FOUND');
  await ref.update({
    isVerified: approved, verified: approved,
    verificationStatus: approved ? 'approved' : 'rejected',
    ...(approved ? { verifiedAt: now() } : { rejectionReason: reason || '' }),
    updatedAt: now(),
  });
  if (approved) {
    await MatchingService.recalcReputation(uid).catch(() => {});
    // Verified artisans get their public profile slug immediately
    // (public by default; they can opt out in the profile editor).
    await PublicProfiles.ensureSlug(uid).catch((err: any) => Logger.warn(`Slug generation failed for ${uid}: ${err.message}`));
  } else {
    // Losing verification drops the trust tier to Unverified immediately.
    await (await import('../services/trust')).recomputeQuietly(uid, 'verification_rejected');
  }
  await notify(uid, {
    type: approved ? 'verification_approved' : 'verification_rejected',
    dedupeState: `${approved ? 'approved' : 'rejected'}_from_${snap.data().verificationStatus || 'pending'}`,
    message: approved
      ? 'Congratulations! Your profile has been verified. You can now receive job matches.'
      : `Your verification submission was not approved${reason ? `: ${reason}` : '.'}`,
  }).catch(() => {});
  Logger.info(`Artisan ${approved ? 'approved' : 'rejected'}: ${uid}`);
  return publicArtisan(uid, { ...snap.data(), isVerified: approved, verified: approved });
}

/** Approve. (Legacy body { approved: false } still rejects; {} approves.) */
router.post('/verify/:uid', asyncHandler(async (req, res) => {
  const approved = req.body?.approved !== false;
  const artisan = await setVerification(req.params.uid, approved, req.body?.reason || '');
  return res.json({
    success: true,
    message: approved ? 'Artisan approved and verified' : 'Artisan rejected',
    data: { artisan, verified: approved },
  });
}));

router.post('/reject/:uid', asyncHandler(async (req, res) => {
  const artisan = await setVerification(req.params.uid, false, String(req.body?.reason || '').trim());
  return res.json({ success: true, message: 'Artisan rejected', data: { artisan, verified: false } });
}));

/**
 * Analytics: KPIs/series/breakdowns for ?from=&to= (inclusive Africa/Lagos
 * dates, default last 30 days, max 366) with previous-period deltas.
 * Legacy users/jobs/revenue/total_match_fees fields are kept for the
 * existing admin dashboard (revenue = fees + commission actually kept).
 */
router.get('/analytics', asyncHandler(async (req, res) => {
  const data = await AdminAnalyticsService.getAnalytics(req.query);
  return res.json({ success: true, data });
}));

/** CSV export: type=jobs|payments|payouts, same date range as analytics. */
router.get('/analytics/export.csv', asyncHandler(async (req, res) => {
  const result = await AdminAnalyticsService.exportCsv(req.query);
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${result.filename}"`);
  res.setHeader('X-Export-Truncated', String(result.truncated));
  res.setHeader('X-Export-Row-Count', String(result.rowCount));
  res.setHeader('X-Export-Total-Rows', String(result.totalRows));
  return res.send(result.csv);
}));

/** Operations queues: stuck escrows, failed executions, pending work. */
router.get('/ops', asyncHandler(async (req, res) => {
  const data = await AdminAnalyticsService.getOps(req.query);
  return res.json({ success: true, data });
}));

/** Retry a failed release/refund/dispute/proforma execution. */
router.post('/ops/retry', asyncHandler(async (req, res) => {
  const result = await AdminAnalyticsService.retryOps(req.user.uid, req.body || {});
  return res.json({ success: true, data: result });
}));

/** Promo codes: list / create / update (code immutable, limits guarded). */
router.get('/promos', asyncHandler(async (req, res) => {
  const promos = await PromoService.listPromos();
  return res.json({ success: true, count: promos.length, data: { promos } });
}));

router.post('/promos', asyncHandler(async (req, res) => {
  const promo = await PromoService.createPromo(req.body || {}, req.user.uid);
  return res.json({ success: true, message: 'Promo created', data: { promo } });
}));

router.patch('/promos/:code', asyncHandler(async (req, res) => {
  const promo = await PromoService.updatePromo(req.params.code, req.body || {}, req.user.uid);
  return res.json({ success: true, message: 'Promo updated', data: { promo } });
}));

/**
 * Grant wallet credit (reason required, audit-logged in the ledger).
 * Body: { uid, amount_kobo | amount_naira, reason, expiry_days? }
 */
router.post('/wallet/grant', asyncHandler(async (req, res) => {
  const uid = String(req.body.uid || req.body.user_id || '').trim();
  if (!uid) throw new ApiError(400, 'uid is required');
  const [userSnap, artisanSnap] = await Promise.all([
    fb.db.collection('users').doc(uid).get(),
    fb.db.collection('artisanProfiles').doc(uid).get(),
  ]);
  if (!userSnap.exists && !artisanSnap.exists) {
    throw new ApiError(404, 'User not found', 'USER_NOT_FOUND');
  }
  let amountKobo = req.body.amount_kobo ?? req.body.amountKobo;
  if (amountKobo === undefined || amountKobo === null) {
    const naira = Number(req.body.amount_naira ?? req.body.amountNaira);
    if (!Number.isFinite(naira) || naira <= 0) {
      throw new ApiError(400, 'amount_kobo (or amount_naira) must be positive');
    }
    amountKobo = Math.round(naira * 100);
  }
  const result = await WalletService.grantCredit({
    uid,
    amountKobo: Number(amountKobo),
    reason: req.body.reason,
    source: 'admin_grant',
    refType: 'admin',
    refId: req.user.uid,
    actorUid: req.user.uid,
    expiryDays: req.body.expiry_days ?? req.body.expiryDays ?? null,
    idempotencyKey: req.body.idempotency_key || req.body.idempotencyKey || null,
  });
  Logger.info(`Admin ${req.user.uid} granted ${amountKobo} kobo wallet credit to ${uid}`);
  return res.json({
    success: true,
    message: 'Wallet credit granted',
    data: {
      uid,
      amount_kobo: result.amount_kobo,
      amount_naira: result.amount_naira,
      expires_at: result.expires_at,
      already_credited: result.alreadyCredited,
    },
  });
}));

/**
 * Fixed-price catalogue: admin CRUD (slug immutable), reorder, and seeding
 * example drafts (always inactive — owner reviews price/scope, then activates).
 */
router.get('/catalogue', asyncHandler(async (req, res) => {
  const { services, total } = await Catalogue.listServices({
    admin: true,
    trade: req.query.trade, category: req.query.category, city: req.query.city,
    search: req.query.search || req.query.q, sort: req.query.sort,
    limit: req.query.limit || 100, offset: req.query.offset,
  });
  return res.json({ success: true, count: services.length, total, data: { services } });
}));

router.post('/catalogue/seed-examples', asyncHandler(async (req, res) => {
  const result = await Catalogue.seedExamples(req.user.uid);
  return res.json({
    success: true,
    message: result.created.length
      ? `${result.created.length} example service draft(s) created inactive. Review each price and scope, then activate.`
      : 'Example drafts already exist; nothing was overwritten.',
    data: result,
  });
}));

router.post('/catalogue/reorder', asyncHandler(async (req, res) => {
  const { services, total } = await Catalogue.reorderServices(req.body?.order, req.user.uid);
  return res.json({ success: true, message: 'Catalogue order updated', count: services.length, total, data: { services } });
}));

router.post('/catalogue', asyncHandler(async (req, res) => {
  const service = await Catalogue.createService(req.body || {}, req.user.uid);
  return res.status(201).json({
    success: true,
    message: service.active ? 'Catalogue service created and live' : 'Catalogue service created as an inactive draft',
    data: { service },
  });
}));

router.patch('/catalogue/:id', asyncHandler(async (req, res) => {
  const service = await Catalogue.updateService(req.params.id, req.body || {}, req.user.uid);
  return res.json({ success: true, message: 'Catalogue service updated', data: { service } });
}));

router.delete('/catalogue/:id', asyncHandler(async (req, res) => {
  const result = await Catalogue.deleteService(req.params.id);
  return res.json({
    success: true,
    message: 'Catalogue service deleted. Existing bookings keep their frozen price snapshot.',
    data: result,
  });
}));

/**
 * Trust tiers + badges (docs/TRUST_TIERS.md): distribution, artisan list,
 * near-promotion / near-demotion lists, background-check attestation and
 * manual tier override (reason + expiry, audit-logged, internal detail).
 */
import * as Trust from '../services/trust';

router.get('/trust', asyncHandler(async (req, res) => {
  const data = await Trust.adminOverview(req.query);
  return res.json({ success: true, data });
}));

router.get('/trust/:uid', asyncHandler(async (req, res) => {
  const data = await Trust.adminDetail(req.params.uid);
  return res.json({ success: true, data });
}));

router.post('/trust/:uid/recompute', asyncHandler(async (req, res) => {
  const trust = await Trust.recompute(req.params.uid, { reason: 'admin_recompute' });
  return res.json({ success: true, message: 'Trust tier recomputed', data: { trust } });
}));

router.post('/trust/:uid/background-check', asyncHandler(async (req, res) => {
  const result = await Trust.grantBackgroundCheck(req.params.uid, req.body || {}, req.user.uid);
  return res.json({
    success: true,
    message: 'Background check attestation recorded by admin',
    data: result,
  });
}));

router.post('/trust/:uid/background-check/revoke', asyncHandler(async (req, res) => {
  const result = await Trust.revokeBackgroundCheck(req.params.uid, req.body || {}, req.user.uid);
  return res.json({ success: true, message: 'Background check attestation revoked', data: result });
}));

router.post('/trust/:uid/tier-override', asyncHandler(async (req, res) => {
  const result = await Trust.setTierOverride(req.params.uid, req.body || {}, req.user.uid);
  return res.json({ success: true, message: 'Tier override set', data: result });
}));

router.delete('/trust/:uid/tier-override', asyncHandler(async (req, res) => {
  const result = await Trust.clearTierOverride(req.params.uid, req.body || {}, req.user.uid);
  return res.json({ success: true, message: 'Tier override cleared', data: result });
}));

/** No-response flags: data is the artisan array (adminService accepts that shape). */
router.get('/flags', asyncHandler(async (req, res) => {
  const snap = await fb.db.collection('artisanProfiles').where('no_response_flags', '>', 0).get();
  const flags = snap.docs.map((d: any) => publicArtisan(d.id, d.data()));
  return res.json({ success: true, count: flags.length, data: flags });
}));

router.get('/proforma-queue', asyncHandler(async (req, res) => {
  const snap = await fb.db.collection('proformas').where('status', 'in', ['pending', 'processing']).get();
  const queue = snap.docs.map((d: any) => proformaView(d.id, d.data(), { admin: true }));
  return res.json({ success: true, count: queue.length, data: { queue } });
}));

router.post('/proforma/:id/approve', asyncHandler(async (req, res) => {
  const result = await ProformaService.approve(req.params.id, {
    supplierRecipientCode: req.body.supplier_recipient_code || req.body.supplierRecipientCode || '',
    notes: req.body.notes || '',
    adminUid: req.user.uid,
  });
  return res.json({ success: true, message: 'Proforma approved and payout initiated', data: result });
}));

router.post('/proforma/:id/reject', asyncHandler(async (req, res) => {
  const result = await ProformaService.reject(req.params.id, String(req.body.reason || '').trim());
  return res.json({ success: true, message: 'Proforma rejected', data: result });
}));

/**
 * Safety queue: SOS incidents + user reports, oldest first, with
 * acknowledge/resolve (notes required to resolve) and a suspend shortcut.
 * Every action is audit-logged (safetyAuditLog). Artiva alerts admins and
 * emergency contacts only — no police/emergency-services integration.
 */
import * as Safety from '../services/safety';

router.get('/safety', asyncHandler(async (req, res) => {
  const data = await Safety.adminSafetyQueue();
  return res.json({ success: true, data });
}));

router.post('/safety/incidents/:id/acknowledge', asyncHandler(async (req, res) => {
  const incident = await Safety.adminUpdateIncident(req.user.uid, req.params.id, 'acknowledge', req.body || {});
  return res.json({ success: true, message: 'Incident acknowledged', data: { incident } });
}));

router.post('/safety/incidents/:id/resolve', asyncHandler(async (req, res) => {
  const incident = await Safety.adminUpdateIncident(req.user.uid, req.params.id, 'resolve', req.body || {});
  return res.json({ success: true, message: 'Incident resolved', data: { incident } });
}));

router.post('/safety/reports/:id/acknowledge', asyncHandler(async (req, res) => {
  const report = await Safety.adminUpdateReport(req.user.uid, req.params.id, 'acknowledge', req.body || {});
  return res.json({ success: true, message: 'Report acknowledged', data: { report } });
}));

router.post('/safety/reports/:id/resolve', asyncHandler(async (req, res) => {
  const report = await Safety.adminUpdateReport(req.user.uid, req.params.id, 'resolve', req.body || {});
  return res.json({ success: true, message: 'Report resolved', data: { report } });
}));

router.post('/safety/users/:uid/suspend', asyncHandler(async (req, res) => {
  const result = await Safety.adminSuspendUser(req.user.uid, req.params.uid, req.body || {});
  return res.json({ success: true, message: 'User suspended', data: result });
}));

router.post('/safety/users/:uid/unsuspend', asyncHandler(async (req, res) => {
  const result = await Safety.adminUnsuspendUser(req.user.uid, req.params.uid, req.body || {});
  return res.json({ success: true, message: 'User unsuspended', data: result });
}));

/**
 * Artiva Pro subscriptions (docs/ARTIVA_PRO.md): list with lifecycle
 * counts, comped grant and revoke — both require a reason and are
 * audit-logged (proAuditLog). Revoke/expiry never deletes artisan data.
 */
router.get('/pro-subscriptions', asyncHandler(async (req, res) => {
  const data = await ArtivaPro.adminList(req.query);
  return res.json({ success: true, count: data.subscriptions.length, data });
}));

router.post('/pro-subscriptions/:uid/grant', asyncHandler(async (req, res) => {
  const result = await ArtivaPro.adminGrant(req.user.uid, req.params.uid, req.body || {});
  return res.json({ success: true, message: 'Artiva Pro granted (comped).', data: result });
}));

router.post('/pro-subscriptions/:uid/revoke', asyncHandler(async (req, res) => {
  const result = await ArtivaPro.adminRevoke(req.user.uid, req.params.uid, req.body || {});
  return res.json({ success: true, message: 'Artiva Pro revoked; artisan is back on Free.', data: result });
}));

/**
 * Materials + supplier orders (docs/MATERIALS.md): supplier/item catalogue
 * CRUD (contact details private, admin only), inactive example seed, order
 * fulfilment (admin contacts the supplier manually — no integration),
 * manual payout recording (never an automatic payment), admin-decided
 * partial refunds, and materials analytics.
 */
router.get('/materials/suppliers', asyncHandler(async (req, res) => {
  const { suppliers, total } = await Materials.listSuppliers({
    admin: true, city: req.query.city,
    search: req.query.search || req.query.q,
    limit: req.query.limit || 100, offset: req.query.offset,
  });
  return res.json({ success: true, count: suppliers.length, total, data: { suppliers } });
}));

router.post('/materials/suppliers', asyncHandler(async (req, res) => {
  const supplier = await Materials.createSupplier(req.body || {}, req.user.uid);
  return res.status(201).json({
    success: true,
    message: supplier.active ? 'Supplier created and live' : 'Supplier created as an inactive draft',
    data: { supplier },
  });
}));

router.patch('/materials/suppliers/:id', asyncHandler(async (req, res) => {
  const supplier = await Materials.updateSupplier(req.params.id, req.body || {}, req.user.uid);
  return res.json({ success: true, message: 'Supplier updated', data: { supplier } });
}));

router.delete('/materials/suppliers/:id', asyncHandler(async (req, res) => {
  const result = await Materials.deleteSupplier(req.params.id);
  return res.json({ success: true, message: 'Supplier deleted.', data: result });
}));

router.get('/materials/items', asyncHandler(async (req, res) => {
  const { items, total } = await Materials.listItems({
    admin: true,
    search: req.query.search || req.query.q,
    category: req.query.category, trade: req.query.trade,
    supplierId: req.query.supplier_id || req.query.supplierId,
    city: req.query.city,
    stockStatus: req.query.stock_status || req.query.stockStatus,
    sort: req.query.sort,
    limit: req.query.limit || 100, offset: req.query.offset,
  });
  return res.json({ success: true, count: items.length, total, data: { items } });
}));

router.post('/materials/items', asyncHandler(async (req, res) => {
  const item = await Materials.createItem(req.body || {}, req.user.uid);
  return res.status(201).json({
    success: true,
    message: item.active ? 'Material item created and live' : 'Material item created as an inactive draft',
    data: { item },
  });
}));

router.patch('/materials/items/:id', asyncHandler(async (req, res) => {
  const item = await Materials.updateItem(req.params.id, req.body || {}, req.user.uid);
  return res.json({ success: true, message: 'Material item updated', data: { item } });
}));

router.delete('/materials/items/:id', asyncHandler(async (req, res) => {
  const result = await Materials.deleteItem(req.params.id);
  return res.json({
    success: true,
    message: 'Material item deleted. Existing orders keep their frozen price snapshot.',
    data: result,
  });
}));

router.post('/materials/seed-examples', asyncHandler(async (req, res) => {
  const result = await Materials.seedExamples(req.user.uid);
  return res.json({
    success: true,
    message: result.created.length
      ? `${result.created.length} example draft(s) created inactive. Add real supplier contact details, review prices, then activate.`
      : 'Example drafts already exist; nothing was overwritten.',
    data: result,
  });
}));

router.get('/materials/orders', asyncHandler(async (req, res) => {
  const { orders, total } = await Materials.adminListOrders({
    status: req.query.status,
    search: req.query.search || req.query.q,
    limit: req.query.limit, offset: req.query.offset,
  });
  return res.json({ success: true, count: orders.length, total, data: { orders } });
}));

router.get('/materials/orders/:id', asyncHandler(async (req, res) => {
  const order = await Materials.adminGetOrder(req.params.id);
  return res.json({ success: true, data: { order } });
}));

router.post('/materials/orders/:id/advance', asyncHandler(async (req, res) => {
  const order = await Materials.advanceOrder(req.params.id, req.user.uid, req.body || {});
  return res.json({ success: true, message: `Materials order moved to ${order.status}.`, data: { order } });
}));

router.post('/materials/orders/:id/confirm-delivery', asyncHandler(async (req, res) => {
  const order = await Materials.confirmDelivery(req.params.id, req.user.uid, true, req.body || {});
  return res.json({ success: true, message: 'Materials delivery confirmed.', data: { order } });
}));

router.post('/materials/orders/:id/payouts', asyncHandler(async (req, res) => {
  const result = await Materials.recordPayout(req.params.id, req.user.uid, req.body || {});
  return res.json({
    success: true,
    message: (result as any).already_recorded
      ? 'That manual payout was already recorded; nothing was recorded twice.'
      : 'Manual payout recorded. This records a transfer you made outside Artiva — no automatic payment was sent.',
    data: result,
  });
}));

router.post('/materials/orders/:id/cancel', asyncHandler(async (req, res) => {
  const order = await Materials.cancelOrder(
    req.params.id, { uid: req.user.uid, isAdmin: true }, req.body || {},
  );
  return res.json({ success: true, message: 'Materials order cancelled.', data: { order } });
}));

router.get('/materials/analytics', asyncHandler(async (req, res) => {
  const range = AdminAnalyticsService.parseRange(req.query);
  const data = await Materials.getAnalyticsSummary({ start: range.start, end: range.end });
  return res.json({
    success: true,
    data: {
      range: { from: range.from, to: range.to, timezone: 'Africa/Lagos' },
      ...data,
    },
  });
}));

export default router;
