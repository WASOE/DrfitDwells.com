'use strict';

/**
 * B3.0 — Complete a terminalized duplicate refund after verified Stripe success.
 *
 * Read-only (verification) unless --execute. Verifies the duplicate charge is
 * fully refunded in Stripe AND the local ledger has converged (Payment refunded,
 * job terminal) before advancing the session disposition to `refunded` and
 * resolving the issue / manual-review item atomically. Pending, partial or
 * failed refunds are left actionable.
 *
 * Requires an authenticated Ops operator JWT (--token); the actor identity is
 * derived from the verified token, never from a free-text argument.
 *
 * Usage:
 *   node server/scripts/completeDuplicateRefund.cjs \
 *     --payment-intent-id pi_... [--checkout-id chk_...] \
 *     --token <ops-jwt> [--note "..."] [--dry-run|--execute] \
 *     [--env-file /path/to/server/.env]
 */
const mongoose = require('mongoose');
const Stripe = require('stripe');
const {
  completeDuplicateRefund,
  verifyDuplicateRefundSucceeded
} = require('../services/checkout/completeDuplicateRefundService');
const CheckoutSession = require('../models/CheckoutSession');
const { verifyOpsAuthorization } = require('../middleware/adminAuth');

function parseArgs(argv) {
  const args = { execute: false };
  for (let i = 2; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--payment-intent-id') args.paymentIntentId = argv[++i];
    else if (arg === '--checkout-id') args.checkoutId = argv[++i];
    else if (arg === '--note') args.note = argv[++i];
    else if (arg === '--env-file') args.envFile = argv[++i];
    else if (arg === '--dry-run') args.execute = false;
    else if (arg === '--execute') args.execute = true;
  }
  return args;
}

function loadEnvFile(envFile) {
  const fs = require('fs');
  const env = {};
  for (const line of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*(?:export\s+)?([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (!m) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    env[m[1]] = v;
  }
  return env;
}

async function main() {
  const args = parseArgs(process.argv);
  if (!args.paymentIntentId && !args.checkoutId) {
    console.error('Provide --payment-intent-id or --checkout-id.');
    process.exit(2);
  }

  const env = args.envFile ? loadEnvFile(args.envFile) : process.env;
  const mongoUri = env.MONGODB_URI || env.MONGO_URI || env.MONGODB_URL;
  const stripeKey = env.STRIPE_SECRET_KEY;
  const jwtSecret = env.ADMIN_JWT_SECRET;
  const token = env.OPS_AUTH_TOKEN;
  if (!mongoUri) { console.error('Set MONGODB_URI (or --env-file).'); process.exit(2); }
  if (!stripeKey) { console.error('Set STRIPE_SECRET_KEY (or --env-file).'); process.exit(2); }
  if (!jwtSecret) { console.error('ADMIN_JWT_SECRET must be set (no default fallback).'); process.exit(2); }
  if (!token) { console.error('OPS_AUTH_TOKEN must be set (an Ops operator JWT, not a CLI argument).'); process.exit(4); }

  // Actual operator authorization: the actor identity comes from a verified JWT,
  // including the active-user + token-version (revocation) checks.
  const operator = await verifyOpsAuthorization({ token, secret: jwtSecret });
  if (!operator) {
    console.error('Authorization required: a valid, active admin/operator token is required.');
    process.exit(4);
  }

  await mongoose.connect(mongoUri, { serverSelectionTimeoutMS: 10000 });
  const stripe = new Stripe(stripeKey, { apiVersion: '2025-08-27.basil' });

  const query = {};
  if (args.paymentIntentId) query.canonicalPaymentIntentId = String(args.paymentIntentId).trim();
  if (args.checkoutId) query.checkoutId = String(args.checkoutId).trim();
  const session = await CheckoutSession.findOne(query).lean();
  if (!session) {
    console.error('No CheckoutSession matched the supplied identifiers.');
    await mongoose.disconnect();
    process.exit(3);
  }

  console.log('--- B3.0 refund completion', args.execute ? 'EXECUTE' : 'DRY-RUN', '---');
  console.log('operator:', operator.actorId, '(', operator.role, ')');
  console.log('checkoutId:', session.checkoutId);
  console.log('canonicalPaymentIntentId:', session.canonicalPaymentIntentId || '(none)');
  console.log('paymentDisposition:', session.paymentDisposition || 'none');

  // Verify financial success first (even in dry-run).
  const verified = await verifyDuplicateRefundSucceeded({ session, stripe });
  console.log('charge:', verified.charge.id, '| refunded:', verified.charge.refunded,
    '| amount_refunded:', verified.charge.amount_refunded, '/', verified.charge.amount);

  if (!args.execute) {
    console.log('DRY-RUN: refund verified, no mutation performed. Re-run with --execute to complete.');
    await mongoose.disconnect();
    return;
  }

  const result = await completeDuplicateRefund({
    checkoutId: session.checkoutId,
    paymentIntentId: session.canonicalPaymentIntentId,
    stripe,
    actor: operator.actorId,
    note: args.note,
    now: new Date()
  });
  console.log('Completed:', JSON.stringify(result, null, 2));
  console.log('Done. Session disposition advanced to refunded; issue and manual-review item resolved.');
  await mongoose.disconnect();
}

main().catch((err) => {
  console.error('completeDuplicateRefund failed:', err && err.message ? err.message : String(err));
  process.exit(1);
});
