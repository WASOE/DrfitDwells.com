/**
 * Ephemeral CI staging. The browser is hard-blocked from production and Stripe.
 * Server-side Stripe API calls go to a deterministic loopback test-mode double.
 * Evidence stores redacted proofs, never a raw clientSecret or recovery token.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { test, expect } = require('@playwright/test');
const {
  LEGAL_ACCEPTANCE_TERMS_VERSION,
  LEGAL_ACCEPTANCE_ACTIVITY_RISK_VERSION,
  LEGAL_ACCEPTANCE_CANCELLATION_POLICY_CODE,
  LEGAL_ACCEPTANCE_CANCELLATION_POLICY_VERSION,
  LEGAL_ACCEPTANCE_CANCELLATION_POLICY_URL,
  LEGAL_ACCEPTANCE_CHECKBOX_1_TEXT_EN_APPROVED,
  LEGAL_ACCEPTANCE_CHECKBOX_2_TEXT
} = require('../../../server/config/legalAcceptance');

const mongoose = require(path.resolve(__dirname, '../../../server/node_modules/mongoose'));

// Always exercise a genuinely bookable future date in CI; fixed historical dates expire.
const CHECK_IN = new Date(Date.now() + 35 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
const CHECK_OUT = new Date(Date.now() + 37 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

function stagingDates(offsetDays) {
  return {
    checkIn: new Date(Date.now() + offsetDays * 24 * 60 * 60 * 1000).toISOString().slice(0, 10),
    checkOut: new Date(Date.now() + (offsetDays + 2) * 24 * 60 * 60 * 1000).toISOString().slice(0, 10)
  };
}
const BLOCKED = /https?:\/\/([^/]*\.)?(driftdwells\.com|stripe\.com)([:/]|$)/;
const STRIPE_CONTROL_BASE = 'http://127.0.0.1:12111';
const STAGING_WEBHOOK_SECRET = 'whsec_ci_staging_local_test';
const EXPECTED_CONTRACT_VERSION = 'checkout-payment-v2-recovery-2';
const EVIDENCE_PATH = process.env.RELEASE_STAGING_EVIDENCE || 'staging-evidence.json';
const RELEASE_SHA = process.env.VITE_FRONTEND_RELEASE || process.env.GITHUB_SHA || '';
const WORKFLOW_RUN_ID = process.env.GITHUB_RUN_ID || '';
const evidence = {
  checks: {},
  steps: []
};

test.describe.configure({ mode: 'serial' });
// Service workers bypass page.route(); the compiled-browser tests must intercept
// Stripe.js deterministically, so block them for this staging spec.
test.use({ serviceWorkers: 'block' });

function writeEvidence() {
  const serialized = JSON.stringify(evidence, null, 2);
  expect(serialized).not.toContain('_secret_');
  expect(serialized).not.toMatch(/sk_(test|live)_/);
  expect(serialized).not.toMatch(/whsec_/);
  fs.writeFileSync(EVIDENCE_PATH, `${serialized}\n`);
}

function stagingBase() {
  const base = process.env.RELEASE_STAGING_BASE_URL;
  if (!base || process.env.RELEASE_STAGING_STRIPE_MODE !== 'test' || process.env.RELEASE_STAGING_ALLOW_PAYMENT_INIT !== '1') {
    throw new Error('BLOCK deployment: isolated staging URL, Stripe test mode, and payment-init approval are required.');
  }
  const host = new URL(base).hostname;
  if (host === 'driftdwells.com' || host === 'www.driftdwells.com' || host.endsWith('.stripe.com')) {
    throw new Error(`BLOCK deployment: refusing staging origin ${host}.`);
  }
  return base.replace(/\/$/, '');
}

function assertIsolated(url) {
  const host = new URL(url).hostname;
  if (host === 'driftdwells.com' || host === 'www.driftdwells.com' || host === 'stripe.com' || host.endsWith('.stripe.com')) {
    throw new Error(`Refusing request to ${host}.`);
  }
}

function redactClientSecret(secret) {
  if (typeof secret !== 'string' || !secret.startsWith('pi_') || !secret.includes('_secret_') || secret.length < 20) {
    throw new Error('PaymentIntent did not return a test-mode client secret.');
  }
  return { redacted: true, prefix: 'pi_', hasTestSecret: true, length: secret.length };
}

function guestInfo() {
  return {
    firstName: 'CI',
    lastName: 'Staging',
    email: 'gate@example.com',
    phone: '+359888000000'
  };
}

function legalAcceptance() {
  return {
    acceptedTermsAndCancellation: true,
    acceptedActivityRisk: true,
    termsVersion: LEGAL_ACCEPTANCE_TERMS_VERSION,
    activityRiskVersion: LEGAL_ACCEPTANCE_ACTIVITY_RISK_VERSION,
    cancellationPolicyCode: LEGAL_ACCEPTANCE_CANCELLATION_POLICY_CODE,
    cancellationPolicyVersion: LEGAL_ACCEPTANCE_CANCELLATION_POLICY_VERSION,
    cancellationPolicyUrl: LEGAL_ACCEPTANCE_CANCELLATION_POLICY_URL,
    checkbox1TextSnapshot: LEGAL_ACCEPTANCE_CHECKBOX_1_TEXT_EN_APPROVED,
    checkbox2TextSnapshot: LEGAL_ACCEPTANCE_CHECKBOX_2_TEXT,
    locale: 'en'
  };
}

function guestPayload(checkoutId, dates = { checkIn: CHECK_IN, checkOut: CHECK_OUT }) {
  return {
    ...(checkoutId ? { checkoutId } : {}),
    checkIn: dates.checkIn,
    checkOut: dates.checkOut,
    adults: 2,
    children: 0,
    guestInfo: guestInfo(),
    legalAcceptance: legalAcceptance(),
    experienceKeys: [],
    quoteDeliveryRequested: false,
    bookingReminderConsent: false,
    marketingConsent: false
  };
}

function makeRequest(page, base) {
  return async (method, pathname, data, extraHeaders = {}) => {
    const url = `${base}${pathname}`;
    assertIsolated(url);
    const headers = { ...extraHeaders };
    if (!headers['accept-encoding']) headers['accept-encoding'] = 'identity';
    if (data !== undefined && !headers['content-type']) headers['content-type'] = 'application/json';
    const response = await page.request.fetch(url, {
      method,
      data: typeof data === 'string' ? data : data !== undefined ? JSON.stringify(data) : undefined,
      headers: Object.keys(headers).length ? headers : undefined,
      timeout: 30000,
      failOnStatusCode: false
    });
    const text = await response.text();
    let body = null;
    try {
      body = JSON.parse(text);
    } catch {
      body = { raw: text };
    }
    return { status: response.status(), body, text };
  };
}

async function fetchAvailableCabin(request, dates) {
  let last = null;
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const availability = await request('GET', `/api/availability?checkIn=${dates.checkIn}&checkOut=${dates.checkOut}&adults=2&children=0`);
    const cabins = availability.body?.data?.cabins || [];
    const cabin = cabins.find((row) => row.name === 'CI Staging Cabin' && row.available === true);
    if (cabin) return { availability, cabin, cabinId: String(cabin._id || cabin.id) };
    last = availability;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return { availability: last, cabin: null, cabinId: null };
}

async function stripeControl(pathname, { method = 'GET', body } = {}) {
  const response = await fetch(`${STRIPE_CONTROL_BASE}${pathname}`, {
    method,
    headers: {
      authorization: 'Bearer sk_test_ci_control',
      ...(body ? { 'content-type': 'application/json' } : {})
    },
    body: body ? JSON.stringify(body) : undefined
  });
  const parsed = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(`Stripe test double control ${method} ${pathname} failed HTTP ${response.status}: ${JSON.stringify(parsed)}`);
  }
  return parsed;
}

function signedStripeWebhookEvent(paymentIntent) {
  const event = {
    id: `evt_ci_${crypto.randomBytes(8).toString('hex')}`,
    object: 'event',
    api_version: '2025-08-27.basil',
    created: Math.floor(Date.now() / 1000),
    livemode: false,
    type: 'payment_intent.succeeded',
    data: {
      object: {
        ...paymentIntent,
        object: 'payment_intent'
      }
    }
  };
  const payload = JSON.stringify(event);
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = crypto
    .createHmac('sha256', STAGING_WEBHOOK_SECRET)
    .update(`${timestamp}.${payload}`)
    .digest('hex');
  return {
    event,
    payload,
    signatureHeader: `t=${timestamp},v1=${signature}`
  };
}

function stripeJsStubSource() {
  return `
    (function () {
      function createStripe() {
        return {
          elements: function () {
            return {
              create: function () {
                var handlers = {};
                var element = {
                  mount: function (el) {
                    if (el) {
                      el.innerHTML = '<div data-testid="staging-payment-element">Staging payment element</div>';
                    }
                    setTimeout(function () {
                      (handlers.ready || []).forEach(function (handler) { handler(); });
                    }, 0);
                    return Promise.resolve();
                  },
                  destroy: function () {},
                  on: function (event, handler) {
                    handlers[event] = handlers[event] || [];
                    handlers[event].push(handler);
                  },
                  update: function () {},
                  blur: function () {}
                };
                this.__element = element;
                return element;
              },
              getElement: function () { return this.__element || null; },
              update: function () {},
              submit: function () { return Promise.resolve({}); },
              fetchUpdates: function () { return Promise.resolve(); }
            };
          },
          confirmPayment: function () {
            if (window.__stagingPaymentResult) {
              return Promise.resolve({ paymentIntent: window.__stagingPaymentResult });
            }
            return Promise.resolve({ error: { message: 'Staging payment element is simulated; no card is charged.' } });
          },
          confirmCardPayment: function () { return Promise.resolve({ error: { message: 'simulated' } }); },
          createPaymentMethod: function () { return Promise.resolve({ error: { message: 'simulated' } }); },
          createToken: function () { return Promise.resolve({}); }
        };
      }
      window.Stripe = createStripe;
      window.Stripe.version = 'v3';
    })();
  `;
}

test.beforeAll(async () => {
  if (!process.env.MONGODB_URI) {
    throw new Error('BLOCK deployment: isolated staging MONGODB_URI is required.');
  }
  await mongoose.connect(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 10000 });
});

test.afterAll(async () => {
  await mongoose.disconnect().catch(() => {});
});

test.beforeEach(async ({ page }) => {
  await page.route(BLOCKED, (route) => route.abort('blockedbyclient'));
  await page.route('https://js.stripe.com/**', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/javascript',
      body: stripeJsStubSource()
    })
  );
});

test('search, quote, capabilities, voucher initiation, and seasonal snapshot', async ({ page }) => {
  const base = stagingBase();
  const request = makeRequest(page, base);

  const health = await request('GET', '/api/health');
  expect(health.status).toBe(200);
  expect(health.body.stripeMode).toBe('test');
  expect(health.body.ciStaging).toMatchObject({
    isolated: true,
    databaseName: 'drift-dwells-ci-staging',
    mongoHost: '127.0.0.1',
    stripeApiHost: '127.0.0.1',
    emailsEnabled: false,
    schedulersEnabled: false,
    runId: process.env.GITHUB_RUN_ID || 'local'
  });

  const { availability, cabin, cabinId } = await fetchAvailableCabin(request, { checkIn: CHECK_IN, checkOut: CHECK_OUT });
  expect(availability.status).toBe(200);
  expect(availability.body.success).toBe(true);
  expect(cabin, 'synthetic cabin must be available').toBeTruthy();

  const capabilities = await request('GET', '/api/bookings/checkout-capabilities');
  expect(capabilities.status).toBe(200);
  expect(capabilities.body).toMatchObject({
    checkoutSessionV2: true,
    finalizeIntentPersist: true,
    finalizeIntentRequiredForPi: true,
    paymentContractVersion: EXPECTED_CONTRACT_VERSION
  });
  const release = process.env.VITE_FRONTEND_RELEASE || process.env.GITHUB_SHA;
  if (release) expect(capabilities.body.frontendReleaseHint).toBe(release);

  const quoteBody = { cabinId, checkIn: CHECK_IN, checkOut: CHECK_OUT, adults: 2, children: 0 };
  const quote = await request('POST', '/api/bookings/quote', quoteBody);
  expect(quote.status).toBe(200);
  expect(quote.body.success).toBe(true);
  expect(quote.body.data.totalPrice).toBe(300);

  const voucherQuote = await request('POST', '/api/gift-vouchers/quote', {
    amountOriginalCents: 2500,
    currency: 'eur',
    deliveryOption: 'send_to_buyer'
  });
  expect(voucherQuote.status).toBe(200);
  expect(voucherQuote.body.success).toBe(true);

  const voucherPayment = await request('POST', '/api/gift-vouchers/create-payment-intent', {
    amountOriginalCents: 2500,
    currency: 'eur',
    deliveryOption: 'send_to_buyer',
    buyerName: 'CI Staging',
    buyerEmail: 'gate@example.com',
    recipientName: 'CI Staging',
    termsAccepted: true
  });
  expect(voucherPayment.status).toBe(200);
  expect(voucherPayment.body.success).toBe(true);
  redactClientSecret(voucherPayment.body.data?.clientSecret);

  evidence.originHost = new URL(base).hostname;
  evidence.stripeMode = health.body.stripeMode;
  evidence.stripeApiHost = health.body.ciStaging.stripeApiHost;
  evidence.databaseName = health.body.ciStaging.databaseName;
  if (/^[a-f0-9]{40}$/.test(RELEASE_SHA)) evidence.sha = RELEASE_SHA;
  if (/^[1-9]\d*$/.test(WORKFLOW_RUN_ID)) evidence.workflowRunId = WORKFLOW_RUN_ID;
  if (process.env.CI === '1' && (!evidence.sha || !evidence.workflowRunId)) {
    throw new Error('CI staging evidence requires the exact release SHA and workflow run id.');
  }
  evidence.responses = [
    { step: 'quote', status: quote.status, success: quote.body.success === true }
  ];
  evidence.checks.availability = true;
  evidence.checks.capabilities = true;
  evidence.checks.contractVersion = capabilities.body.paymentContractVersion;
  evidence.checks.seasonalQuote = quote.body.data.totalPrice === 300;
  evidence.checks.voucher = true;
  evidence.steps.push({ step: 'search-quote-capabilities-voucher', ok: true });
  writeEvidence();
});

test('server authoritative checkout: token bootstrap, finalize-intent, paid webhook, actual POST finalize, replay and recovery auth', async ({ page }) => {
  const base = stagingBase();
  const request = makeRequest(page, base);

  const { cabinId } = await fetchAvailableCabin(request, { checkIn: CHECK_IN, checkOut: CHECK_OUT });
  const quoteBody = { cabinId, checkIn: CHECK_IN, checkOut: CHECK_OUT, adults: 2, children: 0 };

  const quote = await request('POST', '/api/bookings/quote', quoteBody);
  expect(quote.status).toBe(200);
  expect(quote.body.data.totalPrice).toBe(300);

  // First preparation without a checkoutId bootstraps server-issued id + token.
  const bootstrap = await request('POST', '/api/bookings/create-payment-intent', quoteBody);
  expect(bootstrap.status).toBe(409);
  expect(bootstrap.body.code).toBe('FINALIZE_INTENT_REQUIRED');
  const checkoutId = bootstrap.body.details?.checkoutId;
  const recoveryToken = bootstrap.body.details?.recoveryToken;
  expect(checkoutId).toEqual(expect.any(String));
  expect(recoveryToken).toEqual(expect.any(String));
  expect(JSON.stringify(bootstrap.body)).not.toContain('_secret_');

  const noTokenFinalize = await request('PUT', `/api/bookings/checkout-sessions/${checkoutId}/finalize-intent`, {
    ...guestPayload(checkoutId),
    ...quoteBody
  });
  expect(noTokenFinalize.status).toBe(404);
  expect(noTokenFinalize.body.code).toBe('CHECKOUT_SESSION_NOT_FOUND');

  const finalizedIntent = await request(
    'PUT',
    `/api/bookings/checkout-sessions/${checkoutId}/finalize-intent`,
    {
      ...guestPayload(checkoutId),
      ...quoteBody,
      sessionVersion: 1
    },
    { 'X-Checkout-Recovery-Token': recoveryToken }
  );
  expect(finalizedIntent.status).toBe(200, JSON.stringify(finalizedIntent.body));
  expect(finalizedIntent.body.success).toBe(true);
  expect(finalizedIntent.body.finalizeIntentHash).toEqual(expect.any(String));
  expect(finalizedIntent.body.finalizeIntentHash.length).toBeGreaterThan(10);

  const payment = await request(
    'POST',
    '/api/bookings/create-payment-intent',
    {
      ...quoteBody,
      ...guestPayload(checkoutId)
    },
    { 'X-Checkout-Recovery-Token': recoveryToken }
  );
  expect(payment.status).toBe(200, JSON.stringify(payment.body));
  expect(payment.body.success).toBe(true);
  expect(payment.body.flowVersion).toBe('v2');
  expect(payment.body.checkoutId).toBe(checkoutId);
  expect(payment.body.stripeAmountCents).toBe(30000);
  expect(payment.body.canonicalPaymentIntentId).toEqual(expect.any(String));
  expect(payment.body.quoteSnapshotHash).toEqual(expect.any(String));
  const redactedSecret = redactClientSecret(payment.body.clientSecret);
  const paymentIntentId = payment.body.canonicalPaymentIntentId;

  const confirmedPi = await stripeControl(`/__staging/payment_intents/${encodeURIComponent(paymentIntentId)}/confirm`, {
    method: 'POST',
    body: {}
  });
  expect(confirmedPi.status).toBe('succeeded');
  expect(confirmedPi.amount).toBe(30000);
  expect(confirmedPi.metadata.checkoutId).toBe(checkoutId);
  expect(confirmedPi.metadata.quoteSnapshotHash).toBe(payment.body.quoteSnapshotHash);

  const webhook = signedStripeWebhookEvent(confirmedPi);
  const webhookRes = await request('POST', '/api/stripe/webhook', webhook.payload, {
    'content-type': 'application/json',
    'stripe-signature': webhook.signatureHeader
  });
  expect(webhookRes.status).toBe(200, JSON.stringify(webhookRes.body));
  expect(webhookRes.body.received).toBe(true);

  const finalizeBody = {
    checkoutId,
    paymentIntentId,
    ...quoteBody,
    guestInfo: guestInfo(),
    legalAcceptance: legalAcceptance(),
    totalPrice: 300,
    currency: 'eur'
  };
  const created = await request('POST', '/api/bookings', finalizeBody, {
    'X-Checkout-Recovery-Token': recoveryToken
  });
  expect(created.status).toBe(201, JSON.stringify(created.body));
  expect(created.body.success).toBe(true);
  const bookingId = created.body.data.booking._id;
  expect(created.body.data.booking.totalPrice).toBe(300);
  expect(created.body.data.booking.stripePaidAmountCents).toBe(30000);
  expect(created.body.data.booking.checkoutId).toBe(checkoutId);
  expect(created.body.data.booking.stripePaymentIntentId).toBe(paymentIntentId);

  const replay = await request('POST', '/api/bookings', finalizeBody, {
    'X-Checkout-Recovery-Token': recoveryToken
  });
  expect(replay.status).toBe(200, JSON.stringify(replay.body));
  expect(replay.body.idempotentReplay).toBe(true);
  expect(replay.body.data.booking._id).toBe(bookingId);

  // DB-level financial/idempotency/email assertions in the isolated staging DB.
  const db = mongoose.connection.db;
  const bookingRows = await db.collection('bookings').find({
    $or: [{ checkoutId }, { stripePaymentIntentId: paymentIntentId }]
  }).toArray();
  expect(bookingRows).toHaveLength(1);
  expect(String(bookingRows[0]._id)).toBe(String(bookingId));
  expect(bookingRows[0].status).toBe('confirmed');
  expect(bookingRows[0].confirmationEmailSentAt).toBeTruthy();

  const paymentRows = await db.collection('payments').find({ providerReference: paymentIntentId }).toArray();
  expect(paymentRows).toHaveLength(1);
  expect(paymentRows[0].status).toBe('paid');
  expect(paymentRows[0].amount).toBe(300);
  expect(String(paymentRows[0].reservationId)).toBe(String(bookingId));

  const sessionRow = await db.collection('checkoutsessions').findOne({ checkoutId });
  expect(sessionRow.paymentStatus).toBe('paid');
  expect(sessionRow.finalizeStatus).toBe('finalized');
  expect(String(sessionRow.bookingId)).toBe(String(bookingId));
  expect(sessionRow.quoteSnapshot.totalValueCents).toBe(30000);
  expect(sessionRow.quoteSnapshot.ratePlan?.code).toBe('ci-staging-winter');
  expect(sessionRow.recoveryTokenHash).toMatch(/^[a-f0-9]{64}$/);

  const emailStates = await db.collection('emaildeliverystates').find({
    $or: [{ bookingId: bookingRows[0]._id }, { checkoutId }]
  }).toArray();
  expect(emailStates.length).toBeGreaterThanOrEqual(1);

  // Recovery authorization: uniform not-found and no leaked identifiers/PII.
  const noToken = await request('GET', `/api/bookings/checkout-sessions/${checkoutId}/status`);
  expect(noToken.status).toBe(404);
  expect(noToken.body.code).toBe('CHECKOUT_SESSION_NOT_FOUND');
  const wrongToken = await request('GET', `/api/bookings/checkout-sessions/${checkoutId}/status`, undefined, {
    'X-Checkout-Recovery-Token': 'wrong-token-staging'
  });
  expect(wrongToken.status).toBe(404);
  expect(wrongToken.body.code).toBe(noToken.body.code);
  expect(wrongToken.body.message).toBe(noToken.body.message);
  const status = await request('GET', `/api/bookings/checkout-sessions/${checkoutId}/status`, undefined, {
    'X-Checkout-Recovery-Token': recoveryToken
  });
  expect(status.status).toBe(200);
  expect(status.body.status).toBe('confirmed');
  expect(status.body.paymentReceived).toBe(true);
  expect(status.body.bookingId).toBeUndefined();
  expect(status.body.bookingReference).toBeUndefined();
  expect(JSON.stringify(status.body)).not.toMatch(/gate@example\.com|paymentIntent|client_secret|guestInfo|quoteSnapshot/i);

  evidence.responses = [
    ...(evidence.responses || []),
    {
      step: 'finalize-intent',
      status: finalizedIntent.status,
      success: finalizedIntent.body.success === true,
      finalizeIntentHash: finalizedIntent.body.finalizeIntentHash || null
    },
    {
      step: 'create-payment-intent',
      status: payment.status,
      success: payment.body.success === true,
      clientSecret: redactedSecret
    }
  ];
  evidence.lifecycleResponses = [
    { step: 'bootstrap', status: bootstrap.status, success: false, hasServerIssuedId: true, hasRecoveryToken: true },
    { step: 'webhook', status: webhookRes.status, success: webhookRes.body.received === true },
    { step: 'booking-finalize', status: created.status, success: true },
    { step: 'replay', status: replay.status, idempotentReplay: true },
    { step: 'recovery-no-token', status: noToken.status },
    { step: 'recovery-valid-token', status: status.status, state: status.body.status }
  ];
  evidence.checks = {
    ...evidence.checks,
    refusedPaymentBeforeFinalize: true,
    tokenRequiredForFinalize: true,
    seasonalSnapshotMatchesCharge: true,
    oneBookingPerCheckoutAndPi: true,
    oneLinkedPaidPayment: true,
    confirmationEmailRecorded: true,
    recoveryAuthUniformNotFound: true,
    recoveryNoIdentifierLeak: true,
    tokenNeverInEvidence: !JSON.stringify(evidence).includes(recoveryToken)
  };
  evidence.bookingId = String(bookingId);
  evidence.steps.push({ step: 'server-authoritative-checkout', ok: true });
  writeEvidence();
});

test('compiled browser checkout uses server-issued identity and sends recovery token on existing-session sync', async ({ page }) => {
  const base = stagingBase();
  const dates = stagingDates(40);
  await page.goto(`${base}/stays/ci-staging-cabin/confirm?checkIn=${dates.checkIn}&checkOut=${dates.checkOut}&adults=2&children=0`);
  await expect(page.locator('#confirm-first-name')).toBeVisible();
  await page.fill('#confirm-first-name', 'CI');
  await page.fill('#confirm-last-name', 'Browser');
  await page.fill('#confirm-email', 'browser-gate@example.com');
  await page.fill('#confirm-phone', '+359888000001');
  await page.check('#confirm-agreed-to-terms');
  await page.check('#confirm-agreed-to-activity-risk');

  const continueButton = page.getByRole('button', { name: 'Continue to secure payment' });
  await expect(continueButton).toBeEnabled({ timeout: 10000 });

  const requests = [];
  page.on('request', (req) => {
    if (req.url().includes('/api/bookings/create-payment-intent')) {
      requests.push({
        headers: req.headers(),
        postData: req.postData() || ''
      });
    }
  });

  const firstResponsePromise = page.waitForResponse(
    (res) => res.url().includes('/api/bookings/create-payment-intent') && res.request().method() === 'POST'
  );
  await continueButton.click();
  const firstResponse = await firstResponsePromise;
  expect(firstResponse.status()).toBe(200);
  const firstBody = await firstResponse.json();
  expect(firstBody.success).toBe(true);
  expect(firstBody.flowVersion).toBe('v2');
  expect(firstBody.stripeAmountCents).toBe(30000);
  expect(firstBody.checkoutId).toEqual(expect.any(String));
  expect(firstBody.recoveryToken).toEqual(expect.any(String));
  expect(firstBody.canonicalPaymentIntentId).toEqual(expect.any(String));
  expect(requests[0].headers['x-checkout-recovery-token']).toBeUndefined();
  expect(requests[0].postData).not.toContain('"checkoutId"');

  const storedAfterFirst = await page.evaluate(() =>
    JSON.parse(sessionStorage.getItem('confirm-booking-checkout-session-v2') || 'null')
  );
  expect(storedAfterFirst.checkoutId).toBe(firstBody.checkoutId);
  expect(storedAfterFirst.recoveryToken).toBe(firstBody.recoveryToken);
  expect(storedAfterFirst.canonicalPaymentIntentId).toBe(firstBody.canonicalPaymentIntentId);
  expect(storedAfterFirst.clientSecret).toBeUndefined();

  // Reload: restore the server-issued identity and click preparation again.
  // The real compiled Axios client must send the recovery token header on the
  // object payload for the existing checkoutId.
  await page.reload();
  await expect(page.locator('#confirm-first-name')).toBeVisible();
  await page.fill('#confirm-first-name', 'CI');
  await page.fill('#confirm-last-name', 'Browser');
  await page.fill('#confirm-email', 'browser-gate@example.com');
  await page.fill('#confirm-phone', '+359888000001');
  await page.check('#confirm-agreed-to-terms');
  await page.check('#confirm-agreed-to-activity-risk');
  await expect(page.getByRole('button', { name: 'Continue to secure payment' })).toBeEnabled({ timeout: 10000 });

  const secondResponsePromise = page.waitForResponse(
    (res) => res.url().includes('/api/bookings/create-payment-intent') && res.request().method() === 'POST'
  );
  await page.getByRole('button', { name: 'Continue to secure payment' }).click();
  const secondResponse = await secondResponsePromise;
  expect(secondResponse.status()).toBe(200);
  const secondBody = await secondResponse.json();
  expect(secondBody.success).toBe(true);
  expect(secondBody.checkoutId).toBe(firstBody.checkoutId);
  expect(requests.length).toBeGreaterThanOrEqual(2);
  const secondRequest = requests[requests.length - 1];
  expect(secondRequest.headers['x-checkout-recovery-token']).toBe(firstBody.recoveryToken);
  expect(secondRequest.postData).toContain(firstBody.checkoutId);

  // The page must not show the old dead-session restart error. Assert the text
  // is absent (count 0) rather than awaiting an alert element, which would time
  // out precisely because no error banner is rendered.
  await expect(page.getByText('Your checkout session expired or changed')).toHaveCount(0);

  evidence.checks = {
    ...evidence.checks,
    compiledBrowserServerIssuedId: true,
    compiledBrowserTokenHeaderOnExistingSession: true,
    compiledBrowserTokenStoredOnce: true
  };
  evidence.steps.push({ step: 'compiled-browser-token-transmission', ok: true });
  writeEvidence();
});

test('compiled browser truthful recovery panel transitions to confirmed without booking identifier', async ({ page }) => {
  const base = stagingBase();
  const request = makeRequest(page, base);
  const dates = stagingDates(45);

  // Prepare a fresh paid session through the API and simulate payment success.
  const { cabinId } = await fetchAvailableCabin(request, dates);
  const quoteBody = { cabinId, checkIn: dates.checkIn, checkOut: dates.checkOut, adults: 2, children: 0 };

  const prep = await request('POST', '/api/bookings/create-payment-intent', {
    ...quoteBody,
    ...guestPayload(undefined, dates)
  });
  expect(prep.status).toBe(200, JSON.stringify(prep.body));
  const { checkoutId, recoveryToken, canonicalPaymentIntentId, quoteSnapshotHash, sessionVersion } = prep.body;

  const confirmedPi = await stripeControl(`/__staging/payment_intents/${encodeURIComponent(canonicalPaymentIntentId)}/confirm`, {
    method: 'POST',
    body: {}
  });
  const webhook = signedStripeWebhookEvent(confirmedPi);
  const webhookRes = await request('POST', '/api/stripe/webhook', webhook.payload, {
    'content-type': 'application/json',
    'stripe-signature': webhook.signatureHeader
  });
  expect(webhookRes.status).toBe(200);

  const boundary = `v1|cabin|${cabinId}|${dates.checkIn}|${dates.checkOut}`;
  await page.goto(`${base}/stays/ci-staging-cabin/confirm?checkIn=${dates.checkIn}&checkOut=${dates.checkOut}&adults=2&children=0`);
  await expect(page.locator('#confirm-first-name')).toBeVisible();
  await page.evaluate(({ boundaryKey, checkoutId: cid, recoveryToken: token, canonicalPaymentIntentId: pi, quoteSnapshotHash: hash, sessionVersion: ver }) => {
    sessionStorage.setItem('confirm-booking-checkout-session-v2', JSON.stringify({
      checkoutId: cid,
      commercialBoundaryKey: boundaryKey,
      quoteSnapshotHash: hash,
      sessionVersion: ver,
      canonicalPaymentIntentId: pi,
      clientSecretPresent: false,
      voucherRedemptionId: null,
      stripeAmountCents: 30000,
      noPaymentRequired: false,
      recoveryToken: token,
      updatedAt: new Date().toISOString()
    }));
    sessionStorage.setItem(`dd_checkout_recovery_${cid}`, JSON.stringify({
      checkoutId: cid,
      paymentMayHaveSucceeded: true,
      startedAt: new Date().toISOString(),
      guestEmail: 'gate@example.com'
    }));
  }, {
    boundaryKey: boundary,
    checkoutId,
    recoveryToken,
    canonicalPaymentIntentId,
    quoteSnapshotHash,
    sessionVersion
  });
  await page.reload();
  const panel = page.getByTestId('checkout-recovery-panel');
  await expect(panel).toBeVisible({ timeout: 10000 });
  await expect(panel).toHaveAttribute('data-phase', /finalizing|delayed|checking_payment/);

  const finalizeBody = {
    checkoutId,
    paymentIntentId: canonicalPaymentIntentId,
    ...quoteBody,
    guestInfo: guestInfo(),
    legalAcceptance: legalAcceptance(),
    totalPrice: 300,
    currency: 'eur'
  };
  const finalize = await request('POST', '/api/bookings', finalizeBody, {
    'X-Checkout-Recovery-Token': recoveryToken
  });
  expect(finalize.status).toBe(201, JSON.stringify(finalize.body));
  const bookingId = finalize.body.data.booking._id;

  await expect(panel).toHaveAttribute('data-phase', 'confirmed', { timeout: 15000 });
  await expect(panel).toContainText('Your reservation is confirmed');
  await expect(panel).not.toContainText(String(bookingId));
  await expect(panel).not.toContainText('Try payment again');

  // Success page reads the confirmation through the compiled client and API.
  await page.evaluate(({ bid, email }) => {
    sessionStorage.setItem(`dd_booking_guest_${bid}`, email);
  }, { bid: String(bookingId), email: 'gate@example.com' });
  await page.goto(`${base}/booking-success/${bookingId}`);
  await expect(page.getByText(/gate@example\.com|CI|Confirmed|confirmed/i).first()).toBeVisible({ timeout: 15000 });
  const confirmation = await request('GET', `/api/bookings/${bookingId}/confirmation?email=gate@example.com`);
  expect(confirmation.status).toBe(200);
  expect(confirmation.body.success).toBe(true);
  expect(confirmation.body.data.confirmation.bookingId).toBe(String(bookingId));

  evidence.checks = {
    ...evidence.checks,
    recoveryPanelFinalizing: true,
    recoveryPanelConfirmed: true,
    recoveryPanelNoBookingId: true,
    compiledBrowserSuccessPage: true
  };
  evidence.steps.push({ step: 'compiled-browser-truthful-recovery', ok: true });
  writeEvidence();
});

test('pre-B1 session compatibility claim and legacy paid finalization through Apache', async ({ page }) => {
  const base = stagingBase();
  const request = makeRequest(page, base);
  const dates = stagingDates(50);

  const { cabinId } = await fetchAvailableCabin(request, dates);
  const quoteBody = { cabinId, checkIn: dates.checkIn, checkOut: dates.checkOut, adults: 2, children: 0 };

  const prep = await request('POST', '/api/bookings/create-payment-intent', {
    ...quoteBody,
    ...guestPayload(undefined, dates)
  });
  expect(prep.status).toBe(200, JSON.stringify(prep.body));
  const { checkoutId, canonicalPaymentIntentId } = prep.body;

  // Simulate a pre-B1 session: no recoveryTokenHash.
  await mongoose.connection.db.collection('checkoutsessions').updateOne(
    { checkoutId },
    { $unset: { recoveryTokenHash: '' } }
  );

  const oldTokenStatus = await request('GET', `/api/bookings/checkout-sessions/${checkoutId}/status`, undefined, {
    'X-Checkout-Recovery-Token': prep.body.recoveryToken
  });
  expect(oldTokenStatus.status).toBe(404);

  const wrongClaim = await request('POST', `/api/bookings/checkout-sessions/${checkoutId}/recovery-token`, {
    paymentIntentId: 'pi_wrong_legacy'
  });
  expect(wrongClaim.status).toBe(404);
  expect(wrongClaim.body.code).toBe('CHECKOUT_SESSION_NOT_FOUND');

  const claim = await request('POST', `/api/bookings/checkout-sessions/${checkoutId}/recovery-token`, {
    paymentIntentId: canonicalPaymentIntentId
  });
  expect(claim.status).toBe(200, JSON.stringify(claim.body));
  expect(claim.body.success).toBe(true);
  expect(claim.body.recoveryToken).toEqual(expect.any(String));
  const secondClaim = await request('POST', `/api/bookings/checkout-sessions/${checkoutId}/recovery-token`, {
    paymentIntentId: canonicalPaymentIntentId
  });
  expect(secondClaim.status).toBe(404);

  const status = await request('GET', `/api/bookings/checkout-sessions/${checkoutId}/status`, undefined, {
    'X-Checkout-Recovery-Token': claim.body.recoveryToken
  });
  expect(status.status).toBe(200);
  expect(status.body.status).toBe('checking_payment');

  const confirmedPi = await stripeControl(`/__staging/payment_intents/${encodeURIComponent(canonicalPaymentIntentId)}/confirm`, {
    method: 'POST',
    body: {}
  });
  const webhook = signedStripeWebhookEvent(confirmedPi);
  const webhookRes = await request('POST', '/api/stripe/webhook', webhook.payload, {
    'content-type': 'application/json',
    'stripe-signature': webhook.signatureHeader
  });
  expect(webhookRes.status).toBe(200);

  const finalize = await request('POST', '/api/bookings', {
    checkoutId,
    paymentIntentId: canonicalPaymentIntentId,
    ...quoteBody,
    guestInfo: guestInfo(),
    legalAcceptance: legalAcceptance(),
    totalPrice: 300,
    currency: 'eur'
  }, { 'X-Checkout-Recovery-Token': claim.body.recoveryToken });
  expect(finalize.status).toBe(201, JSON.stringify(finalize.body));
  expect(finalize.body.data.booking.checkoutId).toBe(checkoutId);
  expect(await mongoose.connection.db.collection('bookings').countDocuments({ checkoutId })).toBe(1);

  evidence.checks = {
    ...evidence.checks,
    legacySessionNeedsPiProofClaim: true,
    legacySessionClaimOnceOnly: true,
    legacyPaidFinalizeThroughPost: true
  };
  evidence.steps.push({ step: 'legacy-session-compatibility', ok: true });
  writeEvidence();
});

test('compiled browser finalization posts the matching recovery token', async ({ page }) => {
  const base = stagingBase();
  const dates = stagingDates(60);
  await page.goto(`${base}/stays/ci-staging-cabin/confirm?checkIn=${dates.checkIn}&checkOut=${dates.checkOut}&adults=2&children=0`);
  await expect(page.locator('#confirm-first-name')).toBeVisible();
  await page.fill('#confirm-first-name', 'CI');
  await page.fill('#confirm-last-name', 'Finalize');
  await page.fill('#confirm-email', 'browser-finalize@example.com');
  await page.fill('#confirm-phone', '+359888000001');
  await page.check('#confirm-agreed-to-terms');
  await page.check('#confirm-agreed-to-activity-risk');

  const prepResponsePromise = page.waitForResponse(
    (res) => res.url().includes('/api/bookings/create-payment-intent') && res.request().method() === 'POST'
  );
  await page.getByRole('button', { name: 'Continue to secure payment' }).click();
  const prepResponse = await prepResponsePromise;
  expect(prepResponse.status()).toBe(200);
  const prepBody = await prepResponse.json();
  expect(prepBody.recoveryToken).toEqual(expect.any(String));
  expect(prepBody.canonicalPaymentIntentId).toEqual(expect.any(String));

  await page.evaluate((id) => {
    window.__stagingPaymentResult = { id, status: 'succeeded' };
  }, prepBody.canonicalPaymentIntentId);

  const finalizeRequests = [];
  page.on('request', (req) => {
    if (req.method() === 'POST' && new URL(req.url()).pathname === '/api/bookings') {
      finalizeRequests.push({ headers: req.headers(), postData: req.postData() || '' });
    }
  });
  const finalizeRequestPromise = page.waitForRequest(
    (req) => req.method() === 'POST' && new URL(req.url()).pathname === '/api/bookings'
  );
  const payButton = page.getByRole('button', { name: /confirm and pay/i });
  await expect(payButton).toBeEnabled({ timeout: 15000 });
  await payButton.click();
  await finalizeRequestPromise;
  expect(finalizeRequests).toHaveLength(1);
  expect(finalizeRequests[0].headers['x-checkout-recovery-token']).toBe(prepBody.recoveryToken);
  expect(JSON.parse(finalizeRequests[0].postData).checkoutId).toBe(prepBody.checkoutId);
  evidence.checks = {
    ...evidence.checks,
    compiledBrowserFinalizeTokenHeader: true,
    compiledBrowserFinalizeTokenMatchesCheckoutId: true
  };
  writeEvidence();
});

test('compiled browser redirect recovery finalizes with the matching recovery token', async ({ page }) => {
  const base = stagingBase();
  const request = makeRequest(page, base);
  const dates = stagingDates(55);
  const { cabinId } = await fetchAvailableCabin(request, dates);
  const quoteBody = { cabinId, checkIn: dates.checkIn, checkOut: dates.checkOut, adults: 2, children: 0 };
  const prep = await request('POST', '/api/bookings/create-payment-intent', {
    ...quoteBody,
    ...guestPayload(undefined, dates)
  });
  expect(prep.status).toBe(200, JSON.stringify(prep.body));
  const { checkoutId, recoveryToken, canonicalPaymentIntentId, quoteSnapshotHash, sessionVersion } = prep.body;
  const confirmedPi = await stripeControl(`/__staging/payment_intents/${encodeURIComponent(canonicalPaymentIntentId)}/confirm`, {
    method: 'POST',
    body: {}
  });
  expect(confirmedPi.status).toBe('succeeded');

  await page.goto(`${base}/checkout`);
  await page.evaluate((state) => {
    sessionStorage.setItem('confirm-booking-checkout-session-v2', JSON.stringify({
      checkoutId: state.checkoutId,
      commercialBoundaryKey: state.boundary,
      quoteSnapshotHash: state.quoteSnapshotHash,
      sessionVersion: state.sessionVersion,
      canonicalPaymentIntentId: state.canonicalPaymentIntentId,
      recoveryToken: state.recoveryToken,
      clientSecretPresent: false,
      voucherRedemptionId: null,
      stripeAmountCents: 30000,
      noPaymentRequired: false,
      updatedAt: new Date().toISOString()
    }));
    sessionStorage.setItem('confirm-booking-pending', JSON.stringify({
      flowVersion: 'v2',
      checkoutId: state.checkoutId,
      canonicalPaymentIntentId: state.canonicalPaymentIntentId,
      formData: {
        firstName: 'CI',
        lastName: 'Redirect',
        email: 'redirect-gate@example.com',
        phone: '+359888000001',
        agreedToTerms: true,
        agreedToActivityRisk: true,
        specialRequests: ''
      },
      checkIn: state.checkIn,
      checkOut: state.checkOut,
      adults: 2,
      children: 0,
      experiences: [],
      bookingEntityType: 'cabin',
      bookingEntityId: state.cabinId,
      legalCancellationPolicy: null,
      noPaymentRequired: false
    }));
  }, {
    checkoutId,
    recoveryToken,
    canonicalPaymentIntentId,
    quoteSnapshotHash,
    sessionVersion,
    cabinId,
    checkIn: dates.checkIn,
    checkOut: dates.checkOut,
    boundary: `v1|cabin|${cabinId}|${dates.checkIn}|${dates.checkOut}`
  });

  const finalizeRequestPromise = page.waitForRequest(
    (req) => req.method() === 'POST' && new URL(req.url()).pathname === '/api/bookings'
  );
  const finalizeResponsePromise = page.waitForResponse(
    (res) => res.request().method() === 'POST' && new URL(res.url()).pathname === '/api/bookings'
  );
  await page.goto(
    `${base}/stays/ci-staging-cabin/confirm?payment_intent=${encodeURIComponent(canonicalPaymentIntentId)}` +
      `&payment_intent_client_secret=pi_redirect_placeholder_secret` +
      `&redirect_status=succeeded&checkIn=${dates.checkIn}&checkOut=${dates.checkOut}&adults=2&children=0`
  );
  const finalizeRequest = await finalizeRequestPromise;
  expect(finalizeRequest.headers()['x-checkout-recovery-token']).toBe(recoveryToken);
  expect(JSON.parse(finalizeRequest.postData()).checkoutId).toBe(checkoutId);
  const finalizeResponse = await finalizeResponsePromise;
  const finalizeBody = await finalizeResponse.json().catch(() => ({}));
  // The recovery POST must be authorized; a 409 here is the domain's paid-review
  // outcome for the staging fixture, never a 404/401 authorization failure.
  expect([201, 409]).toContain(finalizeResponse.status());
  if (finalizeResponse.status() === 409) {
    expect(finalizeBody.requiresManualReview).toBe(true);
  }
  evidence.checks = { ...evidence.checks, compiledBrowserRedirectFinalizeToken: true };
  writeEvidence();
});

test('checkout navigation stays on the isolated origin', async ({ page }) => {
  const base = stagingBase();
  const search = `${base}/search?checkIn=${CHECK_IN}&checkOut=${CHECK_OUT}&adults=2&children=0`;
  assertIsolated(search);
  await page.goto(search);
  await expect(page.getByText('CI Staging Cabin')).toBeVisible();
  await page.reload();
  await expect(page).toHaveURL(/\/search(\?|$)/);
  expect(new URL(page.url()).hostname).not.toBe('driftdwells.com');

  await page.goto(`${base}/checkout?stay=1`);
  await page.reload();
  await expect(page).toHaveURL(/\/checkout(\?|$)/);

  await page.goto(`${base}/stays/ci-staging-cabin/confirm?checkIn=${CHECK_IN}&checkOut=${CHECK_OUT}&adults=2`);
  await expect(page).not.toHaveURL(/\/$/);
  await expect(page).toHaveURL(/\/stays\/ci-staging-cabin\/confirm/);

  await page.goto(`${base}/gift-vouchers`);
  await expect(page).toHaveURL(/\/gift-vouchers\/?(?:\?|$)/);
  expect(new URL(page.url()).hostname).not.toBe('driftdwells.com');
});
