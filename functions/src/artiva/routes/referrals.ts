/** Ported from Artiva backend routes/referrals.js (contract preserved). */
import express from 'express';
const router = express.Router();
import { requireAuth, requireAdmin } from '../auth';
import * as ReferralsService from '../services/referrals';
import { asyncHandler } from '../errors';

/** Own referral code, share link and tracking counts. */
router.get('/me', requireAuth, asyncHandler(async (req, res) => {
  const referral = await ReferralsService.referralSummary(req.user.uid);
  return res.json({ success: true, data: { referral } });
}));

/** Admin: qualified referrals awaiting manual payout decisions. */
router.get('/admin/qualified', requireAdmin, asyncHandler(async (req, res) => {
  const referrals = await ReferralsService.adminQualifiedReferrals();
  return res.json({ success: true, count: referrals.length, data: { referrals } });
}));

export default router;
