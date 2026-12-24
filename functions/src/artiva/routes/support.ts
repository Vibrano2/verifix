/** Ported from Artiva backend routes/support.js (+ admin sections of routes/admin.js). */
import express from 'express';
import { NextFunction, Response } from 'express';
import { requireAuth, optionalAuth, requireAdmin } from '../auth';
import { shareLinkLimiter } from '../security';
import { asyncHandler } from '../errors';
import * as Support from '../services/support';

/**
 * Support tickets (mount at /api/support) + help centre (/api/help).
 * - POST   /api/support/tickets            guest or signed-in creation
 * - GET    /api/support/tickets            own tickets (signed-in)
 * - GET    /api/support/tickets/:id        own thread
 * - POST   /api/support/tickets/:id/reply|close|reopen
 * - GET    /api/support/guest/:token       guest thread via signed link
 * - POST   /api/support/guest/:token/reply|close|reopen
 * - GET    /api/help/articles?search&category&lang   public, published
 * - GET    /api/help/articles/:slug?lang             public detail
 * - GET    /api/help/categories                      public categories
 *
 * Admin queue + article manager: supportAdminRouter (mount at /api/admin,
 * or merge into routes/admin.ts) —
 * - GET    /api/admin/support?status&priority&category&assigned&search&limit
 * - GET    /api/admin/support/:id
 * - POST   /api/admin/support/:id/reply|note
 * - PATCH  /api/admin/support/:id
 * - GET|POST /api/admin/help/articles, POST /api/admin/help/seed
 * - PATCH|DELETE /api/admin/help/articles/:slug
 */

/**
 * Ticket-creation limiter, ported from Artiva middleware/security
 * (supportGuestLimiter: 30/hour per IP+uid-or-guest). Defined locally
 * because ../security does not export it yet; move there on integration.
 * The service also throttles per guest contact/IP hash and per user, and
 * rejects honeypot submissions. In-memory per instance, like ../security.
 */
const supportBuckets = new Map<string, { count: number; resetAt: number }>();
function supportGuestLimiter(req: any, res: Response, next: NextFunction): void {
  const now = Date.now();
  const ip = req.ip || req.socket?.remoteAddress || 'unknown';
  const key = `${ip}:${req.user?.uid || 'guest'}`;
  let bucket = supportBuckets.get(key);
  if (!bucket || now > bucket.resetAt) {
    bucket = { count: 0, resetAt: now + 60 * 60 * 1000 };
    supportBuckets.set(key, bucket);
    if (supportBuckets.size > 10000) {
      for (const [k, v] of supportBuckets) if (now > v.resetAt) supportBuckets.delete(k);
    }
  }
  bucket.count += 1;
  if (bucket.count > 30) {
    const message = 'Too many support tickets, please try again later.';
    res.status(429).json({ success: false, status: 429, error: message, message, code: 'TICKET_RATE_LIMITED' });
    return;
  }
  next();
}

const supportRouter = express.Router();

supportRouter.post('/tickets', optionalAuth, supportGuestLimiter, asyncHandler(async (req: any, res: any) => {
  const result = await Support.createTicket({
    uid: req.user?.uid || null,
    body: req.body || {},
    ip: req.ip,
  });
  return res.status(201).json({
    success: true,
    message: `Support ticket ${result.ticket.reference} created. Keep your reference code.`,
    data: result,
  });
}));

supportRouter.get('/tickets', requireAuth, asyncHandler(async (req: any, res: any) => {
  const tickets = await Support.listUserTickets(req.user.uid, { status: req.query.status || null });
  return res.json({ success: true, count: tickets.length, data: { tickets } });
}));

supportRouter.get('/tickets/:id', requireAuth, asyncHandler(async (req: any, res: any) => {
  const data = await Support.getUserTicket(req.params.id, req.user.uid);
  return res.json({ success: true, data });
}));

supportRouter.post('/tickets/:id/reply', requireAuth, asyncHandler(async (req: any, res: any) => {
  const data = await Support.replyAsUser(req.params.id, req.user.uid, req.body || {});
  return res.json({ success: true, message: 'Reply sent to support.', data });
}));

supportRouter.post('/tickets/:id/close', requireAuth, asyncHandler(async (req: any, res: any) => {
  const data = await Support.closeAsUser(req.params.id, req.user.uid);
  return res.json({ success: true, message: 'Ticket closed. You can reopen it if you need more help.', data });
}));

supportRouter.post('/tickets/:id/reopen', requireAuth, asyncHandler(async (req: any, res: any) => {
  const data = await Support.reopenAsUser(req.params.id, req.user.uid);
  return res.json({ success: true, message: 'Ticket reopened.', data });
}));

/* Guest signed-link access (token is the only credential for that ticket). */
supportRouter.get('/guest/:token', shareLinkLimiter, asyncHandler(async (req: any, res: any) => {
  const data = await Support.getGuestTicket(req.params.token);
  return res.json({ success: true, data });
}));

supportRouter.post('/guest/:token/reply', shareLinkLimiter, asyncHandler(async (req: any, res: any) => {
  const data = await Support.replyAsGuest(req.params.token, req.body || {});
  return res.json({ success: true, message: 'Reply sent to support.', data });
}));

supportRouter.post('/guest/:token/close', shareLinkLimiter, asyncHandler(async (req: any, res: any) => {
  const data = await Support.closeAsGuest(req.params.token);
  return res.json({ success: true, message: 'Ticket closed. You can reopen it if you need more help.', data });
}));

supportRouter.post('/guest/:token/reopen', shareLinkLimiter, asyncHandler(async (req: any, res: any) => {
  const data = await Support.reopenAsGuest(req.params.token);
  return res.json({ success: true, message: 'Ticket reopened.', data });
}));

const helpRouter = express.Router();

helpRouter.get('/categories', asyncHandler(async (req: any, res: any) => {
  const categories = await Support.listCategories({ lang: req.query.lang || 'en' });
  return res.json({ success: true, count: categories.length, data: { categories } });
}));

helpRouter.get('/articles', asyncHandler(async (req: any, res: any) => {
  const articles = await Support.listArticles({
    search: req.query.search || req.query.q || null,
    category: req.query.category || null,
    lang: req.query.lang || 'en',
  });
  return res.json({ success: true, count: articles.length, data: { articles } });
}));

helpRouter.get('/articles/:slug', asyncHandler(async (req: any, res: any) => {
  const article = await Support.getArticle(req.params.slug, { lang: req.query.lang || 'en' });
  return res.json({ success: true, data: { article } });
}));

/**
 * Admin queue + help-centre article manager (Artiva routes/admin.js).
 * Queue is oldest-first; internal notes are admin-only and never shown
 * to the requester. Every action is audit-logged (supportAuditLog).
 * Mount at /api/admin (paths below are relative to that mount).
 */
const supportAdminRouter = express.Router();
supportAdminRouter.use(requireAdmin);

supportAdminRouter.get('/support', asyncHandler(async (req: any, res: any) => {
  const data = await Support.adminQueue({
    status: req.query.status || null,
    priority: req.query.priority || null,
    category: req.query.category || null,
    assigned: req.query.assigned || null,
    search: req.query.search || req.query.q || null,
    limit: req.query.limit,
  });
  return res.json({ success: true, count: data.tickets.length, data });
}));

supportAdminRouter.get('/support/:id', asyncHandler(async (req: any, res: any) => {
  const data = await Support.adminGetTicket(req.params.id);
  return res.json({ success: true, data });
}));

supportAdminRouter.post('/support/:id/reply', asyncHandler(async (req: any, res: any) => {
  const data = await Support.adminReply(req.user.uid, req.params.id, req.body || {});
  return res.json({ success: true, message: 'Reply sent to the requester.', data });
}));

supportAdminRouter.post('/support/:id/note', asyncHandler(async (req: any, res: any) => {
  const data = await Support.adminNote(req.user.uid, req.params.id, req.body || {});
  return res.json({ success: true, message: 'Internal note added (admins only).', data });
}));

supportAdminRouter.patch('/support/:id', asyncHandler(async (req: any, res: any) => {
  const data = await Support.adminUpdate(req.user.uid, req.params.id, req.body || {});
  return res.json({ success: true, message: 'Ticket updated.', data });
}));

supportAdminRouter.get('/help/articles', asyncHandler(async (req: any, res: any) => {
  const articles = await Support.listArticles({
    search: req.query.search || req.query.q || null,
    category: req.query.category || null,
    admin: true,
  });
  return res.json({ success: true, count: articles.length, data: { articles } });
}));

supportAdminRouter.post('/help/seed', asyncHandler(async (req: any, res: any) => {
  const result = await Support.seedArticles(req.user.uid);
  return res.json({
    success: true,
    message: result.created.length
      ? `${result.created.length} help article(s) seeded and published. Existing articles were not overwritten.`
      : 'Seed articles already exist; nothing was overwritten.',
    data: result,
  });
}));

supportAdminRouter.post('/help/articles', asyncHandler(async (req: any, res: any) => {
  const article = await Support.createArticle(req.user.uid, req.body || {});
  return res.status(201).json({
    success: true,
    message: article.published ? 'Help article created and published.' : 'Help article created as a draft.',
    data: { article },
  });
}));

supportAdminRouter.patch('/help/articles/:slug', asyncHandler(async (req: any, res: any) => {
  const article = await Support.updateArticle(req.user.uid, req.params.slug, req.body || {});
  return res.json({ success: true, message: 'Help article updated.', data: { article } });
}));

supportAdminRouter.delete('/help/articles/:slug', asyncHandler(async (req: any, res: any) => {
  const result = await Support.deleteArticle(req.params.slug);
  return res.json({ success: true, message: 'Help article deleted.', data: result });
}));

export { supportRouter, helpRouter, supportAdminRouter, supportGuestLimiter };
export default supportRouter;
