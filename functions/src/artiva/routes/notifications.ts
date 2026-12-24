/** Ported from Artiva backend routes/notifications.js (contract preserved). */
import express from 'express';
const router = express.Router();
import { requireAuth } from '../auth';
import * as NotificationService from '../services/notifications';
import { ApiError, asyncHandler } from '../errors';
import { Logger } from '../logger';

/** Own WhatsApp alert preference only (auth; uid comes from the token). */
router.get('/preferences', requireAuth, asyncHandler(async (req, res) => {
  const prefs = await NotificationService.getPreferences(req.user.uid);
  return res.json({ success: true, data: prefs });
}));

router.patch('/preferences', requireAuth, asyncHandler(async (req, res) => {
  if (typeof req.body?.whatsappOptIn !== 'boolean') {
    throw new ApiError(400, 'whatsappOptIn must be a boolean');
  }
  const prefs = await NotificationService.setPreferences(req.user.uid, req.body.whatsappOptIn);
  return res.json({ success: true, data: prefs });
}));

/**
 * Meta WhatsApp webhook.
 * GET: subscription verification handshake (WHATSAPP_VERIFY_TOKEN).
 * POST: delivery status callbacks + inbound STOP/START. When
 * WHATSAPP_APP_SECRET is set, an invalid x-hub-signature-256 fails closed.
 */
router.get('/whatsapp/webhook', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];
  const expected = NotificationService.whatsappConfig().verifyToken;
  if (mode === 'subscribe' && expected && token === expected) {
    return res.status(200).send(String(challenge || ''));
  }
  return res.status(403).json({ success: false, error: 'Verification failed' });
});

router.post('/whatsapp/webhook', asyncHandler(async (req, res) => {
  const rawBody = req.rawBody || Buffer.from(JSON.stringify(req.body || {}));
  if (!NotificationService.verifyMetaSignature(rawBody, req.headers['x-hub-signature-256'])) {
    Logger.warn('Invalid WhatsApp webhook signature rejected');
    return res.status(401).json({ success: false, error: 'Invalid signature' });
  }
  // Ack fast; processing errors are logged, never surfaced to Meta as retries
  // that would re-deliver STOP/START (handling is idempotent anyway).
  try {
    const result = await NotificationService.handleWebhookPayload(req.body);
    return res.status(200).json({ received: true, ...result });
  } catch (err: any) {
    Logger.error(`WhatsApp webhook processing failed: ${err.message}`);
    return res.status(200).json({ received: true, processed: false });
  }
}));

export default router;
