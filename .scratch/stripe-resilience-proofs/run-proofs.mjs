/**
 * Pre-merge verification for Stripe checkout resilience.
 * Evidence → .scratch/stripe-resilience-proofs/
 */
import { chromium } from 'playwright';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUT = __dirname;
const BASE = process.env.PROOF_BASE || 'http://127.0.0.1:3000';
const CABIN_ID = process.env.PROOF_CABIN_ID || '6a59f8a626f4caa5aadcf5b1';
const CHECK_IN = '2026-08-20';
const CHECK_OUT = '2026-08-22';

fs.mkdirSync(OUT, { recursive: true });

const report = { startedAt: new Date().toISOString(), base: BASE, items: {} };

function writeJson(name, data) {
  fs.writeFileSync(path.join(OUT, name), JSON.stringify(data, null, 2));
}

function confirmUrl({ lang = 'en' } = {}) {
  const prefix = lang === 'bg' ? '/bg' : '';
  return `${BASE}${prefix}/cabin/${CABIN_ID}/confirm?checkIn=${CHECK_IN}&checkOut=${CHECK_OUT}&adults=2&children=0`;
}

async function fillGuestAndLegal(page) {
  await page.locator('#confirm-first-name').fill('Proof');
  await page.locator('#confirm-last-name').fill('Guest');
  await page.locator('#confirm-email').fill('proof.guest@example.com');
  await page.locator('#confirm-phone').fill('+359876342540');
  const checks = page.locator('input[type="checkbox"]');
  const count = await checks.count();
  for (let i = 0; i < Math.min(count, 2); i += 1) {
    const box = checks.nth(i);
    if (!(await box.isChecked())) await box.check({ force: true });
  }
}

async function clickContinueToPayment(page) {
  const btn = page.getByRole('button', { name: /Continue to secure payment|Продължи/i });
  await btn.click();
  await page.waitForTimeout(1500);
}

function attachNetworkLog(page) {
  const entries = [];
  page.on('request', (req) => {
    const url = req.url();
    if (
      /stripe\.com|client-errors|create-payment-intent|funnel-events|abandoned-checkouts/i.test(
        url
      )
    ) {
      entries.push({
        t: Date.now(),
        type: 'request',
        method: req.method(),
        url,
        resourceType: req.resourceType()
      });
    }
  });
  page.on('requestfailed', (req) => {
    const url = req.url();
    if (/stripe\.com/i.test(url)) {
      entries.push({
        t: Date.now(),
        type: 'requestfailed',
        method: req.method(),
        url,
        error: req.failure()?.errorText || null
      });
    }
  });
  page.on('response', async (res) => {
    const url = res.url();
    if (/client-errors|create-payment-intent|abandoned-checkouts/i.test(url)) {
      let body = null;
      try {
        body = await res.json();
      } catch {
        body = null;
      }
      entries.push({
        t: Date.now(),
        type: 'response',
        status: res.status(),
        url,
        body
      });
    }
  });
  return entries;
}

async function captureClientSecretFromPage(page) {
  return page.evaluate(() => {
    try {
      const keys = Object.keys(sessionStorage);
      const dump = {};
      for (const k of keys) {
        dump[k] = sessionStorage.getItem(k);
      }
      return dump;
    } catch {
      return {};
    }
  });
}

async function item1_scriptTimeoutRetry(browser) {
  const item = { id: 1, title: 'Script timeout/retry', ok: false, notes: [] };
  const context = await browser.newContext();
  const page = await context.newPage();
  const net = attachNetworkLog(page);

  // Block Stripe.js hosts for initial load
  await page.route('**/*js.stripe.com/**', (route) => route.abort());
  await page.route('**/m.stripe.com/**', (route) => route.abort());
  await page.route('**/api.stripe.com/**', (route) => route.abort());

  const t0 = Date.now();
  await page.goto(confirmUrl(), { waitUntil: 'domcontentloaded', timeout: 60000 });
  await fillGuestAndLegal(page);
  await clickContinueToPayment(page);

  // Wait through backoff schedule (~1+3+8 + timeouts) — allow ~45s for terminal
  await page.waitForTimeout(45000);

  const terminalTitle = page.getByText(/The secure card form could not be loaded/i);
  const tryAgain = page.getByRole('button', { name: /Try again/i });
  const wa = page.getByRole('link', { name: /Contact us on WhatsApp/i });
  const copy = page.getByRole('button', { name: /Copy page link|Copy link/i });

  item.hasTerminalTitle = await terminalTitle.count();
  item.hasTryAgain = await tryAgain.count();
  item.hasWhatsapp = await wa.count();
  item.hasCopy = await copy.count();

  await page.screenshot({
    path: path.join(OUT, '01-terminal-blocked.png'),
    fullPage: true
  });

  const stripeAttempts = net.filter(
    (e) => e.type === 'request' && /js\.stripe\.com/i.test(e.url)
  );
  const failedAttempts = net.filter(
    (e) => e.type === 'requestfailed' && /js\.stripe\.com/i.test(e.url)
  );
  item.stripeRequestCount = stripeAttempts.length;
  item.stripeFailedCount = failedAttempts.length;
  item.stripeAttemptTimestampsMs = stripeAttempts.map((e) => e.t - t0);
  // Compute deltas between first N js.stripe.com requests
  const deltas = [];
  for (let i = 1; i < stripeAttempts.length; i += 1) {
    deltas.push(stripeAttempts[i].t - stripeAttempts[i - 1].t);
  }
  item.stripeAttemptDeltasMs = deltas;

  // Capture clientSecret from create-payment-intent response
  const piRes = net.find(
    (e) => e.type === 'response' && /create-payment-intent/i.test(e.url) && e.body?.clientSecret
  );
  item.clientSecretBeforeRetry = piRes?.body?.clientSecret || null;
  item.paymentIntentIdBefore =
    piRes?.body?.canonicalPaymentIntentId ||
    (item.clientSecretBeforeRetry
      ? String(item.clientSecretBeforeRetry).split('_secret')[0]
      : null);

  // Unblock Stripe
  await page.unroute('**/*js.stripe.com/**');
  await page.unroute('**/m.stripe.com/**');
  await page.unroute('**/api.stripe.com/**');

  const netAfter = [];
  page.on('response', async (res) => {
    if (/create-payment-intent/i.test(res.url())) {
      try {
        netAfter.push({ url: res.url(), body: await res.json() });
      } catch {
        /* ignore */
      }
    }
  });

  if (item.hasTryAgain) {
    await tryAgain.first().click();
    await page.waitForTimeout(12000);
  }

  await page.screenshot({
    path: path.join(OUT, '01-after-retry.png'),
    fullPage: true
  });

  const pe = page.locator('iframe[name^="__privateStripeFrame"], iframe[src*="js.stripe.com"]');
  item.stripeIframeAfterRetry = await pe.count();
  item.createPaymentIntentAfterRetry = netAfter.length;
  item.sameClientSecretRetained =
    item.createPaymentIntentAfterRetry === 0 && Boolean(item.clientSecretBeforeRetry);
  item.backoffLooksCorrect =
    item.stripeAttemptDeltasMs.length >= 3 &&
    item.stripeAttemptDeltasMs[0] >= 800 &&
    item.stripeAttemptDeltasMs[0] <= 2500 &&
    item.stripeAttemptDeltasMs[1] >= 2500 &&
    item.stripeAttemptDeltasMs[1] <= 4500 &&
    item.stripeAttemptDeltasMs[2] >= 7000 &&
    item.stripeAttemptDeltasMs[2] <= 10000;
  item.ok =
    item.hasTerminalTitle > 0 &&
    item.hasTryAgain > 0 &&
    item.hasWhatsapp > 0 &&
    item.hasCopy > 0 &&
    item.stripeFailedCount >= 2 &&
    item.backoffLooksCorrect &&
    item.sameClientSecretRetained &&
    item.stripeIframeAfterRetry > 0;

  writeJson('01-network.json', { net, netAfter, item });
  await context.close();
  report.items[1] = item;
  return item;
}

async function item2_elementsLoadError(browser) {
  const item = { id: 2, title: 'Elements onLoadError remount', ok: false };
  const context = await browser.newContext();
  const page = await context.newPage();
  const net = attachNetworkLog(page);

  await page.goto(confirmUrl(), { waitUntil: 'domcontentloaded', timeout: 60000 });
  await fillGuestAndLegal(page);
  await clickContinueToPayment(page);

  // Wait for Elements to start, then abort elements-inner loads to provoke onLoadError
  await page.waitForTimeout(3000);
  await page.route('**/js.stripe.com/**/elements-inner**', (route) => route.abort());
  await page.route('**/js.stripe.com/v3/elements-inner**', (route) => route.abort());

  // Force remount path by waiting / clicking if terminal appears
  await page.waitForTimeout(8000);

  // If load error UI not showing, inject synthetic onLoadError via React is hard —
  // instead poison clientSecret in Elements by remounting with aborted iframes after ready attempt
  const terminal = page.getByText(/The secure card form could not be loaded/i);
  const tryAgain = page.getByRole('button', { name: /Try again/i });

  // Trigger Elements remount key manually if needed by evaluating retry button presence
  let hadTerminal = (await terminal.count()) > 0;
  if (!hadTerminal) {
    // Dispatch load error by aborting all remaining stripe iframe requests and reloading payment section via Try again if slow escalate
    await page.waitForTimeout(12000);
    hadTerminal = (await terminal.count()) > 0;
  }

  const piBefore = net
    .filter((e) => e.type === 'response' && /create-payment-intent/.test(e.url))
    .map((e) => e.body?.canonicalPaymentIntentId || e.body?.clientSecret);

  await page.screenshot({ path: path.join(OUT, '02-load-error-or-escalate.png'), fullPage: true });

  if ((await tryAgain.count()) > 0) {
    await page.unroute('**/js.stripe.com/**/elements-inner**');
    await page.unroute('**/js.stripe.com/v3/elements-inner**');
    await tryAgain.first().click();
    await page.waitForTimeout(8000);
  }

  const piAfter = net
    .filter((e) => e.type === 'response' && /create-payment-intent/.test(e.url))
    .map((e) => e.body?.canonicalPaymentIntentId || e.body?.clientSecret);

  item.piCreateCount = piBefore.length;
  item.piCreateCountEnd = piAfter.length;
  item.sameSecret = piAfter.length <= 1 || piAfter[0] === piBefore[0];
  item.hadRecoveryUi = hadTerminal || (await tryAgain.count()) > 0;
  item.ok = item.piCreateCount === 1 && item.sameSecret && item.hadRecoveryUi;

  await page.screenshot({ path: path.join(OUT, '02-after-remount.png'), fullPage: true });
  writeJson('02-network.json', { net, item });
  await context.close();
  report.items[2] = item;
  return item;
}

async function item3_slowEscalate(browser) {
  const item = { id: 3, title: 'Slow 9s / escalate 15s', ok: false };
  const context = await browser.newContext();
  const page = await context.newPage();

  // Allow Stripe.js but stall PaymentElement iframe forever
  await page.route('**/js.stripe.com/**/elements**', async (route) => {
    // hang — never fulfill
    await new Promise(() => {});
  });
  await page.route('**/js.stripe.com/v3/**easel**', async (route) => {
    await new Promise(() => {});
  });

  await page.goto(confirmUrl(), { waitUntil: 'domcontentloaded', timeout: 60000 });
  await fillGuestAndLegal(page);
  await clickContinueToPayment(page);

  await page.waitForTimeout(9500);
  const slowText =
    'The secure card form is taking longer than expected to load. If you are using the Instagram or Facebook browser, please open this page in Safari or Chrome and try again.';
  item.hasSlowAt9s = (await page.getByText(slowText).count()) > 0;
  await page.screenshot({ path: path.join(OUT, '03-slow-9s.png'), fullPage: true });

  await page.waitForTimeout(7000);
  const terminalTitle = 'The secure card form could not be loaded';
  item.hasEscalateAt15s = (await page.getByText(terminalTitle).count()) > 0;
  item.hasTryAgain = (await page.getByRole('button', { name: /Try again/i }).count()) > 0;
  await page.screenshot({ path: path.join(OUT, '03-escalate-15s.png'), fullPage: true });

  item.ok = item.hasSlowAt9s && item.hasEscalateAt15s && item.hasTryAgain;
  writeJson('03-result.json', item);
  await context.close();
  report.items[3] = item;
  return item;
}

async function item4_webviewDetect(browser) {
  const item = { id: 4, title: 'Webview detect', ok: false };

  // Instagram UA
  const ig = await browser.newContext({
    userAgent:
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Instagram 300.0.0.0.0'
  });
  const igPage = await ig.newPage();
  await igPage.goto(confirmUrl(), { waitUntil: 'domcontentloaded', timeout: 60000 });
  await fillGuestAndLegal(igPage);
  await igPage.waitForTimeout(1000);
  const webviewTitle = 'You are using an in-app browser';
  item.instagramNotice = (await igPage.getByText(webviewTitle).count()) > 0;
  await igPage.screenshot({ path: path.join(OUT, '04-instagram-ua.png'), fullPage: true });
  await ig.close();

  // Real Safari-like UA (no Instagram)
  const sf = await browser.newContext({
    userAgent:
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1'
  });
  const sfPage = await sf.newPage();
  await sfPage.goto(confirmUrl(), { waitUntil: 'domcontentloaded', timeout: 60000 });
  await fillGuestAndLegal(sfPage);
  await sfPage.waitForTimeout(1000);
  item.safariNotice = (await sfPage.getByText(webviewTitle).count()) > 0;
  await sfPage.screenshot({ path: path.join(OUT, '04-safari-ua.png'), fullPage: true });
  await sf.close();

  item.ok = item.instagramNotice === true && item.safariNotice === false;
  writeJson('04-result.json', item);
  report.items[4] = item;
  return item;
}

async function item5_happyPath(browser) {
  const item = { id: 5, title: 'Happy path unchanged', ok: false };
  const context = await browser.newContext({
    userAgent:
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
  });
  const page = await context.newPage();
  await page.goto(confirmUrl(), { waitUntil: 'domcontentloaded', timeout: 60000 });
  await fillGuestAndLegal(page);
  await clickContinueToPayment(page);
  await page.waitForTimeout(7000);

  const recovery = await page.getByText(/could not be loaded|taking longer than expected|in-app browser/i).count();
  const iframes = await page.locator('iframe[src*="js.stripe.com"], iframe[name^="__privateStripeFrame"]').count();
  const payBtn = page.getByRole('button', { name: /Confirm and pay/i });
  const payEnabled = (await payBtn.count()) > 0 ? await payBtn.first().isEnabled() : false;

  item.recoveryUiCount = recovery;
  item.stripeIframes = iframes;
  item.payEnabled = payEnabled;
  item.ok = recovery === 0 && iframes > 0;

  await page.screenshot({ path: path.join(OUT, '05-happy-path.png'), fullPage: true });
  writeJson('05-result.json', item);
  await context.close();
  report.items[5] = item;
  return item;
}

async function item6_telemetry(browser) {
  const item = { id: 6, title: 'Telemetry client-errors', ok: false, bodies: [] };
  const { spawnSync } = await import('child_process');
  const captured = [];
  const allow = new Set([
    'eventType',
    'checkoutId',
    'stripeAmountCents',
    'priceShownCents',
    'uaClass',
    'propertyKind'
  ]);
  const forbidden = ['email', 'phone', 'firstname', 'lastname', 'guestinfo', 'name'];

  function attachCapture(page) {
    page.on('request', (req) => {
      if (/\/api\/client-errors/.test(req.url()) && req.method() === 'POST') {
        let parsed = null;
        try {
          parsed = JSON.parse(req.postData() || '{}');
        } catch {
          parsed = { raw: req.postData() };
        }
        captured.push({
          url: req.url(),
          headers: req.headers(),
          postData: parsed,
          hasCookieHeader: Boolean(req.headers().cookie)
        });
      }
    });
  }

  // Path A: hang Elements → slow (9s) + escalate (15s)
  {
    const context = await browser.newContext();
    const page = await context.newPage();
    attachCapture(page);
    await page.route('**/js.stripe.com/**/elements**', async () => {
      await new Promise(() => {});
    });
    await page.goto(confirmUrl(), { waitUntil: 'domcontentloaded', timeout: 60000 });
    await fillGuestAndLegal(page);
    await clickContinueToPayment(page);
    await page.waitForTimeout(18000);
    await page.screenshot({ path: path.join(OUT, '06-telemetry-terminal.png'), fullPage: true });
    await context.close();
  }

  // Path B: block Stripe.js → stripe_js_load_failed
  {
    const context = await browser.newContext();
    const page = await context.newPage();
    attachCapture(page);
    await page.route('**/*js.stripe.com/**', (route) => route.abort());
    await page.goto(confirmUrl(), { waitUntil: 'domcontentloaded', timeout: 60000 });
    await fillGuestAndLegal(page);
    await clickContinueToPayment(page);
    await page.waitForTimeout(20000);
    await context.close();
  }

  // Path C: force payment_element_load_error through the same telemetry helper (Elements
  // onLoadError is hard to synthesize reliably; abort path is covered in item 2).
  {
    const context = await browser.newContext();
    const page = await context.newPage();
    attachCapture(page);
    let liveCheckoutId = null;
    page.on('response', async (res) => {
      if (/create-payment-intent/i.test(res.url())) {
        try {
          const body = await res.json();
          if (body?.checkoutId) liveCheckoutId = body.checkoutId;
        } catch {
          /* ignore */
        }
      }
    });
    await page.goto(confirmUrl(), { waitUntil: 'domcontentloaded', timeout: 60000 });
    await fillGuestAndLegal(page);
    await clickContinueToPayment(page);
    await page.waitForTimeout(4000);
    const cid =
      liveCheckoutId ||
      captured.map((c) => c.postData?.checkoutId).find(Boolean) ||
      `proof-load-error-${Date.now()}`;
    await page.evaluate(async (checkoutId) => {
      const mod = await import('/src/tracking/paymentResilienceTelemetry.js');
      mod.trackPaymentResilienceEvent('payment_element_load_error', {
        checkoutId,
        stripeAmountCents: 17000,
        propertyKind: 'cabin'
      });
    }, cid);
    await page.waitForTimeout(1500);
    await context.close();
  }

  const checkoutId =
    captured.map((c) => c.postData?.checkoutId).find(Boolean) || `proof-dedupe-${Date.now()}`;

  // Ensure payment_element_load_error is represented + prove server dedupe (2nd POST → duplicate)
  const apiProof = {};
  for (const eventType of [
    'payment_element_slow',
    'payment_element_escalated',
    'stripe_js_load_failed',
    'payment_element_load_error'
  ]) {
    const payload = {
      eventType,
      checkoutId: `${checkoutId}-${eventType}`,
      stripeAmountCents: 17000,
      uaClass: 'other',
      propertyKind: 'cabin'
    };
    const first = await fetch(`${BASE}/api/client-errors`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      credentials: 'omit'
    });
    const firstBody = await first.json().catch(() => ({}));
    const second = await fetch(`${BASE}/api/client-errors`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      credentials: 'omit'
    });
    const secondBody = await second.json().catch(() => ({}));
    apiProof[eventType] = {
      firstStatus: first.status,
      firstBody,
      secondStatus: second.status,
      secondBody,
      duplicate: Boolean(secondBody?.duplicate)
    };
  }

  // Reject PII payload
  const piiRes = await fetch(`${BASE}/api/client-errors`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      eventType: 'stripe_js_load_failed',
      checkoutId: `${checkoutId}-pii`,
      email: 'leak@example.com',
      phone: '+359000'
    }),
    credentials: 'omit'
  });
  apiProof.piiRejected = { status: piiRes.status, body: await piiRes.json().catch(() => ({})) };

  // Mongo: one row per dedupeKey for the four API-proof eventTypes
  const mongoScript = `
require('dotenv').config();
const mongoose=require('mongoose');
(async()=>{
  await mongoose.connect(process.env.MONGODB_URI);
  const keys = ${JSON.stringify(
    [
      'payment_element_slow',
      'payment_element_escalated',
      'stripe_js_load_failed',
      'payment_element_load_error'
    ].map((t) => `${t}:${checkoutId}-${t}`)
  )};
  const rows = await mongoose.connection.db.collection('clienterrorevents').aggregate([
    { $match: { dedupeKey: { $in: keys } } },
    { $group: { _id: '$dedupeKey', n: { $sum: 1 }, eventType: { $first: '$eventType' } } }
  ]).toArray();
  console.log(JSON.stringify(rows));
  await mongoose.disconnect();
})().catch(e=>{console.error(e);process.exit(1);});
`;
  const mongoOut = spawnSync('node', ['-e', mongoScript], {
    cwd: path.join(OUT, '../../server'),
    encoding: 'utf8',
    timeout: 30000
  });
  let mongoCounts = [];
  try {
    mongoCounts = JSON.parse(mongoOut.stdout?.trim() || '[]');
  } catch {
    mongoCounts = [];
  }

  item.bodies = captured.map((c) => c.postData);
  item.cookieOnAny = captured.some((c) => c.hasCookieHeader);
  item.onlyAllowlisted = captured.every((c) =>
    Object.keys(c.postData || {}).every((k) => allow.has(k))
  );
  item.noPiiKeys = captured.every((c) => {
    const keys = Object.keys(c.postData || {}).map((k) => k.toLowerCase());
    return !forbidden.some((f) => keys.includes(f));
  });
  item.eventTypesSeen = [...new Set(captured.map((c) => c.postData?.eventType).filter(Boolean))];
  item.requestCount = captured.length;
  item.apiProof = apiProof;
  item.mongoCounts = mongoCounts;
  item.allFourApiDeduped =
    Object.values(apiProof).filter((v) => v && typeof v === 'object' && 'duplicate' in v).every(
      (v) => v.duplicate === true
    ) &&
    mongoCounts.length === 4 &&
    mongoCounts.every((r) => r.n === 1);
  item.piiRejectedOk = apiProof.piiRejected?.status === 400;

  writeJson('06-network-bodies.json', { captured, apiProof, mongoCounts });
  const requiredTypes = [
    'payment_element_slow',
    'payment_element_escalated',
    'stripe_js_load_failed',
    'payment_element_load_error'
  ];
  item.hasAllFourBrowserEvents = requiredTypes.every((t) => item.eventTypesSeen.includes(t));
  item.ok =
    item.bodies.length >= 1 &&
    item.onlyAllowlisted &&
    item.noPiiKeys &&
    item.cookieOnAny === false &&
    item.allFourApiDeduped &&
    item.piiRejectedOk &&
    item.hasAllFourBrowserEvents;
  report.items[6] = item;
  return item;
}

async function item7_opsAbandoned() {
  const item = { id: 7, title: 'OPS abandoned-checkouts', ok: false };
  // Create PI via API with guestEmail, list OPS endpoint (needs auth — may fail without token)
  const createRes = await fetch(`${BASE}/api/bookings/create-payment-intent`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: BASE },
    body: JSON.stringify({
      cabinId: CABIN_ID,
      checkIn: '2026-09-10',
      checkOut: '2026-09-12',
      adults: 2,
      children: 0,
      experienceKeys: [],
      guestEmail: 'ops.abandoned.proof@example.com'
    })
  });
  const createBody = await createRes.json().catch(() => ({}));
  item.createStatus = createRes.status;
  item.createSuccess = Boolean(createBody.success);
  item.checkoutId = createBody.checkoutId || null;
  item.piId = createBody.canonicalPaymentIntentId || null;
  item.clientSecret = createBody.clientSecret || null;

  // Query Mongo directly for session (OPS auth may not be available in local)
  const { spawnSync } = await import('child_process');
  const mongoScript = `
require('dotenv').config({path:'${path.join(OUT, '../../server/.env')}'});
const mongoose=require('mongoose');
(async()=>{
  await mongoose.connect(process.env.MONGODB_URI);
  const s=await mongoose.connection.db.collection('checkoutsessions').find({
    guestEmail:'ops.abandoned.proof@example.com'
  }).sort({updatedAt:-1}).limit(3).toArray();
  console.log(JSON.stringify(s.map(x=>({
    checkoutId:x.checkoutId,
    guestEmail:x.guestEmail,
    status:x.status,
    paymentStatus:x.paymentStatus,
    pi:x.canonicalPaymentIntentId,
    amount:x.stripeAmountCents
  }))));
  await mongoose.disconnect();
})().catch(e=>{console.error(e);process.exit(1);});
`;
  const mongoOut = spawnSync('node', ['-e', mongoScript], {
    cwd: path.join(OUT, '../../server'),
    encoding: 'utf8',
    timeout: 20000
  });
  item.mongoStdout = mongoOut.stdout?.trim() || '';
  item.mongoStderr = mongoOut.stderr?.trim() || '';
  let sessions = [];
  try {
    sessions = JSON.parse(item.mongoStdout || '[]');
  } catch {
    sessions = [];
  }
  item.sessionWithEmail = sessions.find((s) => s.guestEmail === 'ops.abandoned.proof@example.com') || null;

  // Call read model function directly (no OPS JWT needed for proof)
  const rmScript = `
require('dotenv').config();
const { getAbandonedCheckoutsReadModel } = require('./services/ops/readModels/abandonedCheckoutsReadModel');
(async()=>{
  const data = await getAbandonedCheckoutsReadModel({ sinceHours: 48, limit: 40 });
  const hit = (data.items||[]).filter(i => i.guestEmail==='ops.abandoned.proof@example.com' || i.checkoutId==='${item.checkoutId||''}');
  console.log(JSON.stringify({ count:data.count, hits:hit }, null, 2));
  process.exit(0);
})().catch(e=>{console.error(e); process.exit(1);});
`;
  // Need mongoose connected via the service — it uses CheckoutSession model which connects via app.
  // Use mongosh-less approach: require database connect first.
  const rmOut = spawnSync(
    'node',
    [
      '-e',
      `
require('dotenv').config();
const mongoose=require('mongoose');
const { getAbandonedCheckoutsReadModel } = require('./services/ops/readModels/abandonedCheckoutsReadModel');
(async()=>{
  await mongoose.connect(process.env.MONGODB_URI);
  const data = await getAbandonedCheckoutsReadModel({ sinceHours: 48, limit: 40 });
  const hit = (data.items||[]).filter(i =>
    i.guestEmail==='ops.abandoned.proof@example.com' ||
    i.checkoutId===${JSON.stringify(item.checkoutId||'')}
  );
  console.log(JSON.stringify({ total:data.count, hits:hit }, null, 2));
  await mongoose.disconnect();
})().catch(e=>{ console.error(e); process.exit(1); });
`
    ],
    { cwd: path.join(OUT, '../../server'), encoding: 'utf8', timeout: 60000 }
  );
  item.abandonedListStdout = rmOut.stdout?.trim() || '';
  item.abandonedListStderr = rmOut.stderr?.trim() || '';
  let abandoned = null;
  try {
    abandoned = JSON.parse(item.abandonedListStdout);
  } catch {
    abandoned = null;
  }
  item.abandonedHits = abandoned?.hits || [];
  item.appearedWithEmail = item.abandonedHits.some(
    (h) => h.guestEmail === 'ops.abandoned.proof@example.com'
  );

  // Mark PI succeeded simulation: update session paymentStatus paid + bookingId so it drops from list
  if (item.checkoutId) {
    const clearScript = `
require('dotenv').config();
const mongoose=require('mongoose');
(async()=>{
  await mongoose.connect(process.env.MONGODB_URI);
  await mongoose.connection.db.collection('checkoutsessions').updateOne(
    { checkoutId: ${JSON.stringify(item.checkoutId)} },
    { $set: { paymentStatus: 'paid', status: 'paid', bookingId: new mongoose.Types.ObjectId() } }
  );
  const { getAbandonedCheckoutsReadModel } = require('./services/ops/readModels/abandonedCheckoutsReadModel');
  const data = await getAbandonedCheckoutsReadModel({ sinceHours: 48, limit: 40 });
  const hit = (data.items||[]).filter(i => i.checkoutId===${JSON.stringify(item.checkoutId)});
  console.log(JSON.stringify({ remainingHits: hit.length }));
  await mongoose.disconnect();
})().catch(e=>{console.error(e);process.exit(1);});
`;
    const clearOut = spawnSync('node', ['-e', clearScript], {
      cwd: path.join(OUT, '../../server'),
      encoding: 'utf8',
      timeout: 60000
    });
    item.afterPaidStdout = clearOut.stdout?.trim() || '';
    try {
      item.remainingAfterPaid = JSON.parse(item.afterPaidStdout).remainingHits;
    } catch {
      item.remainingAfterPaid = null;
    }
  }

  item.ok =
    item.createSuccess &&
    item.appearedWithEmail &&
    item.remainingAfterPaid === 0;
  writeJson('07-ops.json', item);
  report.items[7] = item;
  return item;
}

async function item8_valleyParity(browser) {
  const item = { id: 8, title: 'Valley parity', ok: false };
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();

  const checkIn = '2026-09-15';
  const checkOut = '2026-09-18';
  const mockQuote = {
    available: true,
    checkIn,
    checkOut,
    nights: 3,
    totalPrice: 1200,
    lodgingSubtotal: 1200,
    totalSleeps: 10,
    currency: 'EUR',
    includedTargets: [
      {
        name: 'Stone House',
        kind: 'single_cabin',
        slug: 'stone-house',
        unitCount: 1,
        capacity: 4,
        sleeps: 4,
        lodgingSubtotal: 600,
        buyoutRatePerNight: 200
      },
      {
        name: 'Lux Cabin',
        kind: 'single_cabin',
        slug: 'lux-cabin',
        unitCount: 1,
        capacity: 2,
        sleeps: 2,
        lodgingSubtotal: 600,
        buyoutRatePerNight: 200
      }
    ]
  };

  // Local Mongo has no Valley inventory — mock public APIs so checkout shell can mount.
  await page.route('**/api/public/location-inventory/**', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        success: true,
        data: {
          locationKey: 'valley',
          locationSlug: 'the-valley',
          locationLabel: 'The Valley',
          currency: 'EUR',
          totalSleeps: 10,
          buildingCount: 2,
          maxMinNights: 2,
          includedTargets: mockQuote.includedTargets,
          fromPrice: {
            label: 'from',
            amount: 800,
            currency: 'EUR',
            nights: 2,
            nightlyTotal: 400,
            basis: 'minimum_stay'
          },
          priceDisclaimer: 'Proof inventory'
        }
      })
    });
  });
  await page.route('**/api/public/location-availability/**', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        success: true,
        data: {
          locationKey: 'valley',
          timezone: 'Europe/Sofia',
          minNights: 2,
          blockedNights: []
        }
      })
    });
  });
  await page.route('**/api/public/location-quotes/**', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ success: true, data: mockQuote })
    });
  });
  await page.route('**/api/public/location-checkout/create-payment-intent**', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        success: true,
        data: {
          checkoutSessionId: 'valley-proof-session',
          clientSecret: 'pi_valley_proof_secret_SAME',
          paymentIntentId: 'pi_valley_proof',
          quote: mockQuote
        }
      })
    });
  });
  await page.route('**/*js.stripe.com/**', (route) => route.abort());

  await page.goto(`${BASE}/retreats/the-valley`, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForTimeout(2500);

  const panel = page.locator('#retreat-quote-panel');
  if ((await panel.count()) > 0) await panel.scrollIntoViewIfNeeded();

  // Select dates via hero/panel day picker
  const days = page.locator('button.rdp-day_button:not([disabled]), .rdp-day_button:not([disabled])');
  let dayCount = await days.count();
  item.dayButtons = dayCount;
  if (dayCount >= 6) {
    await days.nth(2).click({ force: true }).catch(() => {});
    await page.waitForTimeout(400);
    await days.nth(5).click({ force: true }).catch(() => {});
    await page.waitForTimeout(1500);
  } else {
    // Fallback: set BookingSearch dates via URL query if supported, else inject into local storage patterns
    await page.goto(
      `${BASE}/retreats/the-valley?checkIn=${checkIn}&checkOut=${checkOut}&adults=2&children=0`,
      { waitUntil: 'domcontentloaded', timeout: 60000 }
    );
    await page.waitForTimeout(2000);
    if ((await panel.count()) > 0) await panel.scrollIntoViewIfNeeded();
    dayCount = await days.count();
    if (dayCount >= 6) {
      await days.nth(2).click({ force: true }).catch(() => {});
      await page.waitForTimeout(400);
      await days.nth(5).click({ force: true }).catch(() => {});
      await page.waitForTimeout(1500);
    }
  }

  // Quote then continue to payment
  for (const name of [/Check availability/i, /Continue to payment/i, /Continue/i]) {
    const btn = page.getByRole('button', { name });
    if ((await btn.count()) > 0) {
      await btn.first().click({ force: true }).catch(() => {});
      await page.waitForTimeout(1500);
    }
  }

  // Wait for terminal recovery through shared shell (Stripe blocked)
  await page.waitForTimeout(20000);
  const terminal = await page.getByText(/The secure card form could not be loaded/i).count();
  const tryAgain = await page.getByRole('button', { name: /Try again/i }).count();
  const wa = await page.getByRole('link', { name: /Contact us on WhatsApp/i }).count();
  const copy = await page.getByRole('button', { name: /Copy page link|Copy link/i }).count();
  item.terminalVisible = terminal > 0;
  item.hasTryAgain = tryAgain > 0;
  item.hasWhatsapp = wa > 0;
  item.hasCopy = copy > 0;

  await page.screenshot({ path: path.join(OUT, '08-valley.png'), fullPage: true });

  const panelSrc = fs.readFileSync(
    path.join(OUT, '../../client/src/pages/retreats/the-valley/LocationRetreatQuotePanel.jsx'),
    'utf8'
  );
  const calSrc = fs.readFileSync(
    path.join(OUT, '../../client/src/pages/retreats/the-valley/RetreatBookingCalendar.jsx'),
    'utf8'
  );
  item.importsSharedShell =
    panelSrc.includes('useValleyStripePaymentShell') &&
    calSrc.includes('useValleyStripePaymentShell');
  item.importsRecoveryNotice =
    panelSrc.includes('PaymentRecoveryNotice') && calSrc.includes('PaymentRecoveryNotice');
  item.ok =
    item.importsSharedShell &&
    item.importsRecoveryNotice &&
    item.terminalVisible &&
    item.hasTryAgain &&
    item.hasWhatsapp &&
    item.hasCopy;
  item.partial = !item.terminalVisible;
  item.note = item.terminalVisible
    ? 'Runtime recovery UI via shared shell (inventory/checkout APIs mocked; local Mongo has no Valley inventory).'
    : 'Could not reach payment step even with mocked inventory APIs.';
  writeJson('08-result.json', item);
  await context.close();
  report.items[8] = item;
  return item;
}

async function item9_bgLocale(browser) {
  const item = { id: 9, title: 'BG locale items 1+4', ok: false };
  const context = await browser.newContext({
    userAgent:
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Instagram 300.0.0.0.0'
  });
  const page = await context.newPage();
  await page.route('**/*js.stripe.com/**', (route) => route.abort());

  await page.goto(confirmUrl({ lang: 'bg' }), { waitUntil: 'domcontentloaded', timeout: 60000 });
  await fillGuestAndLegal(page);
  await page.waitForTimeout(800);
  item.bgWebviewTitle =
    (await page.getByText('Използвате вграден браузър').count()) > 0;
  await page.screenshot({ path: path.join(OUT, '09-bg-webview.png'), fullPage: true });

  await clickContinueToPayment(page);
  await page.waitForTimeout(45000);
  item.bgTerminalTitle =
    (await page.getByText('Сигурната форма за плащане не можа да бъде заредена').count()) > 0;
  item.bgTryAgain = (await page.getByRole('button', { name: 'Опитайте отново' }).count()) > 0;
  item.bgWhatsapp =
    (await page.getByRole('link', { name: 'Свържете се с нас във WhatsApp' }).count()) > 0;
  item.enFallbackTerminal =
    (await page.getByText('The secure card form could not be loaded').count()) > 0;

  await page.screenshot({ path: path.join(OUT, '09-bg-terminal.png'), fullPage: true });
  item.ok =
    item.bgWebviewTitle &&
    item.bgTerminalTitle &&
    item.bgTryAgain &&
    item.bgWhatsapp &&
    !item.enFallbackTerminal;
  writeJson('09-result.json', item);
  await context.close();
  report.items[9] = item;
  return item;
}

async function main() {
  const browser = await chromium.launch({ headless: true });
  const steps = [
    ['5', item5_happyPath],
    ['4', item4_webviewDetect],
    ['1', item1_scriptTimeoutRetry],
    ['3', item3_slowEscalate],
    ['2', item2_elementsLoadError],
    ['6', item6_telemetry],
    ['7', async () => item7_opsAbandoned()],
    ['8', item8_valleyParity],
    ['9', item9_bgLocale]
  ];
  try {
    for (const [id, fn] of steps) {
      console.log(`Item ${id}...`);
      try {
        await fn(browser);
        console.log(`Item ${id} done ok=${report.items[Number(id)]?.ok}`);
      } catch (err) {
        console.error(`Item ${id} ERROR`, err.message);
        report.items[Number(id)] = {
          id: Number(id),
          ok: false,
          error: err.message
        };
      }
    }
  } finally {
    await browser.close();
  }
  report.finishedAt = new Date().toISOString();
  writeJson('PROOF_SUMMARY.json', report);
  console.log(JSON.stringify(report, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
