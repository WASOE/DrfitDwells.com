'use strict';
/**
 * P1 B3.0 — refund convergence: persisted-record tests for the webhook refund
 * finalization (pending/succeeded/failed/out-of-order/repeated) and the
 * duplicate-refund completion service (session disposition advancement).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryReplSet } = require('mongodb-memory-server');

const CheckoutSession = require('../models/CheckoutSession');
const PaymentResolutionIssue = require('../models/PaymentResolutionIssue');
const ManualReviewItem = require('../models/ManualReviewItem');
const PaymentFinalization = require('../models/PaymentFinalization');
const {
  applyLegacyFinalizationCompatibility
} = require('../services/ops/ingestion/stripeIngestionService');
const {
  completeDuplicateRefund,
  verifyDuplicateRefundSucceeded
} = require('../services/checkout/completeDuplicateRefundService');

let replSet;

function refundEvent(type, status, extra = {}) {
  return {
    type,
    data: { object: { object: type.startsWith('charge') ? 'charge' : 'refund', status, payment_intent: 'pi_dup', ...extra } }
  };
}

function refundedStripe({ refunded = true, amountRefunded = 15000, amount = 15000 } = {}) {
  const pi = { id: 'pi_dup', latest_charge: 'ch_dup' };
  const charge = {
    id: 'ch_dup', payment_intent: 'pi_dup', refunded, amount_refunded: amountRefunded, amount, currency: 'eur'
  };
  return {
    paymentIntents: { retrieve: async () => pi },
    charges: { retrieve: async (id) => (id === 'ch_dup' ? charge : null) }
  };
}

async function seedFinalization(status = 'finalization_failed') {
  return PaymentFinalization.create({
    paymentIntentId: 'pi_dup', cabinId: new mongoose.Types.ObjectId(),
    checkIn: new Date('2030-09-10'), checkOut: new Date('2030-09-12'),
    amountCents: 15000, guestEmail: 'dup@example.com', status
  });
}

async function seedCompletion() {
  const session = await CheckoutSession.create({
    checkoutId: 'dup_checkout', flowVersion: 'v2', status: 'paid', paymentStatus: 'paid',
    finalizeStatus: 'open', canonicalPaymentIntentId: 'pi_dup', stripeAmountCents: 15000,
    currency: 'eur', bookingId: null, paymentDisposition: 'refund_required'
  });
  const issue = await PaymentResolutionIssue.create({
    paymentIntentId: 'pi_dup', status: 'needs_review', issueType: 'paid_booking_conflict',
    errorCode: 'DUPLICATE_STAY_CONFLICT', occurrenceCount: 5
  });
  const mri = await ManualReviewItem.create({
    category: 'payment_finalization_failure', severity: 'high', status: 'open',
    entityType: 'PaymentResolutionIssue', entityId: String(issue._id),
    title: 'Paid booking could not be finalized automatically'
  });
  return { session, issue, mri };
}

test.before(async () => {
  replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(replSet.getUri());
  await Promise.all([
    CheckoutSession.syncIndexes(), PaymentResolutionIssue.syncIndexes(),
    ManualReviewItem.syncIndexes(), PaymentFinalization.syncIndexes()
  ]);
});

test.beforeEach(async () => {
  await Promise.all([
    CheckoutSession.deleteMany({}), PaymentResolutionIssue.deleteMany({}),
    ManualReviewItem.deleteMany({}), PaymentFinalization.deleteMany({})
  ]);
});

test.after(async () => {
  await mongoose.disconnect();
  if (replSet) await replSet.stop();
});

// --- webhook refund finalization (persisted records) ---

test('refund.created pending keeps finalization refund_pending (not refunded)', async () => {
  await seedFinalization('finalization_failed');
  await applyLegacyFinalizationCompatibility(refundEvent('refund.created', 'pending', { id: 're_1' }));
  const pf = await PaymentFinalization.findOne({ paymentIntentId: 'pi_dup' }).lean();
  assert.equal(pf.status, 'refund_pending');
  assert.equal(pf.stripeRefundId, 're_1');
});

test('refund.updated succeeded advances finalization to refunded', async () => {
  await seedFinalization('refund_pending');
  await applyLegacyFinalizationCompatibility(refundEvent('refund.updated', 'succeeded', { id: 're_1' }));
  const pf = await PaymentFinalization.findOne({ paymentIntentId: 'pi_dup' }).lean();
  assert.equal(pf.status, 'refunded');
});

test('refund.failed marks finalization refund_failed with reason', async () => {
  await seedFinalization('refund_pending');
  await applyLegacyFinalizationCompatibility(
    refundEvent('refund.failed', 'failed', { id: 're_1', failure_reason: 'expired_or_canceled' })
  );
  const pf = await PaymentFinalization.findOne({ paymentIntentId: 'pi_dup' }).lean();
  assert.equal(pf.status, 'refund_failed');
  assert.equal(pf.refundError, 'expired_or_canceled');
});

test('out-of-order: a late pending refund.created does not revert refunded', async () => {
  await seedFinalization('finalization_failed');
  await applyLegacyFinalizationCompatibility(refundEvent('refund.updated', 'succeeded', { id: 're_1' }));
  // Late refund.created (pending) arrives after the succeeded event.
  await applyLegacyFinalizationCompatibility(refundEvent('refund.created', 'pending', { id: 're_1' }));
  const pf = await PaymentFinalization.findOne({ paymentIntentId: 'pi_dup' }).lean();
  assert.equal(pf.status, 'refunded');
});

test('repeated succeeded events are idempotent', async () => {
  await seedFinalization('refund_pending');
  await applyLegacyFinalizationCompatibility(refundEvent('refund.updated', 'succeeded', { id: 're_1' }));
  await applyLegacyFinalizationCompatibility(refundEvent('refund.updated', 'succeeded', { id: 're_1' }));
  const pf = await PaymentFinalization.findOne({ paymentIntentId: 'pi_dup' }).lean();
  assert.equal(pf.status, 'refunded');
});

// --- duplicate refund completion (persisted records) ---

test('completion advances session, issue and manual-review item on verified full refund', async () => {
  const { session, issue, mri } = await seedCompletion();
  const result = await completeDuplicateRefund({
    checkoutId: 'dup_checkout', paymentIntentId: 'pi_dup',
    stripe: refundedStripe(), actor: 'ops.tester', note: 'verified full refund'
  });

  assert.equal(result.paymentDisposition, 'refunded');
  const s = await CheckoutSession.findById(session._id).lean();
  assert.equal(s.paymentDisposition, 'refunded');
  const i = await PaymentResolutionIssue.findById(issue._id).lean();
  assert.equal(i.status, 'refunded');
  assert.ok(i.resolvedAt);
  assert.match(i.resolutionNote, /verified full refund/);
  const m = await ManualReviewItem.findById(mri._id).lean();
  assert.equal(m.status, 'resolved');
  assert.equal(m.resolution.resolvedBy, 'ops.tester');
});

test('completion refuses a partial refund and leaves the session actionable', async () => {
  const { session } = await seedCompletion();
  await assert.rejects(
    () => completeDuplicateRefund({
      checkoutId: 'dup_checkout', paymentIntentId: 'pi_dup',
      stripe: refundedStripe({ amountRefunded: 5000 }), actor: 'ops.tester'
    }),
    /partially refunded/
  );
  const s = await CheckoutSession.findById(session._id).lean();
  assert.equal(s.paymentDisposition, 'refund_required', 'partial refund stays actionable');
});

test('completion refuses an un-refunded charge and leaves the session actionable', async () => {
  const { session } = await seedCompletion();
  await assert.rejects(
    () => completeDuplicateRefund({
      checkoutId: 'dup_checkout', paymentIntentId: 'pi_dup',
      stripe: refundedStripe({ refunded: false, amountRefunded: 0 }), actor: 'ops.tester'
    }),
    /not refunded/
  );
  const s = await CheckoutSession.findById(session._id).lean();
  assert.equal(s.paymentDisposition, 'refund_required');
});

test('completion is idempotent — a re-run reports alreadyCompleted and mutates nothing', async () => {
  const { session, issue } = await seedCompletion();
  await completeDuplicateRefund({
    checkoutId: 'dup_checkout', paymentIntentId: 'pi_dup', stripe: refundedStripe(), actor: 'ops.tester'
  });
  const second = await completeDuplicateRefund({
    checkoutId: 'dup_checkout', paymentIntentId: 'pi_dup', stripe: refundedStripe(), actor: 'ops.tester'
  });
  assert.equal(second.alreadyCompleted, true);
  const s = await CheckoutSession.findById(session._id).lean();
  assert.equal(s.paymentDisposition, 'refunded');
  const i = await PaymentResolutionIssue.findById(issue._id).lean();
  assert.equal(i.status, 'refunded');
});

test('completion aborts if the disposition changes concurrently (interrupted processing)', async () => {
  const { session } = await seedCompletion();
  const stripe = refundedStripe();
  const originalRetrieve = stripe.charges.retrieve;
  stripe.charges.retrieve = async (id) => {
    await CheckoutSession.updateOne({ _id: session._id }, { $set: { paymentDisposition: 'void' } });
    return originalRetrieve(id);
  };
  await assert.rejects(
    () => completeDuplicateRefund({
      checkoutId: 'dup_checkout', paymentIntentId: 'pi_dup', stripe, actor: 'ops.tester'
    }),
    /disposition changed during completion/
  );
  const s = await CheckoutSession.findById(session._id).lean();
  assert.equal(s.paymentDisposition, 'void', 'no partial advancement on concurrent change');
});

test('verifyDuplicateRefundSucceeded rejects an already-owned-by-other-PI charge', async () => {
  const { session } = await seedCompletion();
  const stripe = {
    paymentIntents: { retrieve: async () => ({ id: 'pi_dup', latest_charge: 'ch_dup' }) },
    charges: { retrieve: async () => ({ id: 'ch_dup', payment_intent: 'pi_other', refunded: true, amount_refunded: 15000, amount: 15000 }) }
  };
  await assert.rejects(
    () => verifyDuplicateRefundSucceeded({ session: session.toObject(), stripe }),
    /does not belong/
  );
});
