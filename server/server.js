require('dotenv').config();
const { assertReleaseCiStagingEnv } = require('./config/assertReleaseCiStaging');
assertReleaseCiStagingEnv();
const { validateProductionEnvOrExit } = require('./config/validateProductionEnv');
validateProductionEnvOrExit();
const {
  PRODUCTION_PAYMENT_CONTRACT_VERSION,
  applicationReleaseFromEnv,
  frontendReleaseFromEnv
} = require('../shared/payments/productionPaymentContract.js');

const express = require('express');
const morgan = require('morgan');
const { redactAccessLogUrl } = require('./utils/redactAccessLogUrl');
const mongoSanitize = require('express-mongo-sanitize');
const cors = require('cors');
const compression = require('compression');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const path = require('path');
const fs = require('fs');
const connectDB = require('./config/database');
const db = require('./config/database');

const availabilityRoutes = require('./routes/availabilityRoutes');
const bookingRoutes = require('./routes/bookingRoutes');
const cabinRoutes = require('./routes/cabinRoutes');
const cabinTypeRoutes = require('./routes/cabinTypeRoutes');
const unitRoutes = require('./routes/unitRoutes');
const reviewRoutes = require('./routes/reviewRoutes');
const adminRoutes = require('./routes/adminRoutes');
const adminReviewRoutes = require('./routes/adminReviewRoutes');
const adminCabinTypeRoutes = require('./routes/adminCabinTypeRoutes');
const draftRoutes = require('./routes/draftRoutes');
const emailWebhookRoutes = require('./routes/emailWebhookRoutes');
const stripeWebhookRoutes = require('./routes/stripeWebhookRoutes');
const giftVoucherRoutes = require('./routes/giftVoucherRoutes');
const chatRoutes = require('./routes/chatRoutes');
const opsRoutes = require('./routes/ops');
const internalSyncRoutes = require('./routes/internalSyncRoutes');
const maintenanceRoutes = require('./routes/maintenanceRoutes');
const publicCalendarRoutes = require('./routes/publicCalendarRoutes');
const publicGuideRoutes = require('./routes/publicGuideRoutes');
const creatorReferralVisitRoutes = require('./routes/creatorReferralVisitRoutes');
const creatorPortalRoutes = require('./routes/creatorPortalRoutes');
const funnelEventRoutes = require('./routes/funnelEventRoutes');
const { funnelEventLimiter } = require('./routes/funnelEventRoutes');
const { legacyCabinDetailRedirectMiddleware } = require('./middleware/legacyCabinDetailRedirects');

const app = express();
const PORT = process.env.PORT || 5000;

/**
 * Express trust proxy: must match reverse-proxy hop count (e.g. 1 for single CDN/ALB).
 * Set TRUST_PROXY to an integer; unset defaults to 1. Verify with real X-Forwarded-For chain in staging/prod.
 */
function resolveTrustProxySetting() {
  const raw = process.env.TRUST_PROXY;
  if (raw === undefined || raw === '') {
    return 1;
  }
  const n = parseInt(String(raw), 10);
  if (!Number.isNaN(n) && n >= 0) {
    return n;
  }
  if (String(raw).trim().toLowerCase() === 'true') {
    return true;
  }
  return 1;
}

app.set('trust proxy', resolveTrustProxySetting());

// --- Env var validation (warnings for missing optional config) ---
if (process.env.NODE_ENV === 'production') {
  const warnings = [];
  if (!process.env.MONGODB_URI) warnings.push('MONGODB_URI not set — using localhost default');
  if (!process.env.STRIPE_SECRET_KEY) warnings.push('STRIPE_SECRET_KEY not set — payments disabled');
  if (!process.env.STRIPE_WEBHOOK_SECRET) warnings.push('STRIPE_WEBHOOK_SECRET not set — webhooks disabled');
  if (!process.env.SMTP_URL && !process.env.SMTP_HOST) {
    warnings.push('SMTP transport not set (SMTP_URL or SMTP_HOST) — emails will be logged, not sent');
  }
  if (!process.env.CORS_ORIGINS) warnings.push('CORS_ORIGINS not set — using localhost defaults');
  warnings.forEach(w => console.warn(`[ENV WARNING] ${w}`));
}

// --- Uncaught error handlers (keep the process alive for transient errors) ---
process.on('unhandledRejection', (reason) => {
  console.error('Unhandled Rejection:', reason);
});
process.on('uncaughtException', (err) => {
  console.error('Uncaught Exception:', err);
  // Give existing requests 5s to finish, then exit
  setTimeout(() => process.exit(1), 5000);
});

const {
  assertCabinNightClaimAuthoritativeBootReady
} = require('./services/inventory/cabinNightClaimAuthoritativeBoot');
const {
  assertCreatorPartnerOwnedCodesIndexBootReady
} = require('./services/creators/creatorPartnerOwnedCodesIndex');
const { startApiProcess } = require('./bootstrap/startApiProcess');

/**
 * Post-connect runtime starts only after Mongo and authority gates pass.
 * Keep INVENTORY-MUTATING workers behind this startup gate.
 */
function startPostConnectRuntime() {
  // Automatic iCal sync scheduling (prod-safe, env-controlled).
  try {
    const { startIcalSyncSchedulerIfEnabled } = require('./services/ops/ingestion/icalSyncScheduler');
    startIcalSyncSchedulerIfEnabled();
  } catch (e) {
    console.error('[ical-sync] Scheduler startup failed:', e?.message || e);
  }

  // Messaging scheduler worker (Batch 6: CLAIM-ONLY; default OFF).
  // Atomic-claim safety holds across processes, so this can also run from
  // a separate PM2 worker (scripts/runMessagingWorker.js) once D-13 splits.
  try {
    const { startSchedulerWorkerIfEnabled } = require('./services/messaging/schedulerWorker');
    startSchedulerWorkerIfEnabled();
  } catch (e) {
    console.error('[messaging-worker] Startup failed:', e?.message || e);
  }

  try {
    const { startOpsPushSchedulerWorkerIfEnabled } = require('./services/ops/push/opsPushSchedulerWorker');
    startOpsPushSchedulerWorkerIfEnabled();
  } catch (e) {
    console.error('[ops-push-worker] Startup failed:', e?.message || e);
  }

  try {
    const { startSmtpHealthSchedulerIfEnabled } = require('./services/email/smtpHealthScheduler');
    startSmtpHealthSchedulerIfEnabled();
  } catch (e) {
    console.error('[smtp-health] Scheduler startup failed:', e?.message || e);
  }

  // Expired location-checkout holds must not linger on the Ops calendar.
  try {
    const { startCheckoutHoldSweeperIfEnabled } = require('./services/locationCheckout/checkoutHoldSweeper');
    startCheckoutHoldSweeperIfEnabled();
  } catch (e) {
    console.error('[checkout-hold-sweeper] Scheduler startup failed:', e?.message || e);
  }
}

// --- Directories ---
const { resolveUploadsDir } = require('./lib/resolveUploadsDir');
const uploadsDir = resolveUploadsDir({
  localDir: path.join(__dirname, '..', 'uploads')
});
const cabinsUploadsDir = path.join(uploadsDir, 'cabins');
if (!fs.existsSync(cabinsUploadsDir)) fs.mkdirSync(cabinsUploadsDir, { recursive: true });

// --- CORS ---
const ALLOWED_ORIGINS = (process.env.CORS_ORIGINS || '')
  .split(',')
  .map(s => s.trim())
  .filter(Boolean);

if (ALLOWED_ORIGINS.length === 0) {
  ALLOWED_ORIGINS.push('http://localhost:5173', 'http://localhost:3000');
}

const corsOptions = {
  origin(origin, cb) {
    if (!origin || ALLOWED_ORIGINS.includes(origin)) return cb(null, true);
    cb(null, false);
  },
  credentials: true
};

const allowCraftOrigin = (req, res, next) => {
  const origin = req.headers.origin;
  if (origin === 'https://driftdwells.com' || origin === 'https://driftanddwells.com') {
    res.header('Access-Control-Allow-Origin', origin);
    res.header('Vary', 'Origin');
    res.header('Access-Control-Allow-Headers', 'Content-Type');
  }
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
};

// --- Rate limiters ---
const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 200,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many requests, please try again later.' }
});

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many login attempts, please try again later.' }
});

const bookingLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many booking requests, please slow down.' }
});

// DB availability check (used by route mounts below global JSON parser)
const requireDb = (req, res, next) => {
  if (db.isConnected && db.isConnected()) return next();
  res.status(503).json({ success: false, message: 'Database unavailable. Please try again shortly.' });
};

// --- Middleware ---
app.use(helmet({
  contentSecurityPolicy: false,
  crossOriginEmbedderPolicy: false
}));
app.use(cors(corsOptions));
app.use(compression());

// Stripe webhook: raw body for signature verification (before express.json)
app.use('/api/stripe', express.raw({ type: 'application/json' }), stripeWebhookRoutes);

// Funnel events: strict JSON limit and dedicated rate limit before global parser
app.use(
  '/api/funnel-events',
  funnelEventLimiter,
  express.json({ limit: '8kb' }),
  requireDb,
  funnelEventRoutes
);

app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true, limit: '1mb' }));
app.use(mongoSanitize());
// Never log raw creator-portal magic tokens (GET verify uses ?token=).
morgan.token('url', (req) => redactAccessLogUrl(req.originalUrl || req.url || ''));
app.use(morgan(process.env.NODE_ENV === 'production' ? 'combined' : 'dev'));

// General API rate limit
app.use('/api', apiLimiter);

// Static file serving with caching
const staticOptions = {
  maxAge: '7d',
  setHeaders(res, filePath) {
    try {
      const ext = path.extname(String(filePath || '')).toLowerCase();
      const longCacheExtensions = ['.mp4', '.webm', '.png', '.jpg', '.jpeg', '.avif', '.webp'];
      if (longCacheExtensions.includes(ext)) {
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      } else {
        res.setHeader('Cache-Control', 'public, max-age=604800');
      }
      if (ext === '.avif') {
        res.setHeader('Content-Type', 'image/avif');
      }
    } catch {
      res.setHeader('Cache-Control', 'public, max-age=604800');
    }
  }
};
app.use('/uploads', express.static(uploadsDir, staticOptions));

// Legacy public cabin ID detail URLs → canonical /stays/:slug (301 for crawlers & old links).
app.use(legacyCabinDetailRedirectMiddleware);

// Legacy SEO URL hard redirect to canonical terms page.
app.get(['/terms-and-conditions-drift-dwells', '/terms-and-conditions-drift-dwells/'], (req, res) => {
  res.redirect(301, '/terms');
});
app.get('/uploads/PDFs/drift-dwells-docs-v2/terms.pdf', (req, res) => {
  res.redirect(301, '/legal/terms-2026-04-19-v2.pdf');
});

// Health check (no DB required)
function publicStripeMode(secret = process.env.STRIPE_SECRET_KEY) {
  const key = String(secret || '');
  if (key.startsWith('sk_test_')) return 'test';
  if (key.startsWith('sk_live_')) return 'live';
  return 'unset';
}

app.get('/api/health', async (req, res) => {
  const body = {
    status: 'OK',
    message: 'Drift & Dwells Booking API is running',
    database: db.isConnected && db.isConnected() ? 'connected' : 'disconnected',
    applicationRelease: applicationReleaseFromEnv(),
    frontendRelease: frontendReleaseFromEnv(),
    paymentContractVersion: PRODUCTION_PAYMENT_CONTRACT_VERSION,
    stripeMode: publicStripeMode()
  };
  if (process.env.RELEASE_CI_STAGING === '1') {
    const mongoose = require('mongoose');
    let mongoHost = null;
    let stripeApiHost = null;
    try { mongoHost = new URL(process.env.MONGODB_URI || '').hostname; } catch { /* guarded at boot */ }
    try { stripeApiHost = new URL(process.env.STRIPE_API_BASE || '').hostname; } catch { /* guarded at boot */ }
    let runId = null;
    try {
      const marker = await mongoose.connection.db.collection('cistagingruns').findOne({ _id: 'current' });
      runId = marker?.runId || null;
    } catch { /* marker is required by the staging test */ }
    body.ciStaging = {
      isolated: true,
      databaseName: mongoose.connection?.name || null,
      mongoHost,
      stripeApiHost,
      runId,
      emailsEnabled: false,
      schedulersEnabled: false
    };
  }
  res.json(body);
});

// --- Routes ---
app.use('/api/chat', chatRoutes); // No DB required—FAQ retrieval only
app.use('/api/public', requireDb, publicCalendarRoutes);
app.use('/api/public', requireDb, publicGuideRoutes);
app.use('/api/public', requireDb, require('./routes/publicLocationInventoryRoutes'));
app.use('/api/public', requireDb, require('./routes/publicLocationAvailabilityRoutes'));
app.use('/api/public', requireDb, require('./routes/publicLocationQuoteRoutes'));
app.use('/api/public', requireDb, require('./routes/publicLocationCheckoutRoutes'));
app.use('/api/public', requireDb, require('./routes/publicRecoveryPreferenceRoutes'));
app.use('/api/public', requireDb, require('./routes/publicReservationCreditRequestRoutes'));
app.use('/api/public/build-enquiries', requireDb, require('./routes/publicBuildEnquiryRoutes'));
app.use('/api/public/corporate-gift-leads', requireDb, require('./routes/publicCorporateGiftLeadRoutes'));
app.use('/api/public/cabin-priority-list', requireDb, require('./routes/publicCabinPriorityListRoutes'));
app.use('/api/public/cabin-priority/unsubscribe', requireDb, require('./routes/publicCabinPriorityUnsubscribeRoutes'));
app.use('/api/availability', requireDb, availabilityRoutes);
app.use('/api/creator-referral-visits', requireDb, creatorReferralVisitRoutes);
app.use('/api/creator-portal', requireDb, creatorPortalRoutes);
app.use('/api/bookings', requireDb, bookingRoutes);
app.use('/api/gift-vouchers', requireDb, giftVoucherRoutes);
app.use('/api/cabins', requireDb, cabinRoutes);
app.use('/api/stays', requireDb, require('./routes/stayRoutes'));
app.use('/api/cabin-types', requireDb, cabinTypeRoutes);
app.use('/api/units', requireDb, unitRoutes);
app.use('/api', requireDb, reviewRoutes);
app.use('/api/admin/login', authLimiter);
app.use('/api/admin', requireDb, adminRoutes);
app.use('/api/admin/reviews', requireDb, adminReviewRoutes);
app.use('/api/admin/cabin-types', requireDb, adminCabinTypeRoutes);
app.use('/api/drafts', allowCraftOrigin, requireDb, draftRoutes);
app.use('/api/email/webhook', emailWebhookRoutes);
app.use('/api/ops', requireDb, opsRoutes);
app.use('/api/internal/sync', requireDb, internalSyncRoutes);
app.use('/api/maintenance', requireDb, maintenanceRoutes);

// Error handling
app.use((err, req, res, _next) => {
  console.error(err.stack);
  res.status(500).json({
    message: 'Something went wrong!',
    error: process.env.NODE_ENV === 'development' ? err.message : 'Internal server error'
  });
});

app.use('*', (req, res) => {
  res.status(404).json({ message: 'Route not found' });
});

// --- S1.7.1 gated API startup ---
// Authoritative: Mongo → authority assert → post-connect workers → listen.
// Shadow/off: no exact-index gate; listen even when Mongo is unavailable.
let server = null;

function startHttpListener() {
  const onListening = () => {
    console.log(`Drift & Dwells Booking Server running on port ${PORT}`);
    console.log(`Health check: http://localhost:${PORT}/api/health`);
    // Precompute chat FAQ embeddings (non-blocking)
    const chatService = require('./services/chatService');
    chatService.warmEmbeddings().catch((err) => console.warn('[chat] Warm failed:', err?.message));
  };
  server = process.env.API_HOST
    ? app.listen(PORT, process.env.API_HOST, onListening)
    : app.listen(PORT, onListening);
  return server;
}

startApiProcess({
  connectDbFn: connectDB,
  assertAuthorityBootFn: assertCabinNightClaimAuthoritativeBootReady,
  assertOwnedCodesIndexBootFn: assertCreatorPartnerOwnedCodesIndexBootReady,
  startHttpListenerFn: startHttpListener,
  startPostConnectRuntimeFn: startPostConnectRuntime,
  processName: 'driftdwells'
}).catch((err) => {
  console.error('[api-startup] fatal:', err?.stack || err?.message || err);
  process.exit(1);
});

// --- Graceful shutdown ---
const shutdown = (signal) => {
  console.log(`${signal} received. Shutting down gracefully...`);
  try {
    const { stopSchedulerWorkerForTest } = require('./services/messaging/schedulerWorker');
    stopSchedulerWorkerForTest();
  } catch (e) {
    console.error('[messaging-worker] Shutdown stop failed:', e?.message || e);
  }
  try {
    const { stopOpsPushSchedulerWorkerForTest } = require('./services/ops/push/opsPushSchedulerWorker');
    stopOpsPushSchedulerWorkerForTest();
  } catch (e) {
    console.error('[ops-push-worker] Shutdown stop failed:', e?.message || e);
  }
  try {
    const {
      stopCheckoutFinalizationWorkerForTest
    } = require('./services/checkout/checkoutFinalizationWorker');
    stopCheckoutFinalizationWorkerForTest();
  } catch (e) {
    console.error('[checkout-finalization-worker] Shutdown stop failed:', e?.message || e);
  }
  try {
    const { stopSmtpHealthSchedulerForTest } = require('./services/email/smtpHealthScheduler');
    stopSmtpHealthSchedulerForTest();
  } catch (e) {
    console.error('[smtp-health] Shutdown stop failed:', e?.message || e);
  }
  try {
    const { stopCheckoutHoldSweeperForTest } = require('./services/locationCheckout/checkoutHoldSweeper');
    stopCheckoutHoldSweeperForTest();
  } catch (e) {
    console.error('[checkout-hold-sweeper] Shutdown stop failed:', e?.message || e);
  }
  const closeHttp = () => {
    const mongoose = require('mongoose');
    mongoose.connection.close(false).then(() => {
      console.log('MongoDB connection closed.');
      process.exit(0);
    }).catch(() => process.exit(0));
  };
  if (server) {
    server.close(closeHttp);
  } else {
    closeHttp();
  }
  setTimeout(() => {
    console.error('Forced shutdown after timeout.');
    process.exit(1);
  }, 10000);
};
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
