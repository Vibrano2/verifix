/** Ported from Artiva backend routes/quotes.js (contract preserved). */
import express from 'express';
import { requireAuth } from '../auth';
import { quoteLimiter } from '../security';
import { ApiError, asyncHandler } from '../errors';
import { jobView, isAdminUser } from '../helpers';
import * as Quotes from '../services/quotes';

/**
 * Multi-quote routes. Two routers:
 * - jobQuotesRouter mounted at /api/jobs  (/:id/quotes...)
 * - quotesRouter    mounted at /api/quotes (/inbox)
 * Quotes are sealed: only the job owner (or admin) lists all quotes; an
 * artisan only ever sees their own.
 */

const jobQuotesRouter = express.Router();
const quotesRouter = express.Router();

function assertOwner(job: any, user: any) {
  if (job.clientId !== user.uid) {
    throw new ApiError(403, 'Only the client who posted this job can do that.', 'PERMISSION_DENIED');
  }
}

/** Client invites more favorites into an open round. */
jobQuotesRouter.post('/:id/quotes/invite', requireAuth, asyncHandler(async (req, res) => {
  const { job } = await Quotes.loadJob(req.params.id);
  assertOwner(job, req.user);
  Quotes.assertRoundOpen(job);
  const result = await Quotes.inviteMore(req.params.id, job, req.body?.artisan_ids ?? req.body?.artisanIds);
  return res.json({ success: true, data: result, ...result });
}));

/** Artisan submits a quote (create only; PATCH /mine edits). */
jobQuotesRouter.post('/:id/quotes', requireAuth, quoteLimiter, asyncHandler(async (req, res) => {
  const { job } = await Quotes.loadJob(req.params.id);
  const quote = await Quotes.submitQuote(req.params.id, job, req.user.uid, req.body || {});
  return res.status(201).json({ success: true, data: { quote } });
}));

/** Client owner / admin: all quotes. Artisans and other clients: 403 sealed. */
jobQuotesRouter.get('/:id/quotes', requireAuth, asyncHandler(async (req, res) => {
  const { job } = await Quotes.loadJob(req.params.id);
  if (job.clientId !== req.user.uid && !isAdminUser(req.user)) {
    throw new ApiError(403, 'Quotes are sealed: only the client who posted this job can view them.', 'PERMISSION_DENIED');
  }
  const data = await Quotes.listQuotesForClient(req.params.id, job);
  return res.json({ success: true, count: data.quotes.length, data });
}));

/** Artisan's own quote (or null) + invite state. */
jobQuotesRouter.get('/:id/quotes/mine', requireAuth, asyncHandler(async (req, res) => {
  await Quotes.loadJob(req.params.id);
  const data = await Quotes.myQuote(req.params.id, req.user.uid);
  return res.json({ success: true, data });
}));

jobQuotesRouter.patch('/:id/quotes/mine', requireAuth, quoteLimiter, asyncHandler(async (req, res) => {
  const { job } = await Quotes.loadJob(req.params.id);
  const quote = await Quotes.editQuote(req.params.id, job, req.user.uid, req.body || {});
  return res.json({ success: true, data: { quote } });
}));

jobQuotesRouter.delete('/:id/quotes/mine', requireAuth, asyncHandler(async (req, res) => {
  const { job } = await Quotes.loadJob(req.params.id);
  const quote = await Quotes.withdrawQuote(req.params.id, job, req.user.uid);
  return res.json({ success: true, message: 'Quote withdrawn', data: { quote } });
}));

/** Client accepts one quote: single winner, job matched at quoted price. */
jobQuotesRouter.post('/:id/quotes/:quoteId/accept', requireAuth, asyncHandler(async (req, res) => {
  const data = await Quotes.acceptQuote(req.params.id, req.params.quoteId, req.user.uid, req.body || {});
  if (data.approval_required) {
    return res.status(202).json({
      success: true,
      message: 'This quote is over your organisation spend limit, so it needs owner/admin approval first. Nobody has been matched yet.',
      data,
    });
  }
  return res.json({ success: true, message: 'Quote accepted; artisan matched at the quoted price', data });
}));

/** Client closes the round: cancel the job or convert to normal matching. */
jobQuotesRouter.post('/:id/quotes/close', requireAuth, asyncHandler(async (req, res) => {
  const { job } = await Quotes.loadJob(req.params.id);
  assertOwner(job, req.user);
  const action = String(req.body?.action || '').trim().toLowerCase();
  if (!['cancel', 'convert'].includes(action)) {
    throw new ApiError(400, "action must be 'cancel' or 'convert'");
  }
  if (!['open', 'expired'].includes(job.quoteStatus)) {
    throw new ApiError(409, 'This quote round is already closed.', 'QUOTE_ROUND_NOT_OPEN');
  }
  if (action === 'cancel' && !['unfunded', 'pending'].includes(job.escrowStatus || 'unfunded')) {
    throw new ApiError(409, 'Payment is already held for this job; it cannot be cancelled here.', 'JOB_LOCKED');
  }
  const updated = await Quotes.closeRound(req.params.id, job, { action, actorUid: req.user.uid });
  const view = jobView(req.params.id, updated);
  return res.json({
    success: true,
    message: action === 'cancel' ? 'Quote round closed and job cancelled' : 'Quote round closed; job converted to normal matching',
    data: { job: view, ...view },
  });
}));

/** Client extends the deadline once (+1..48h, scheduled cap still applies). */
jobQuotesRouter.post('/:id/quotes/extend', requireAuth, asyncHandler(async (req, res) => {
  const { job } = await Quotes.loadJob(req.params.id);
  const deadline = await Quotes.extendRound(req.params.id, job, req.user.uid, req.body?.hours);
  return res.json({
    success: true,
    message: 'Quote deadline extended',
    data: { quote_deadline: deadline.toISOString(), quote_extended: true },
  });
}));

/** Artisan inbox: my invitations, job views, my quote. No one else's. */
quotesRouter.get('/inbox', requireAuth, asyncHandler(async (req, res) => {
  const invitations = await Quotes.inbox(req.user.uid);
  return res.json({ success: true, count: invitations.length, data: { invitations } });
}));

export { jobQuotesRouter, quotesRouter };
