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
const Payment = require('../models/Payment');
const CheckoutFinalizationJob = require('../models/CheckoutFinalizationJob');
const StripeEventEvidence = require('../models/StripeEventEvidence');
const {
  applyLegacyFinalizationCompatibility,
  processStripeWebhookEvent
} = require('../services/ops/ingestion/stripeIngestionService');
const {
  completeDuplicateRefund,
  verifyDuplicateRefundSucceeded,
  verifyDuplicateRefundLedgerAndJob,
  verifyOperatorAuthorization
} = require('../services/checkout/completeDuplicateRefundService');
const { createToken } = require('../middleware/adminAuth');

let replSet;

function refundEvent(type, status, extra = {}) {
  return {
    type,
    data: { object: { object: type.startsWith('charge') ? 'charge' : 'refund', status, payment_intent: 'pi_dup', ...extra } }
  };
}

function refundedStripe({ refunded = true, amountRefunded = 15000, amount = 15000 } = {}) {
  const pi = { id: 'pi_dup', status: 'succeeded', amount: 15000, currency: 'eur', latest_charge: 'ch_dup' };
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

async function seedCompletion({ paymentStatus = 'refunded', jobTerminal = true } = {}) {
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
  const payment = await Payment.create({
    provider: 'stripe', providerReference: 'pi_dup', status: paymentStatus,
    amount: 150, currency: 'eur', reservationId: null
  });
  const job = await CheckoutFinalizationJob.create({
    checkoutId: 'dup_checkout', paymentIntentId: 'pi_dup', status: 'failed_permanent',
    stage: 'acquire_lock', lastErrorCode: 'DUPLICATE_STAY_CONFLICT', createdReason: 'webhook',
    resolutionStatus: jobTerminal ? 'terminal' : 'open'
  });
  return { session, issue, mri, payment, job };
}

test.before(async () => {
  replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(replSet.getUri());
  await Promise.all([
    CheckoutSession.syncIndexes(), PaymentResolutionIssue.syncIndexes(),
    ManualReviewItem.syncIndexes(), PaymentFinalization.syncIndexes(),
    Payment.syncIndexes(), CheckoutFinalizationJob.syncIndexes(),
    StripeEventEvidence.syncIndexes()
  ]);
});

test.beforeEach(async () => {
  await Promise.all([
    CheckoutSession.deleteMany({}), PaymentResolutionIssue.deleteMany({}),
    ManualReviewItem.deleteMany({}), PaymentFinalization.deleteMany({}),
    Payment.deleteMany({}), CheckoutFinalizationJob.deleteMany({}),
    StripeEventEvidence.collection.deleteMany({})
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

// --- complete webhook ingestion path (processStripeWebhookEvent) ---

test('complete webhook path: pending refund leaves Payment paid; replay is deduped; succeeded converges', async () => {
  await seedFinalization('finalization_failed');
  await Payment.create({
    provider: 'stripe', providerReference: 'pi_dup', status: 'paid',
    amount: 150, currency: 'eur', reservationId: null
  });

  const pendingEvent = { id: 'evt_re_pending', ...refundEvent('refund.created', 'pending', { id: 're_1' }) };

  // First delivery: pending refund must NOT mark the Payment partial/refunded.
  const first = await processStripeWebhookEvent(pendingEvent);
  assert.equal(first.deduped, false);
  let payment = await Payment.findOne({ providerReference: 'pi_dup' }).lean();
  assert.equal(payment.status, 'paid', 'pending refund must leave the Payment paid');
  let pf = await PaymentFinalization.findOne({ paymentIntentId: 'pi_dup' }).lean();
  assert.equal(pf.status, 'refund_pending');

  // Replay (interrupted processing / duplicate delivery): deduped, no double effect.
  const replay = await processStripeWebhookEvent(pendingEvent);
  assert.equal(replay.deduped, true);
  pf = await PaymentFinalization.findOne({ paymentIntentId: 'pi_dup' }).lean();
  assert.equal(pf.status, 'refund_pending', 'replay must not advance the finalization');

  // Succeeded refund converges both Payment and PaymentFinalization.
  const succeededEvent = { id: 'evt_re_succeeded', ...refundEvent('refund.updated', 'succeeded', { id: 're_1' }) };
  const succeeded = await processStripeWebhookEvent(succeededEvent);
  assert.equal(succeeded.deduped, false);
  payment = await Payment.findOne({ providerReference: 'pi_dup' }).lean();
  assert.equal(payment.status, 'refunded');
  pf = await PaymentFinalization.findOne({ paymentIntentId: 'pi_dup' }).lean();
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
    paymentIntents: { retrieve: async () => ({ id: 'pi_dup', status: 'succeeded', amount: 15000, currency: 'eur', latest_charge: 'ch_dup' }) },
    charges: { retrieve: async () => ({ id: 'ch_dup', payment_intent: 'pi_other', refunded: true, amount_refunded: 15000, amount: 15000, currency: 'eur' }) }
  };
  await assert.rejects(
    () => verifyDuplicateRefundSucceeded({ session: session.toObject(), stripe }),
    /does not belong/
  );
});

test('verifyDuplicateRefundSucceeded rejects an amount mismatch', async () => {
  const { session } = await seedCompletion();
  const stripe = {
    paymentIntents: { retrieve: async () => ({ id: 'pi_dup', status: 'succeeded', amount: 9999, currency: 'eur', latest_charge: 'ch_dup' }) },
    charges: { retrieve: async () => ({ id: 'ch_dup', payment_intent: 'pi_dup', refunded: true, amount_refunded: 9999, amount: 9999, currency: 'eur' }) }
  };
  await assert.rejects(
    () => verifyDuplicateRefundSucceeded({ session: session.toObject(), stripe }),
    /amount/
  );
});

test('completion refuses when the Payment ledger row has not converged to refunded', async () => {
  await seedCompletion({ paymentStatus: 'paid' });
  await assert.rejects(
    () => completeDuplicateRefund({
      checkoutId: 'dup_checkout', paymentIntentId: 'pi_dup', stripe: refundedStripe(), actor: 'ops.tester'
    }),
    /ledger not converged/
  );
});

test('completion refuses when the finalization job is not terminal', async () => {
  await seedCompletion({ jobTerminal: false });
  await assert.rejects(
    () => completeDuplicateRefund({
      checkoutId: 'dup_checkout', paymentIntentId: 'pi_dup', stripe: refundedStripe(), actor: 'ops.tester'
    }),
    /not terminal/
  );
});

test('verifyOperatorAuthorization accepts a valid admin/operator token and rejects others', () => {
  const secret = 'test-secret';
  const adminToken = createToken(
    { sub: 'ops.tester', role: 'admin', tv: '1', iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 3600 },
    secret
  );
  const operatorToken = createToken(
    { sub: 'ops.tester2', role: 'operator', tv: '1', iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 3600 },
    secret
  );
  const cleanerToken = createToken(
    { sub: 'cleaner', role: 'cleaner', tv: '1', iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 3600 },
    secret
  );

  assert.deepEqual(verifyOperatorAuthorization({ token: adminToken, secret }), { actorId: 'ops.tester', role: 'admin' });
  assert.deepEqual(verifyOperatorAuthorization({ token: operatorToken, secret }), { actorId: 'ops.tester2', role: 'operator' });
  assert.equal(verifyOperatorAuthorization({ token: cleanerToken, secret }), null, 'cleaner is not authorized');
  assert.equal(verifyOperatorAuthorization({ token: 'garbage.token', secret }), null, 'invalid signature rejected');
  assert.equal(verifyOperatorAuthorization({ token: adminToken, secret: 'wrong-secret' }), null, 'wrong secret rejected');
  assert.equal(verifyOperatorAuthorization({ token: null, secret }), null, 'missing token rejected');
});
