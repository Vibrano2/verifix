/** Ported from Artiva backend routes/cron.js (contract preserved). */
import express from 'express';
const router = express.Router();
import { CronService } from '../services/cron';
import { requireCronOrAdmin } from '../security';
import { asyncHandler } from '../errors';
import { Logger } from '../logger';

/** cPanel cron / scheduler triggers. Admin token or x-cron-secret required. */
const checkNoResponse = asyncHandler(async (req, res) => {
  Logger.info('Cron trigger: checkNoResponseTimers');
  const result = await CronService.checkNoResponseTimers();
  return res.json({ success: true, data: result, ...result });
});
const dailyMaintenance = asyncHandler(async (req, res) => {
  Logger.info('Cron trigger: dailyMaintenance');
  const result = await CronService.runDailyMaintenance();
  return res.json({ success: true, message: 'Maintenance executed', data: result });
});

router.get('/check-no-response', requireCronOrAdmin, checkNoResponse);
router.post('/check-no-response', requireCronOrAdmin, checkNoResponse);
const scheduling = asyncHandler(async (req, res) => {
  Logger.info('Cron trigger: runSchedulingTasks');
  const result = await CronService.runSchedulingTasks();
  return res.json({ success: true, data: result, ...result });
});
router.get('/scheduling', requireCronOrAdmin, scheduling);
router.post('/scheduling', requireCronOrAdmin, scheduling);
const quotes = asyncHandler(async (req, res) => {
  Logger.info('Cron trigger: runQuoteTasks');
  const result = await CronService.runQuoteTasks();
  return res.json({ success: true, data: result, ...result });
});
router.get('/quotes', requireCronOrAdmin, quotes);
router.post('/quotes', requireCronOrAdmin, quotes);
const walletPromo = asyncHandler(async (req, res) => {
  Logger.info('Cron trigger: runWalletPromoTasks');
  const result = await CronService.runWalletPromoTasks();
  return res.json({ success: true, data: result, ...result });
});
router.get('/wallet-promo', requireCronOrAdmin, walletPromo);
router.post('/wallet-promo', requireCronOrAdmin, walletPromo);
const catalogue = asyncHandler(async (req, res) => {
  Logger.info('Cron trigger: runCatalogueTasks');
  const result = await CronService.runCatalogueTasks();
  return res.json({ success: true, data: result, ...result });
});
router.get('/catalogue', requireCronOrAdmin, catalogue);
router.post('/catalogue', requireCronOrAdmin, catalogue);
const trust = asyncHandler(async (req, res) => {
  Logger.info('Cron trigger: runTrustTasks');
  const result = await CronService.runTrustTasks();
  return res.json({ success: true, data: result, ...result });
});
router.get('/trust', requireCronOrAdmin, trust);
router.post('/trust', requireCronOrAdmin, trust);
const safety = asyncHandler(async (req, res) => {
  Logger.info('Cron trigger: runSafetyTasks');
  const result = await CronService.runSafetyTasks();
  return res.json({ success: true, data: result, ...result });
});
router.get('/safety', requireCronOrAdmin, safety);
router.post('/safety', requireCronOrAdmin, safety);
const pro = asyncHandler(async (req, res) => {
  Logger.info('Cron trigger: runProTasks');
  const result = await CronService.runProTasks();
  return res.json({ success: true, data: result, ...result });
});
router.get('/pro', requireCronOrAdmin, pro);
router.post('/pro', requireCronOrAdmin, pro);
const materials = asyncHandler(async (req, res) => {
  Logger.info('Cron trigger: runMaterialsTasks');
  const result = await CronService.runMaterialsTasks();
  return res.json({ success: true, data: result, ...result });
});
router.get('/materials', requireCronOrAdmin, materials);
router.post('/materials', requireCronOrAdmin, materials);
router.get('/daily-maintenance', requireCronOrAdmin, dailyMaintenance);
router.post('/daily-maintenance', requireCronOrAdmin, dailyMaintenance);

export default router;
