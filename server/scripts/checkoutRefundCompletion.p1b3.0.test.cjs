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
const Booking = require('../models/Booking');
const StripeEventEvidence = require('../models/StripeEventEvidence');
const {
  applyLegacyFinalizationCompatibility,
  processStripeWebhookEvent
} = require('../services/ops/ingestion/stripeIngestionService');
const {
  completeDuplicateRefund,
  verifyDuplicateRefundSucceeded,
  verifyDuplicateRefundLedgerAndJob,
  authorizeRefundCompletionOperator
} = require('../services/checkout/completeDuplicateRefundService');
const { createToken, verifyOpsAuthorization } = require('../middleware/adminAuth');
const OpsUser = require('../models/OpsUser');

let replSet;

function refundEvent(type, status, extra = {}) {
  return {
    type,
    data: { object: { object: type.startsWith('charge') ? 'charge' : 'refund', status, payment_intent: 'pi_dup', amount: 15000, ...extra } }
  };
}

function refundedStripe({ refunded = true, amountRefunded = 15000, amount = 15000 } = {}) {
  const pi = { id: 'pi_dup', status: 'succeeded', amount: 15000, currency: 'eur', latest_charge: 'ch_dup' };
  const charge = {
    id: 'ch_dup', payment_intent: 'pi_dup', refunded, amount_refunded: amountRefunded, amount, currency: 'eur'
  };
  return {
    paymentIntents: { retrieve: async () => pi },
    charges: { retrieve: async (id) => (id === 'ch_dup' ? charge : null) },
    refunds: {
      list: async () => ({
        data: [{ id: 're_1', status: 'succeeded', charge: 'ch_dup', amount, currency: 'eur' }]
      })
    }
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
    StripeEventEvidence.syncIndexes(), OpsUser.syncIndexes()
  ]);
});

test.beforeEach(async () => {
  await Promise.all([
    CheckoutSession.deleteMany({}), PaymentResolutionIssue.deleteMany({}),
    ManualReviewItem.deleteMany({}), PaymentFinalization.deleteMany({}),
    Payment.deleteMany({}), CheckoutFinalizationJob.deleteMany({}),
    StripeEventEvidence.collection.deleteMany({}), OpsUser.deleteMany({})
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

test('successful partial refund keeps the finalization refund_pending (actionable)', async () => {
  await seedFinalization('refund_pending');
  await applyLegacyFinalizationCompatibility(refundEvent('refund.updated', 'succeeded', { id: 're_1', amount: 5000 }));
  const pf = await PaymentFinalization.findOne({ paymentIntentId: 'pi_dup' }).lean();
  assert.equal(pf.status, 'refund_pending', 'a partial refund must stay pending, not advance to refunded');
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

test('partial charge.refunded does not advance PaymentFinalization to refunded', async () => {
  await seedFinalization('refund_pending');
  await applyLegacyFinalizationCompatibility({
    type: 'charge.refunded',
    data: { object: { object: 'charge', id: 'ch_dup', payment_intent: 'pi_dup', amount: 15000, amount_refunded: 5000 } }
  });
  const pf = await PaymentFinalization.findOne({ paymentIntentId: 'pi_dup' }).lean();
  assert.equal(pf.status, 'refund_pending', 'partial refund must stay pending, not advance to refunded');
});

test('stale refund.failed does not regress an already-refunded finalization', async () => {
  await seedFinalization('refunded');
  await applyLegacyFinalizationCompatibility(
    refundEvent('refund.failed', 'failed', { id: 're_1', failure_reason: 'expired_or_canceled' })
  );
  const pf = await PaymentFinalization.findOne({ paymentIntentId: 'pi_dup' }).lean();
  assert.equal(pf.status, 'refunded', 'a stale failure must not regress a succeeded refund');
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

  // Succeeded refund: Payment converges to partial (conservative; the refund
  // object alone cannot prove full), PaymentFinalization converges to refunded.
  const succeededEvent = { id: 'evt_re_succeeded', ...refundEvent('refund.updated', 'succeeded', { id: 're_1' }) };
  const succeeded = await processStripeWebhookEvent(succeededEvent);
  assert.equal(succeeded.deduped, false);
  payment = await Payment.findOne({ providerReference: 'pi_dup' }).lean();
  assert.equal(payment.status, 'partial', 'a succeeded refund-object event maps conservatively to partial');
  assert.equal(payment.amount, 150, 'original ledger amount preserved (not overwritten by the refund)');
  assert.equal(payment.currency, 'eur');
  pf = await PaymentFinalization.findOne({ paymentIntentId: 'pi_dup' }).lean();
  assert.equal(pf.status, 'refunded');

  // The authoritative charge.refunded (full) advances the Payment to refunded,
  // still preserving the original amount.
  const chargeRefundedEvent = {
    id: 'evt_charge_refunded',
    type: 'charge.refunded',
    data: { object: { object: 'charge', id: 'ch_dup', payment_intent: 'pi_dup', amount: 15000, amount_refunded: 15000, currency: 'eur' } }
  };
  await processStripeWebhookEvent(chargeRefundedEvent);
  payment = await Payment.findOne({ providerReference: 'pi_dup' }).lean();
  assert.equal(payment.status, 'refunded');
  assert.equal(payment.amount, 150, 'original ledger amount preserved through the complete path');
});

// --- duplicate refund completion (persisted records) ---

test('refunded never regresses to partial across both refund event orders (persisted records)', async () => {
  await seedFinalization('refund_pending');
  await Payment.create({
    provider: 'stripe', providerReference: 'pi_dup', status: 'paid',
    amount: 150, currency: 'eur', reservationId: null
  });
  const fullChargeRefunded = (id) => ({
    id,
    type: 'charge.refunded',
    data: { object: { object: 'charge', id: 'ch_dup', payment_intent: 'pi_dup', amount: 15000, amount_refunded: 15000, currency: 'eur' } }
  });

  // Order A: succeeded refund object (partial) then full charge.refunded.
  await processStripeWebhookEvent({ id: 'evt_a_succeeded', ...refundEvent('refund.updated', 'succeeded', { id: 're_1' }) });
  await processStripeWebhookEvent(fullChargeRefunded('evt_a_charge'));
  let payment = await Payment.findOne({ providerReference: 'pi_dup' }).lean();
  assert.equal(payment.status, 'refunded');

  // A later/repeated succeeded refund object must NOT regress refunded -> partial.
  await processStripeWebhookEvent({ id: 'evt_a_repeat', ...refundEvent('refund.updated', 'succeeded', { id: 're_1' }) });
  payment = await Payment.findOne({ providerReference: 'pi_dup' }).lean();
  assert.equal(payment.status, 'refunded', 'repeated succeeded refund must not regress refunded to partial');

  // Order B: full charge.refunded first, then a later succeeded refund object.
  await Payment.updateOne({ providerReference: 'pi_dup' }, { $set: { status: 'refunded', importedAt: new Date('2026-01-01T00:00:00Z') } });
  await processStripeWebhookEvent({ id: 'evt_b_late', created: 1767225600, ...refundEvent('refund.updated', 'succeeded', { id: 're_1' }) });
  payment = await Payment.findOne({ providerReference: 'pi_dup' }).lean();
  assert.equal(payment.status, 'refunded', 'later-arriving succeeded refund must not regress refunded to partial');
});

test('completion advances session, issue and manual-review item on verified full refund', async () => {
  const { session, issue, mri, payment, job } = await seedCompletion();
  const result = await completeDuplicateRefund({
    checkoutId: 'dup_checkout', paymentIntentId: 'pi_dup',
    stripe: refundedStripe(), actor: 'ops.tester', note: 'verified full refund'
  });

  // Persisted financial evidence: exact amount, currency and refund identity.
  assert.equal(result.paymentDisposition, 'refunded');
  assert.equal(result.chargeId, 'ch_dup');
  assert.equal(result.stripeRefundId, 're_1');
  assert.equal(result.amountRefundedCents, 15000);
  assert.equal(result.currency, 'eur');
  assert.equal(result.actor, 'ops.tester');

  const s = await CheckoutSession.findById(session._id).lean();
  assert.equal(s.paymentDisposition, 'refunded');
  const i = await PaymentResolutionIssue.findById(issue._id).lean();
  assert.equal(i.status, 'refunded');
  assert.ok(i.resolvedAt);
  assert.match(i.resolutionNote, /verified full refund/);
  assert.equal(i.metadata?.stripeRefundId, 're_1', 'verified Stripe refund ID persisted on the issue');
  const m = await ManualReviewItem.findById(mri._id).lean();
  assert.equal(m.status, 'resolved');
  assert.equal(m.resolution.resolvedBy, 'ops.tester');

  // Original payment/ledger preserved: the duplicate Payment stays unlinked and
  // the finalization job stays terminal — no booking is created.
  const p = await Payment.findById(payment._id).lean();
  assert.equal(p.reservationId, null, 'duplicate payment remains unlinked (no booking adoption)');
  const j = await CheckoutFinalizationJob.findById(job._id).lean();
  assert.equal(j.resolutionStatus, 'terminal');
  assert.equal(await Booking.countDocuments({ stripePaymentIntentId: 'pi_dup' }), 0);
});

test('completion refuses when no succeeded full-amount Stripe refund object exists', async () => {
  const { session } = await seedCompletion();
  const stripe = refundedStripe();
  stripe.refunds.list = async () => ({ data: [{ id: 're_1', status: 'failed', charge: 'ch_dup', amount: 15000, currency: 'eur' }] });
  await assert.rejects(
    () => completeDuplicateRefund({ checkoutId: 'dup_checkout', paymentIntentId: 'pi_dup', stripe, actor: 'ops.tester' }),
    /No succeeded full-amount Stripe refund object/
  );
  const s = await CheckoutSession.findById(session._id).lean();
  assert.equal(s.paymentDisposition, 'refund_required', 'no advancement without a succeeded refund object');
});

test('completion is blocked by an active recovery resolution hold', async () => {
  const { session, mri } = await seedCompletion();
  await ManualReviewItem.updateOne(
    { _id: mri._id },
    { $set: { 'resolutionHold.status': 'active', 'resolutionHold.heldAt': new Date() } }
  );
  await assert.rejects(
    () => completeDuplicateRefund({ checkoutId: 'dup_checkout', paymentIntentId: 'pi_dup', stripe: refundedStripe(), actor: 'ops.tester' }),
    /active recovery resolution hold/
  );
  // Nothing advances while a conflicting recovery hold exists.
  const s = await CheckoutSession.findById(session._id).lean();
  assert.equal(s.paymentDisposition, 'refund_required');
});

test('concurrent hold acquisition during the transaction aborts completion (hold-exclusion zero-match)', async () => {
  const { session, issue, mri } = await seedCompletion();
  const result = await completeDuplicateRefund({
    checkoutId: 'dup_checkout', paymentIntentId: 'pi_dup',
    stripe: refundedStripe(), actor: 'ops.tester',
    _testHookBeforeMriWrite: async () => {
      const otherSession = await mongoose.startSession();
      try {
        await otherSession.withTransaction(async () => {
          await ManualReviewItem.updateOne(
            { _id: mri._id },
            { $set: { 'resolutionHold.status': 'active', 'resolutionHold.kind': 'multi_unit_paid_orphan_recovery', 'resolutionHold.heldAt': new Date() } },
            { session: otherSession }
          );
        });
      } finally {
        await otherSession.endSession();
      }
    }
  }).then(() => null, (err) => err);

  assert.ok(result instanceof Error, 'a concurrent hold must abort completion');
  // The whole transaction rolled back: session, issue and MRI unchanged.
  const s = await CheckoutSession.findById(session._id).lean();
  assert.equal(s.paymentDisposition, 'refund_required', 'no partial advancement');
  const i = await PaymentResolutionIssue.findById(issue._id).lean();
  assert.equal(i.status, 'needs_review');
  const m = await ManualReviewItem.findById(mri._id).lean();
  assert.equal(m.status, 'open');
  assert.equal(m.resolutionHold.status, 'active', 'the concurrent hold is preserved');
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

test('verifyOpsAuthorization enforces the full Ops boundary (role, signature, active-user, token-version)', async () => {
  const secret = 'test-secret';
  const now = Math.floor(Date.now() / 1000);
  const makeToken = (payload) => createToken({ tv: '1', iat: now, exp: now + 3600, ...payload }, secret);

  // Legacy env tokens (no src) are authorized by signature + role only.
  const adminToken = makeToken({ sub: 'ops.tester', role: 'admin' });
  const operatorToken = makeToken({ sub: 'ops.tester2', role: 'operator' });
  const cleanerToken = makeToken({ sub: 'cleaner', role: 'cleaner' });

  assert.deepEqual(await verifyOpsAuthorization({ token: adminToken, secret }), { actorId: 'ops.tester', role: 'admin', src: 'legacy_env' });
  assert.deepEqual(await verifyOpsAuthorization({ token: operatorToken, secret }), { actorId: 'ops.tester2', role: 'operator', src: 'legacy_env' });
  // `cleaner` is a valid role in the existing OPS boundary (VALID_ROLES); the
  // boundary reuses adminAuth exactly.
  assert.deepEqual(await verifyOpsAuthorization({ token: cleanerToken, secret }), { actorId: 'cleaner', role: 'cleaner', src: 'legacy_env' });
  assert.equal(await verifyOpsAuthorization({ token: 'garbage.token', secret }), null, 'invalid signature rejected');
  assert.equal(await verifyOpsAuthorization({ token: adminToken, secret: 'wrong-secret' }), null, 'wrong secret rejected');
  assert.equal(await verifyOpsAuthorization({ token: null, secret }), null, 'missing token rejected');

  // ops_user tokens must pass the active-user + token-version (revocation) checks.
  const user = await OpsUser.create({
    email: 'op@example.com', name: 'Op', passwordHash: 'x', role: 'operator', isActive: true, tokenVersion: 1
  });
  const userId = String(user._id);
  const goodUserToken = makeToken({ sub: userId, role: 'operator', src: 'ops_user', tvUser: 1 });
  assert.deepEqual(await verifyOpsAuthorization({ token: goodUserToken, secret }), { actorId: userId, role: 'operator', src: 'ops_user' });

  const revokedToken = makeToken({ sub: userId, role: 'operator', src: 'ops_user', tvUser: 2 });
  assert.equal(await verifyOpsAuthorization({ token: revokedToken, secret }), null, 'token-version mismatch (revoked) rejected');

  await OpsUser.updateOne({ _id: user._id }, { $set: { isActive: false } });
  assert.equal(await verifyOpsAuthorization({ token: goodUserToken, secret }), null, 'inactive user rejected');
});

test('authorizeRefundCompletionOperator (CLI path) restricts to admin/operator and rejects cleaner', async () => {
  const secret = 'test-secret';
  const now = Math.floor(Date.now() / 1000);
  const makeToken = (payload) => createToken({ tv: '1', iat: now, exp: now + 3600, ...payload }, secret);

  const adminToken = makeToken({ sub: 'ops.admin', role: 'admin' });
  const operatorToken = makeToken({ sub: 'ops.operator', role: 'operator' });
  const cleanerToken = makeToken({ sub: 'ops.cleaner', role: 'cleaner' });

  // The CLI path authorizes admin/operator and rejects cleaner.
  assert.deepEqual(await authorizeRefundCompletionOperator({ token: adminToken, secret }), { actorId: 'ops.admin', role: 'admin', src: 'legacy_env' });
  assert.deepEqual(await authorizeRefundCompletionOperator({ token: operatorToken, secret }), { actorId: 'ops.operator', role: 'operator', src: 'legacy_env' });
  assert.equal(await authorizeRefundCompletionOperator({ token: cleanerToken, secret }), null, 'cleaner is rejected for the refund-completion action');
  assert.equal(await authorizeRefundCompletionOperator({ token: 'garbage.token', secret }), null, 'invalid signature rejected');
  assert.equal(await authorizeRefundCompletionOperator({ token: null, secret }), null, 'missing token rejected');

  // ops_user path: active operator passes, inactive or revoked fails.
  const user = await OpsUser.create({
    email: 'op2@example.com', name: 'Op2', passwordHash: 'x', role: 'operator', isActive: true, tokenVersion: 1
  });
  const userId = String(user._id);
  const goodUserToken = makeToken({ sub: userId, role: 'operator', src: 'ops_user', tvUser: 1 });
  assert.deepEqual(await authorizeRefundCompletionOperator({ token: goodUserToken, secret }), { actorId: userId, role: 'operator', src: 'ops_user' });

  await OpsUser.updateOne({ _id: user._id }, { $set: { isActive: false } });
  assert.equal(await authorizeRefundCompletionOperator({ token: goodUserToken, secret }), null, 'inactive user rejected');
});
