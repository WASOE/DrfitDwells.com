'use strict';

/**
 * B3.0 — Terminalize a duplicate/orphan paid checkout for controlled refund.
 *
 * Read-only (verification) unless --execute. Verifies Stripe financial evidence
 * (charge captured/succeeded, exact amount + currency, not already refunded,
 * payment ownership) before marking the session `refund_required` + job `terminal`
 * atomically (Mongo transaction) and idempotently.
 *
 * This script does NOT refund. The refund is a separate controlled OPS action
 * (no automatic refunds). It never mutates the original booking/payment.
 *
 * Usage:
 *   node server/scripts/terminalizeDuplicateCheckout.cjs \
 *     --payment-intent-id pi_... [--checkout-id chk_...] \
 *     [--reason "..."] [--dry-run|--execute] \
 *     [--env-file /path/to/server/.env]
 */
const mongoose = require('mongoose');
const Stripe = require('stripe');
const {
  terminalizeDuplicateCheckout,
  verifyDuplicateRefundTarget,
  verifyDuplicateOrphanPreconditions
} = require('../services/checkout/terminalizeDuplicateCheckoutService');
const CheckoutSession = require('../models/CheckoutSession');

function parseArgs(argv) {
  const args = { execute: false };
  for (let i = 2; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--payment-intent-id') args.paymentIntentId = argv[++i];
    else if (arg === '--checkout-id') args.checkoutId = argv[++i];
    else if (arg === '--reason') args.reason = argv[++i];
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
  if (!mongoUri) { console.error('Set MONGODB_URI (or --env-file).'); process.exit(2); }
  if (!stripeKey) { console.error('Set STRIPE_SECRET_KEY (or --env-file).'); process.exit(2); }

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

  console.log('--- B3.0 terminalization', args.execute ? 'EXECUTE' : 'DRY-RUN', '---');
  console.log('checkoutId:', session.checkoutId);
  console.log('canonicalPaymentIntentId:', session.canonicalPaymentIntentId || '(none)');
  console.log('paymentStatus:', session.paymentStatus, '| finalizeStatus:', session.finalizeStatus);
  console.log('bookingId:', session.bookingId ? String(session.bookingId) : '(none — orphan)');

  // Always verify financial evidence first (even in dry-run).
  const verified = await verifyDuplicateRefundTarget({ session, stripe });
  console.log('charge:', verified.charge.id, '| captured:', verified.charge.captured,
    '| amount:', verified.charge.amount, verified.charge.currency,
    '| refunded:', verified.charge.refunded, '| amount_refunded:', verified.charge.amount_refunded);

  // Also verify the orphan/linkage preconditions (no booking, unlinked paid
  // Payment, failed_permanent DUPLICATE_STAY_CONFLICT job) before any mutation.
  const preconditions = await verifyDuplicateOrphanPreconditions({ session });
  console.log('preconditions: no booking | payment',
    preconditions.payment.status, 'unlinked | job',
    preconditions.job.status, preconditions.job.lastErrorCode);

  if (!args.execute) {
    console.log('DRY-RUN: evidence + preconditions verified, no mutation performed. Re-run with --execute to apply.');
    await mongoose.disconnect();
    return;
  }

  const result = await terminalizeDuplicateCheckout({
    checkoutId: session.checkoutId,
    paymentIntentId: session.canonicalPaymentIntentId,
    reason: args.reason,
    stripe,
    now: new Date()
  });
  console.log('Terminalized:', JSON.stringify(result, null, 2));
  console.log('Done. The duplicate is terminally suppressed and actively queued for a controlled refund.');
  await mongoose.disconnect();
}

main().catch((err) => {
  console.error('terminalizeDuplicateCheckout failed:', err && err.message ? err.message : String(err));
  process.exit(1);
});
