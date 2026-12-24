/** Ported from Artiva backend routes/recurring.js (contract preserved). */
import express from 'express';
const router = express.Router();
import { requireAuth } from '../auth';
import * as Scheduling from '../services/scheduling';
import { asyncHandler } from '../errors';

/** Recurring plans: created by client, accepted by artisan, cron generates
 *  occurrence jobs ahead; client pays per visit (never auto-charged). */

router.post('/', requireAuth, asyncHandler(async (req, res) => {
  const plan = await Scheduling.createPlan(req.user.uid, req.body || {});
  if (plan.approval_required) {
    return res.status(202).json({
      success: true,
      message: 'This recurring plan is over your organisation spend limit, so it needs owner/admin approval first. No plan has been created yet.',
      data: plan,
    });
  }
  return res.status(201).json({ success: true, data: { plan, ...plan } });
}));

router.get('/', requireAuth, asyncHandler(async (req, res) => {
  const plans = await Scheduling.listPlans(req.user.uid);
  return res.json({ success: true, count: plans.length, data: { plans } });
}));

router.get('/:id', requireAuth, asyncHandler(async (req, res) => {
  const { plan } = await Scheduling.loadPlan(req.params.id);
  Scheduling.assertPlanParty(plan, req.user.uid);
  const view = Scheduling.planView(req.params.id, plan);
  return res.json({ success: true, data: { plan: view, ...view } });
}));

router.post('/:id/accept', requireAuth, asyncHandler(async (req, res) => {
  const plan = await Scheduling.respondToPlan(req.params.id, req.user.uid, true);
  return res.json({ success: true, message: 'Recurring plan accepted', data: { plan, ...plan } });
}));

router.post('/:id/decline', requireAuth, asyncHandler(async (req, res) => {
  const plan = await Scheduling.respondToPlan(req.params.id, req.user.uid, false);
  return res.json({ success: true, message: 'Recurring plan declined', data: { plan, ...plan } });
}));

for (const action of ['pause', 'resume', 'skip-next', 'cancel']) {
  router.post(`/:id/${action}`, requireAuth, asyncHandler(async (req, res) => {
    const plan = await Scheduling.setPlanStatus(req.params.id, req.user.uid, action);
    return res.json({ success: true, data: { plan, ...plan } });
  }));
}

export default router;
