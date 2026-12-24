import './initFirebase';
import express from 'express';
import cors from 'cors';
import swaggerUi from 'swagger-ui-express';
import { defineSecret } from 'firebase-functions/params';
import { onRequest } from 'firebase-functions/v2/https';
import { onSchedule } from 'firebase-functions/v2/scheduler';
import { swaggerSpec } from './docs/swagger.config';
import {
  rateLimit,
  securityHeaders,
  monitorIP,
  requestId,
  validateContentType
} from './middleware/security';
import { ndprMaskingMiddleware } from './middleware/ndprMasking';
import { initializeEncryption } from './utils/encryption';
import { Logger } from './utils/logger';
import { RefundService } from './services/refund.service';
import { PaymentService } from './services/payment.service';
import authRoutes from './routes/auth';
import artisanRoutes from './routes/artisan';
import jobRoutes from './routes/job';
import paymentRoutes from './routes/payment';
import adminRoutes from './routes/admin';
import chatRoutes from './routes/chat';
import proformaRoutes from './routes/proforma';

// --- Ported Artiva feature layer (src/artiva) ---
import { artivaErrorHandler, asyncHandler } from './artiva/errors';
import { requireAuth } from './artiva/auth';
import { isAdminUser } from './artiva/helpers';
import { EscrowService } from './artiva/services/escrow';
import { PaystackService } from './artiva/services/paystack';
import { DisputeService } from './artiva/services/disputes';
import { CronService } from './artiva/services/cron';
import * as PublicProfiles from './artiva/services/publicProfiles';
import artivaAuthRoutes from './artiva/routes/auth';
import artivaArtisanRoutes from './artiva/routes/artisans';
import artivaJobRoutes from './artiva/routes/jobs';
import { jobQuotesRouter, quotesRouter } from './artiva/routes/quotes';
import artivaPaymentRoutes from './artiva/routes/payments';
import artivaProformaRoutes from './artiva/routes/proforma';
import artivaChatRoutes from './artiva/routes/chat';
import artivaAdminRoutes from './artiva/routes/admin';
import artivaCronRoutes from './artiva/routes/cron';
import artivaNotificationRoutes from './artiva/routes/notifications';
import artivaDisputeRoutes from './artiva/routes/disputes';
import artivaClientRoutes from './artiva/routes/clients';
import artivaFavoriteRoutes from './artiva/routes/favorites';
import artivaReferralRoutes from './artiva/routes/referrals';
import artivaRecurringRoutes from './artiva/routes/recurring';
import artivaWalletRoutes from './artiva/routes/wallet';
import artivaPromoRoutes from './artiva/routes/promos';
import artivaCatalogueRoutes from './artiva/routes/catalogue';
import artivaPublicRoutes from './artiva/routes/public';
import artivaSafetyRoutes from './artiva/routes/safety';
import artivaChatVoiceRoutes from './artiva/routes/chatVoice';
import artivaProRoutes from './artiva/routes/pro';
import artivaOrganizationRoutes from './artiva/routes/organizations';
import artivaMaterialsRoutes from './artiva/routes/materials';
import { supportRouter as artivaSupportRoutes, helpRouter as artivaHelpRoutes, supportAdminRouter as artivaSupportAdminRoutes } from './artiva/routes/support';
import artivaGuaranteeRoutes from './artiva/routes/guarantee';
import artivaJobHelperRoutes from './artiva/routes/jobHelper';
import artivaAcademyRoutes, { academyAdminRouter as artivaAcademyAdminRoutes } from './artiva/routes/academy';
import * as ArtivaPro from './artiva/services/artivaPro';
import * as Materials from './artiva/services/materials';

const paystackSecret = defineSecret('PAYSTACK_SECRET_KEY');
const encryptionSecret = defineSecret('ENCRYPTION_KEY');
const adminUidSecret = defineSecret('ADMIN_UID');
const whatsappTokenSecret = defineSecret('WHATSAPP_ACCESS_TOKEN');
const whatsappVerifySecret = defineSecret('WHATSAPP_VERIFY_TOKEN');
const whatsappAppSecret = defineSecret('WHATSAPP_APP_SECRET');
const cronSecret = defineSecret('CRON_SECRET');
const fileLinkSecret = defineSecret('FILE_LINK_SECRET');
const safetyLinkSecret = defineSecret('SAFETY_LINK_SECRET');
const safetyCodeSecret = defineSecret('SAFETY_CODE_SECRET');
const supportLinkSecret = defineSecret('SUPPORT_LINK_SECRET');
const materialsCodeSecret = defineSecret('MATERIALS_CODE_SECRET');
const translationApiKeySecret = defineSecret('TRANSLATION_API_KEY');
const aiJobHelperApiKeySecret = defineSecret('AI_JOB_HELPER_API_KEY');

const ALL_SECRETS = [
  paystackSecret, encryptionSecret, adminUidSecret,
  whatsappTokenSecret, whatsappVerifySecret, whatsappAppSecret,
  cronSecret, fileLinkSecret, safetyLinkSecret, safetyCodeSecret,
  supportLinkSecret, materialsCodeSecret, translationApiKeySecret,
  aiJobHelperApiKeySecret,
];

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);

const productionOrigins = [
  'https://verifix.app',
  'https://www.verifix.app',
  'https://artiva-f24a8.web.app',
  'https://artiva-f24a8.firebaseapp.com',
];
const configuredOrigins = [
  ...(process.env.ALLOWED_ORIGINS || '').split(','),
  ...(process.env.CORS_ORIGINS || '').split(','),
  ...(process.env.FRONTEND_URL ? [process.env.FRONTEND_URL] : []),
]
  .map(origin => origin.trim())
  .filter(Boolean);
const developmentOrigins = process.env.FUNCTIONS_EMULATOR === 'true'
  ? ['http://localhost:3000', 'http://localhost:3001', 'http://localhost:5000', 'http://localhost:5173']
  : [];
const allowedOrigins = new Set([...productionOrigins, ...configuredOrigins, ...developmentOrigins]);

app.use(cors({
  origin: (origin, callback) => {
    if (!origin) return callback(null, true);
    if (allowedOrigins.has(origin)) {
      callback(null, true);
    } else {
      callback(new Error('Not allowed by CORS'));
    }
  },
  credentials: true
}));

app.use(requestId);
app.use(securityHeaders);
app.use(monitorIP);
const standardRateLimit = rateLimit(100, 15 * 60 * 1000);
app.use((req, res, next) => {
  if (req.path.endsWith('/payments/webhook')
    || req.path === '/paystackWebhook'
    || req.path.endsWith('/notifications/whatsapp/webhook')) return next();
  return standardRateLimit(req, res, next);
});

app.use(express.json({
  limit: '1mb',
  verify: (req: any, _res, buf) => {
    req.rawBody = buf;
  }
}));
app.use(express.urlencoded({ extended: true, limit: '1mb' }));
app.use(validateContentType);
app.use(ndprMaskingMiddleware as any);

app.use((_req, res, next) => {
  try {
    initializeEncryption();
    next();
  } catch (error) {
    Logger.error('Runtime secret validation failed', error);
    res.status(503).json({ error: 'Service temporarily unavailable' });
  }
});

if (process.env.FUNCTIONS_EMULATOR === 'true' || process.env.ENABLE_API_DOCS === 'true') {
  app.use(['/api/docs', '/docs'], swaggerUi.serve, swaggerUi.setup(swaggerSpec));
}

app.get(['/api/health', '/health'], (_req, res) => {
  res.json({ status: 'healthy' });
});

/**
 * Paystack webhook dispatch. Signature always verified (fail closed).
 * charge.success goes to the ported escrow (promo/wallet claim + HELD);
 * legacy Verifix transactions (random doc id, paystack_reference field)
 * fall back to the original PaymentService. Transfer/refund events are
 * handled by the original service (proforma/payout reconciliation).
 */
const paystackWebhook = asyncHandler(async (req: any, res: express.Response) => {
  const signature = req.headers['x-paystack-signature'];
  const rawBody = req.rawBody || Buffer.from(JSON.stringify(req.body || {}));
  if (!PaystackService.verifyWebhookSignature(rawBody, signature)) {
    Logger.warn('Invalid Paystack webhook signature rejected');
    return res.status(401).json({ success: false, error: 'Invalid signature' });
  }
  const event = req.body || {};
  const legacy = new PaymentService();
  // Round-3: Pro and materials charges share this webhook and must never
  // be applied as job escrow (or legacy transactions).
  try {
    const proResult: any = await ArtivaPro.handleWebhookEvent(event, rawBody);
    if (proResult?.handled) {
      return res.status(200).json({
        received: true, processed: proResult.processed !== false, ...proResult,
      });
    }
  } catch (err: any) {
    Logger.error(`Webhook ${event?.event} (Pro) not applied: ${err.message}`);
    return res.status(200).json({ received: true, processed: false, error: err.code || 'PROCESSING_ERROR' });
  }
  try {
    const materialsResult: any = await Materials.handleWebhookEvent(event);
    if (materialsResult?.handled) {
      return res.status(200).json({
        received: true, processed: materialsResult.processed !== false, ...materialsResult,
      });
    }
  } catch (err: any) {
    Logger.error(`Webhook ${event?.event} (materials) not applied: ${err.message}`);
    return res.status(200).json({ received: true, processed: false, error: err.code || 'PROCESSING_ERROR' });
  }
  try {
    if (event.event === 'charge.success' && event.data?.reference) {
      try {
        await EscrowService.markPaymentPaid(event.data.reference, event.data);
      } catch (err: any) {
        if (err?.code === 'PAYMENT_NOT_FOUND' || /not found/i.test(String(err?.message))) {
          await legacy.handlePaymentSuccess(event.data);
        } else {
          // Ack so Paystack stops retrying; payment was NOT marked paid.
          Logger.error(`Webhook charge.success not applied for ${event.data.reference}: ${err.message}`);
          return res.status(200).json({ received: true, processed: false, error: err.code || 'PROCESSING_ERROR' });
        }
      }
    } else if (['transfer.success', 'transfer.failed', 'transfer.reversed'].includes(event.event)) {
      await legacy.handleTransferEvent(event.event, event.data);
    } else if (['refund.pending', 'refund.processing', 'refund.processed', 'refund.failed'].includes(event.event)) {
      await legacy.handleRefundEvent(event.event, event.data);
    }
  } catch (error: any) {
    Logger.error('Webhook processing error', error);
    return res.status(500).json({ error: 'Webhook processing failed' });
  }
  return res.status(200).json({ received: true, processed: true });
});
app.post('/api/payments/webhook', paystackWebhook);
app.post('/paystackWebhook', paystackWebhook);

/**
 * Legacy dispute endpoint now opens a ported dispute (escrow freeze +
 * admin release/refund/split resolution) instead of the old freeze-only
 * record with no resolution path.
 */
app.post('/api/jobs/:id/dispute', requireAuth, asyncHandler(async (req: any, res: express.Response) => {
  const body = req.body || {};
  const dispute = await DisputeService.open({
    jobId: req.params.id,
    uid: req.user.uid,
    isAdmin: isAdminUser(req.user),
    body: {
      category: body.category || 'other',
      description: body.description || body.reason || '',
      ...body,
    },
  });
  return res.status(201).json({
    success: true,
    message: 'Dispute opened. Funds are frozen until review.',
    data: { dispute },
  });
}));

// Ported Artiva routers first (frontend contract); original Verifix routers
// remain mounted after them as fallback for paths the port doesn't cover
// (e.g. /api/auth/register/artisan, /api/admin/stats, /api/jobs/:id/notify-me).
app.use('/api/auth', artivaAuthRoutes);
app.use('/api/artisans', artivaArtisanRoutes);
app.use('/api/jobs', artivaJobRoutes);
app.use('/api/jobs', jobQuotesRouter);
app.use('/api/quotes', quotesRouter);
app.use('/api/payments', artivaPaymentRoutes);
app.use(['/api/proforma', '/api/proformas'], artivaProformaRoutes);
app.use('/api/chat', artivaChatVoiceRoutes);
app.use('/api/chat', artivaChatRoutes);
app.use('/api/admin', artivaAdminRoutes);
app.use('/api/cron', artivaCronRoutes);
app.use('/api/notifications', artivaNotificationRoutes);
app.use('/api/disputes', artivaDisputeRoutes);
app.use('/api/clients', artivaClientRoutes);
app.use('/api/favorites', artivaFavoriteRoutes);
app.use('/api/referrals', artivaReferralRoutes);
app.use('/api/recurring-plans', artivaRecurringRoutes);
app.use('/api/wallet', artivaWalletRoutes);
app.use('/api/promos', artivaPromoRoutes);
app.use('/api/catalogue', artivaCatalogueRoutes);
app.use('/api/public', artivaPublicRoutes);
app.use('/api/safety', artivaSafetyRoutes);
app.use('/api/pro', artivaProRoutes);
app.use('/api/organizations', artivaOrganizationRoutes);
app.use('/api/materials', artivaMaterialsRoutes);
app.use('/api/support', artivaSupportRoutes);
app.use('/api/guarantee', artivaGuaranteeRoutes);
app.use('/api/help', artivaHelpRoutes);
app.use('/api/job-helper', artivaJobHelperRoutes);
app.use('/api/academy', artivaAcademyRoutes);
app.use('/api/admin', artivaSupportAdminRoutes);
app.use('/api/admin', artivaAcademyAdminRoutes);

// Original Verifix routers (fallback for uncovered paths).
app.use('/api/auth', authRoutes);
app.use('/api/artisans', artisanRoutes);
app.use('/api/jobs', jobRoutes);
app.use('/api/payments', paymentRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/chat', chatRoutes);
app.use(['/api/proforma', '/api/proformas'], proformaRoutes);

// SEO endpoints for crawlers (hosting rewrites route bots here and everyone
// else to the SPA; canonical URLs come from FRONTEND_URL).
const seoHtml = (render: (req: any) => Promise<any>) =>
  async (req: any, res: express.Response, next: express.NextFunction): Promise<void> => {
    try {
      const result = await render(req);
      if (result.redirect) { res.redirect(result.status || 301, result.redirect); return; }
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('Cache-Control', 'public, max-age=300');
      res.status(result.status || 200).send(result.html);
    } catch (err) { next(err); }
  };
app.get('/sitemap.xml', async (_req, res, next) => {
  try {
    res.setHeader('Content-Type', 'application/xml; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.send(await PublicProfiles.sitemapXml());
  } catch (err) { next(err); }
});
app.get('/robots.txt', (_req, res) => {
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.send(PublicProfiles.robotsTxt());
});
app.get(['/seo/artisan/:slug', '/artisan/:slug'],
  seoHtml((req) => PublicProfiles.renderArtisanHtml(req.params.slug)));
app.get(['/seo/services/:trade/:city', '/services/:trade/:city'],
  seoHtml((req) => PublicProfiles.renderLandingHtml(req.params.trade, req.params.city)));
app.get(['/seo/catalogue/:slug', '/catalogue/:slug'],
  seoHtml((req) => PublicProfiles.renderCatalogueHtml(req.params.slug)));

app.use((req, res) => {
  res.status(404).json({
    success: false, status: 404,
    error: `Cannot ${req.method} ${req.path}`,
    message: `Cannot ${req.method} ${req.path}`,
    code: 'NOT_FOUND',
  });
});

app.use(artivaErrorHandler);

export const api = onRequest({
  cors: false,
  timeoutSeconds: 60,
  memory: '512MiB',
  invoker: 'public',
  secrets: ALL_SECRETS
}, app);

export const processNoResponseRefundsScheduler = onSchedule({
  schedule: 'every 15 minutes',
  secrets: [paystackSecret]
}, async () => {
  Logger.info('Triggering processNoResponseRefundsScheduler cron task...');
  const refundService = new RefundService();
  await refundService.processNoResponseRefunds();
});

// --- Ported Artiva background tasks (Firebase scheduled functions) ---

const SCHEDULER_SECRETS = [
  paystackSecret, whatsappTokenSecret, fileLinkSecret,
  safetyLinkSecret, safetyCodeSecret, supportLinkSecret, materialsCodeSecret,
];

export const artivaFiveMinuteTasks = onSchedule({
  schedule: 'every 5 minutes',
  secrets: SCHEDULER_SECRETS,
  timeoutSeconds: 300,
}, async () => {
  const tasks: Array<[string, () => Promise<unknown>]> = [
    ['noResponse', () => CronService.checkNoResponseTimers()],
    ['scheduling', () => CronService.runSchedulingTasks()],
    ['quotes', () => CronService.runQuoteTasks()],
    ['walletPromo', () => CronService.runWalletPromoTasks()],
    ['catalogue', () => CronService.runCatalogueTasks()],
    ['materials', () => CronService.runMaterialsTasks()],
  ];
  for (const [name, run] of tasks) {
    try {
      await run();
    } catch (error) {
      Logger.error(`Artiva cron task ${name} failed`, error);
    }
  }
});

export const artivaSafetyTasks = onSchedule({
  schedule: 'every 15 minutes',
  secrets: SCHEDULER_SECRETS,
  timeoutSeconds: 300,
}, async () => {
  await CronService.runSafetyTasks();
});

export const artivaDailyMaintenance = onSchedule({
  schedule: '0 2 * * *',
  timeZone: 'Africa/Lagos',
  secrets: SCHEDULER_SECRETS,
  timeoutSeconds: 300,
}, async () => {
  await CronService.runDailyMaintenance();
});

export const artivaTrustRecompute = onSchedule({
  schedule: '15 3 * * *',
  timeZone: 'Africa/Lagos',
  secrets: SCHEDULER_SECRETS,
  timeoutSeconds: 540,
}, async () => {
  await CronService.runTrustTasks();
});


export const artivaProTasks = onSchedule({
  schedule: 'every 60 minutes',
  secrets: SCHEDULER_SECRETS,
  timeoutSeconds: 300,
}, async () => {
  await CronService.runProTasks();
});
