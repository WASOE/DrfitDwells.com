/**
 * Deterministic loopback Stripe test-mode API double for isolated staging.
 * Implements only the server-side Stripe REST calls used by checkout flows and
 * never contacts Stripe, holds live keys, or exposes secrets to evidence.
 */
import crypto from 'node:crypto';
import http from 'node:http';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost']);
const ALLOWED_METHODS = new Set(['GET', 'POST']);

function parseNestedPairs(pairs) {
  const out = {};
  for (const [rawKey, rawValue] of pairs) {
    const parts = rawKey
      .replace(/\]/g, '')
      .split('[')
      .map((part) => part.trim())
      .filter(Boolean);
    let cursor = out;
    for (let i = 0; i < parts.length; i += 1) {
      const key = parts[i];
      const isLast = i === parts.length - 1;
      if (isLast) {
        if (key !== '') cursor[key] = rawValue;
      } else {
        if (!cursor[key] || typeof cursor[key] !== 'object' || Array.isArray(cursor[key])) {
          cursor[key] = {};
        }
        cursor = cursor[key];
      }
    }
  }
  return out;
}

function parseBody(raw, contentType) {
  const text = String(raw || '');
  if (!text) return {};
  if (String(contentType || '').toLowerCase().includes('application/json')) {
    try {
      const parsed = JSON.parse(text);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }
  const params = new URLSearchParams(text);
  return parseNestedPairs(params.entries());
}

function numberOr(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function metadataOr(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? { ...value } : {};
}

function writeJson(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(text),
    'request-id': `req_ci_${crypto.randomBytes(6).toString('hex')}`
  });
  res.end(text);
}

function stripeError(res, status, message, code = 'invalid_request_error') {
  writeJson(res, status, {
    error: {
      type: code === 'resource_missing' ? 'invalid_request_error' : code,
      code,
      message
    }
  });
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function buildPaymentIntent({ id, amount, currency, metadata, payload }) {
  return {
    id,
    object: 'payment_intent',
    amount,
    amount_received: 0,
    amount_capturable: amount,
    currency,
    customer: null,
    description: payload.description || null,
    livemode: false,
    metadata,
    payment_method_types: ['card'],
    status: 'requires_payment_method',
    client_secret: `${id}_secret_ci_${crypto.randomBytes(8).toString('hex')}`,
    setup_future_usage: payload.setup_future_usage || null,
    capture_method: payload.capture_method || 'automatic',
    latest_charge: null,
    created: Math.floor(Date.now() / 1000),
    last_payment_error: null
  };
}

export async function startStripeMockServer({ port = 12111, host = '127.0.0.1' } = {}) {
  if (!LOOPBACK_HOSTS.has(host)) {
    throw new Error('Loopback Stripe test double refuses a non-loopback bind host.');
  }
  let seq = 0;
  const paymentIntents = new Map();
  const charges = new Map();
  const refunds = new Map();
  const idempotency = new Map();

  function nextId(prefix) {
    seq += 1;
    return `${prefix}_ci_${seq}`;
  }

  function chargeForPaymentIntent(pi) {
    if (pi.latest_charge && typeof pi.latest_charge === 'object') {
      return charges.get(pi.latest_charge.id) || pi.latest_charge;
    }
    for (const charge of charges.values()) {
      if (charge.payment_intent === pi.id) return charge;
    }
    return null;
  }

  function paymentIntentWithCharge(pi) {
    const charge = chargeForPaymentIntent(pi);
    return {
      ...clone(pi),
      latest_charge: charge ? clone(charge) : null
    };
  }

  function succeedPaymentIntent(pi, { amountReceived = null } = {}) {
    if (pi.status === 'succeeded') {
      return paymentIntentWithCharge(pi);
    }
    pi.status = 'succeeded';
    pi.amount_received = amountReceived != null ? numberOr(amountReceived, pi.amount) : pi.amount;
    pi.amount_capturable = 0;
    let charge = chargeForPaymentIntent(pi);
    if (!charge) {
      const chargeId = nextId('ch');
      charge = {
        id: chargeId,
        object: 'charge',
        amount: pi.amount,
        amount_captured: pi.amount,
        amount_refunded: 0,
        captured: true,
        currency: pi.currency,
        paid: true,
        payment_intent: pi.id,
        metadata: { ...pi.metadata },
        status: 'succeeded',
        created: Math.floor(Date.now() / 1000),
        livemode: false,
        refunded: false,
        refunds: []
      };
      charges.set(chargeId, charge);
    }
    pi.latest_charge = charge.id;
    return paymentIntentWithCharge(pi);
  }

  function idempotentResponse(req, key, fn) {
    if (!key) return fn();
    const cacheKey = `${key}:${req.method}:${req.url}`;
    if (idempotency.has(cacheKey)) {
      return { cached: clone(idempotency.get(cacheKey)) };
    }
    const result = fn();
    idempotency.set(cacheKey, clone(result));
    return { cached: null, result };
  }

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => {
      if (chunks.reduce((sum, c) => sum + c.length, 0) < 1024 * 1024) chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        if (!ALLOWED_METHODS.has(req.method)) {
          return stripeError(res, 405, 'Method not allowed', 'method_not_allowed');
        }
        const auth = String(req.headers.authorization || '');
        if (!auth.startsWith('Bearer sk_test_')) {
          return stripeError(res, 401, 'Only Stripe test-mode keys are accepted by staging double.', 'invalid_api_key');
        }
        const url = new URL(req.url || '/', `http://${host}:${port}`);
        const path = url.pathname;
        if (path === '/') {
          return writeJson(res, 200, { ok: true, mode: 'test', object: 'stripe_mock_local' });
        }

        // Staging-only control endpoints used by the staging test process.
        const controlMatch = path.match(/^\/__staging\/payment_intents\/([^/]+)(?:\/(confirm|fail))?$/);
        if (controlMatch) {
          const id = decodeURIComponent(controlMatch[1]);
          const action = controlMatch[2];
          const pi = paymentIntents.get(id);
          if (!pi) return stripeError(res, 404, `No such payment_intent: ${id}`, 'resource_missing');
          if (req.method === 'GET' && !action) {
            return writeJson(res, 200, paymentIntentWithCharge(pi));
          }
          const body = parseBody(chunks.map((c) => c.toString('utf8')).join(''), req.headers['content-type']);
          if (req.method === 'POST' && action === 'confirm') {
            return writeJson(res, 200, succeedPaymentIntent(pi, { amountReceived: body.amount_received }));
          }
          if (req.method === 'POST' && action === 'fail') {
            pi.status = 'requires_payment_method';
            pi.last_payment_error = { message: 'Staging simulated payment failure' };
            return writeJson(res, 200, paymentIntentWithCharge(pi));
          }
        }
        if (path === '/__staging/reset' && req.method === 'POST') {
          paymentIntents.clear();
          charges.clear();
          refunds.clear();
          idempotency.clear();
          seq = 0;
          return writeJson(res, 200, { ok: true });
        }

        const body = parseBody(chunks.map((c) => c.toString('utf8')).join(''), req.headers['content-type']);

        if (req.method === 'POST' && path === '/v1/payment_intents') {
          const key = req.headers['idempotency-key'] || null;
          const response = idempotentResponse(req, key, () => {
            const id = nextId('pi');
            const pi = buildPaymentIntent({
              id,
              amount: numberOr(body.amount, 0),
              currency: String(body.currency || 'eur').toLowerCase(),
              metadata: metadataOr(body.metadata),
              payload: body
            });
            paymentIntents.set(id, pi);
            return clone(paymentIntentWithCharge(pi));
          });
          return writeJson(res, 200, response.cached || response.result);
        }

        const piMatch = path.match(/^\/v1\/payment_intents\/([^/]+)(?:\/(cancel|confirm|capture))?$/);
        if (piMatch) {
          const id = decodeURIComponent(piMatch[1]);
          const action = piMatch[2];
          const pi = paymentIntents.get(id);
          if (!pi) return stripeError(res, 404, `No such payment_intent: ${id}`, 'resource_missing');
          if (req.method === 'GET' && !action) {
            return writeJson(res, 200, paymentIntentWithCharge(pi));
          }
          if (req.method === 'POST' && action === 'cancel') {
            pi.status = 'canceled';
            pi.amount_capturable = 0;
            return writeJson(res, 200, paymentIntentWithCharge(pi));
          }
          if (req.method === 'POST' && action === 'confirm') {
            return writeJson(res, 200, succeedPaymentIntent(pi));
          }
          if (req.method === 'POST' && !action) {
            if (body.metadata && typeof body.metadata === 'object') {
              pi.metadata = { ...(pi.metadata || {}), ...metadataOr(body.metadata) };
            }
            if (body.amount != null) pi.amount = numberOr(body.amount, pi.amount);
            if (body.description != null) pi.description = String(body.description);
            return writeJson(res, 200, paymentIntentWithCharge(pi));
          }
        }

        const chargeMatch = path.match(/^\/v1\/charges\/([^/]+)$/);
        if (chargeMatch && req.method === 'GET') {
          const id = decodeURIComponent(chargeMatch[1]);
          const charge = charges.get(id);
          if (!charge) return stripeError(res, 404, `No such charge: ${id}`, 'resource_missing');
          return writeJson(res, 200, clone(charge));
        }

        if (req.method === 'POST' && path === '/v1/refunds') {
          const key = req.headers['idempotency-key'] || null;
          const response = idempotentResponse(req, key, () => {
            const chargeId = String(body.charge || '');
            const charge = charges.get(chargeId);
            if (!charge) {
              const err = new Error(`No such charge: ${chargeId}`);
              err.stripeCode = 'resource_missing';
              throw err;
            }
            const amount = body.amount != null ? numberOr(body.amount, 0) : charge.amount;
            const refundId = nextId('re');
            const refund = {
              id: refundId,
              object: 'refund',
              amount,
              charge: charge.id,
              currency: charge.currency,
              payment_intent: charge.payment_intent,
              reason: body.reason || null,
              metadata: metadataOr(body.metadata),
              status: 'succeeded',
              created: Math.floor(Date.now() / 1000),
              livemode: false
            };
            refunds.set(refundId, refund);
            charge.amount_refunded = Number(charge.amount_refunded || 0) + amount;
            charge.refunded = charge.amount_refunded >= charge.amount;
            charge.refunds.push({ id: refundId, object: 'refund', amount, status: 'succeeded' });
            return clone(refund);
          });
          return writeJson(res, 200, response.cached || response.result);
        }

        const refundMatch = path.match(/^\/v1\/refunds\/([^/]+)$/);
        if (refundMatch && req.method === 'GET') {
          const id = decodeURIComponent(refundMatch[1]);
          const refund = refunds.get(id);
          if (!refund) return stripeError(res, 404, `No such refund: ${id}`, 'resource_missing');
          return writeJson(res, 200, clone(refund));
        }

        return stripeError(res, 404, `Unsupported staging Stripe endpoint ${req.method} ${path}`, 'resource_missing');
      } catch (err) {
        if (err && err.stripeCode === 'resource_missing') {
          return stripeError(res, 404, err.message, 'resource_missing');
        }
        return stripeError(res, 500, 'Staging Stripe mock internal error', 'api_error');
      }
    });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });

  return {
    host,
    port,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      })
  };
}
