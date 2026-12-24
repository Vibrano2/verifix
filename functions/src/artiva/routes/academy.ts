/** Ported from Artiva backend routes/academy.js (+ admin sections of routes/admin.js). */
import express from 'express';
import { requireAuth, requireAdmin } from '../auth';
import { asyncHandler } from '../errors';
import * as Academy from '../services/academy';

/**
 * Artisan Academy (mount at /api/academy). Every endpoint is own-only:
 * the artisan is always req.user.uid, never a path/body parameter, so one
 * artisan cannot read or write another's progress, attempts or certificate.
 * Quiz questions in these responses never include correct answers.
 *
 * Admin module/lesson/question CRUD + stats: academyAdminRouter (mount at
 * /api/admin, or merge into routes/admin.ts) —
 * - GET|POST /api/admin/academy/modules, POST /api/admin/academy/seed
 * - GET /api/admin/academy/stats
 * - PATCH|DELETE /api/admin/academy/modules/:moduleId
 * - POST /api/admin/academy/modules/:moduleId/lessons
 * - PATCH|DELETE /api/admin/academy/modules/:moduleId/lessons/:lessonId
 * - POST /api/admin/academy/modules/:moduleId/questions
 * - PATCH|DELETE /api/admin/academy/modules/:moduleId/questions/:questionId
 */
const router = express.Router();

router.use(requireAuth);

router.get('/checklist', asyncHandler(async (req: any, res: any) => {
  const checklist = await Academy.getChecklist(req.user.uid);
  return res.json({ success: true, data: { checklist } });
}));

router.get('/', asyncHandler(async (req: any, res: any) => {
  const data = await Academy.getAcademy(req.user.uid);
  return res.json({ success: true, data });
}));

router.post('/modules/:moduleId/lessons/:lessonId/complete', asyncHandler(async (req: any, res: any) => {
  const data = await Academy.completeLesson(
    req.user.uid, req.params.moduleId, req.params.lessonId,
  );
  return res.json({ success: true, message: 'Lesson marked complete.', data });
}));

router.post('/modules/:moduleId/quiz', asyncHandler(async (req: any, res: any) => {
  const data = await Academy.submitQuiz(req.user.uid, req.params.moduleId, req.body || {});
  return res.json({
    success: true,
    message: data.passed
      ? `Passed with ${data.score_percent}%.`
      : `Scored ${data.score_percent}% — pass mark is ${data.pass_mark}%. Review the lessons and retake after the cooldown.`,
    data,
  });
}));

router.get('/certificate', asyncHandler(async (req: any, res: any) => {
  const certificate = await Academy.getCertificate(req.user.uid);
  return res.json({ success: true, data: { certificate } });
}));

/**
 * Admin Academy manager (Artiva routes/admin.js): module/lesson/question
 * CRUD (admin views include correct answers; artisan views never do),
 * idempotent core seed, and completion stats. Publishing a new core module
 * lapses the Academy Certified badge until artisans pass it (sync in the
 * service). Mount at /api/admin (paths below are relative to that mount).
 */
const academyAdminRouter = express.Router();
academyAdminRouter.use(requireAdmin);

academyAdminRouter.get('/academy/modules', asyncHandler(async (req: any, res: any) => {
  const modules = await Academy.adminListModules();
  return res.json({ success: true, count: modules.length, data: { modules } });
}));

academyAdminRouter.post('/academy/seed', asyncHandler(async (req: any, res: any) => {
  const result = await Academy.seedCoreModules(req.user.uid);
  return res.json({
    success: true,
    message: result.created.length
      ? `Seeded ${result.created.length} core Academy module(s).`
      : 'Core Academy modules already exist; nothing was overwritten.',
    data: result,
  });
}));

academyAdminRouter.get('/academy/stats', asyncHandler(async (req: any, res: any) => {
  const stats = await Academy.adminStats();
  return res.json({ success: true, data: { stats } });
}));

academyAdminRouter.post('/academy/modules', asyncHandler(async (req: any, res: any) => {
  const module_ = await Academy.adminCreateModule(req.user.uid, req.body || {});
  return res.status(201).json({ success: true, message: 'Academy module created.', data: { module: module_ } });
}));

academyAdminRouter.patch('/academy/modules/:moduleId', asyncHandler(async (req: any, res: any) => {
  const module_ = await Academy.adminUpdateModule(req.user.uid, req.params.moduleId, req.body || {});
  return res.json({ success: true, message: 'Academy module updated.', data: { module: module_ } });
}));

academyAdminRouter.delete('/academy/modules/:moduleId', asyncHandler(async (req: any, res: any) => {
  const result = await Academy.adminDeleteModule(req.user.uid, req.params.moduleId);
  return res.json({ success: true, message: 'Academy module deleted.', data: result });
}));

academyAdminRouter.post('/academy/modules/:moduleId/lessons', asyncHandler(async (req: any, res: any) => {
  const module_ = await Academy.adminSaveLesson(req.user.uid, req.params.moduleId, null, req.body || {});
  return res.status(201).json({ success: true, message: 'Lesson added.', data: { module: module_ } });
}));

academyAdminRouter.patch('/academy/modules/:moduleId/lessons/:lessonId', asyncHandler(async (req: any, res: any) => {
  const module_ = await Academy.adminSaveLesson(
    req.user.uid, req.params.moduleId, req.params.lessonId, req.body || {},
  );
  return res.json({ success: true, message: 'Lesson updated.', data: { module: module_ } });
}));

academyAdminRouter.delete('/academy/modules/:moduleId/lessons/:lessonId', asyncHandler(async (req: any, res: any) => {
  const module_ = await Academy.adminDeleteLesson(
    req.user.uid, req.params.moduleId, req.params.lessonId,
  );
  return res.json({ success: true, message: 'Lesson deleted.', data: { module: module_ } });
}));

academyAdminRouter.post('/academy/modules/:moduleId/questions', asyncHandler(async (req: any, res: any) => {
  const question = await Academy.adminSaveQuestion(req.user.uid, req.params.moduleId, null, req.body || {});
  return res.status(201).json({ success: true, message: 'Quiz question added.', data: { question } });
}));

academyAdminRouter.patch('/academy/modules/:moduleId/questions/:questionId', asyncHandler(async (req: any, res: any) => {
  const question = await Academy.adminSaveQuestion(
    req.user.uid, req.params.moduleId, req.params.questionId, req.body || {},
  );
  return res.json({ success: true, message: 'Quiz question updated.', data: { question } });
}));

academyAdminRouter.delete('/academy/modules/:moduleId/questions/:questionId', asyncHandler(async (req: any, res: any) => {
  const result = await Academy.adminDeleteQuestion(
    req.user.uid, req.params.moduleId, req.params.questionId,
  );
  return res.json({ success: true, message: 'Quiz question deleted.', data: result });
}));

export { academyAdminRouter };
export default router;
