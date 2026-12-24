/** Ported from Artiva backend routes/jobHelper.js (contract preserved). */
import express from 'express';
const router = express.Router();
import { requireAuth } from '../auth';
import { asyncHandler, ApiError } from '../errors';
import * as AiJobHelper from '../services/aiJobHelper';
import * as Safety from '../services/safety';

/**
 * AI job helper (docs/AI_JOB_HELPER.md).
 *
 * POST /api/job-helper/draft  {description, city?, language?}
 *   Headers (BYOK, optional): x-artiva-ai-provider, x-artiva-ai-key,
 *   x-artiva-ai-model. The key is used for this one request only and is
 *   never stored or logged; BYOK requires HTTPS outside local dev/test.
 *   Returns a DRAFT only — no job is created. The user edits/confirms in
 *   the Post Job form and posts through POST /api/jobs as usual.
 * GET  /api/job-helper/status  provider/fallback configuration (no keys).
 *
 * Mount: app.use('/api/job-helper', jobHelperRouter) — no path collisions
 * with existing routers.
 */

router.get('/status', requireAuth, asyncHandler(async (_req, res) => {
  return res.json({ success: true, data: AiJobHelper.helperStatus() });
}));

router.post('/draft', requireAuth, asyncHandler(async (req: any, res) => {
  await Safety.assertNotSuspended(req.user.uid);
  const body = req.body || {};
  const byokKey = req.headers['x-artiva-ai-key'];
  let byok = null;
  if (byokKey) {
    const forwardedProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
    const isHttps = req.secure || forwardedProto === 'https';
    const localEnv = ['test', 'development'].includes(process.env.NODE_ENV || 'development');
    if (!isHttps && !localEnv) {
      throw new ApiError(
        400,
        'Bring-your-own AI key requires an HTTPS connection.',
        'BYOK_REQUIRES_HTTPS',
      );
    }
    byok = {
      provider: req.headers['x-artiva-ai-provider'],
      apiKey: byokKey,
      model: req.headers['x-artiva-ai-model'],
    };
  }
  const result = await AiJobHelper.createDraft({
    uid: req.user.uid,
    ip: req.ip,
    description: body.description,
    city: body.city,
    languageHint: body.language,
    byok,
  });
  return res.json({ success: true, data: result });
}));

export default router;
