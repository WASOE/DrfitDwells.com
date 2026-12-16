/**
 * P1 B3.0 — Emergency terminal reconciliation for duplicate paid checkouts.
 *
 * Verifies that a terminally-dispositioned duplicate paid checkout is suppressed
 * by the reconciler (no re-selection, no occurrenceCount bump, no re-open) and
 * that the original booking/payment/session are preserved untouched.
 *
 * Run: node --test --test-concurrency=1 server/scripts/checkoutTerminalReconciliation.p1b3.0.test.cjs
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const CheckoutSession = require('../models/CheckoutSession');
const CheckoutFinalizationJob = require('../models/CheckoutFinalizationJob');
const PaymentResolutionIssue = require('../models/PaymentResolutionIssue');
const Payment = require('../models/Payment');

const {
  RECONCILE_CLASSIFICATIONS,
  inspectPaidCheckoutSubject,
  discoverReconcileCandidates,
  reconcilePaidCheckoutSubject
} = require('../services/checkout/reconcilePaidCheckoutFinalization');

let mongoServer;

const TERMINAL_REASON = 'duplicate_stay_conflict_terminalized_for_controlled_refund';

function nextPi(prefix) {
  return `pi_${prefix}_${Math.random().toString(36).slice(2, 10)}`;
}

function buildSession(checkoutId, canonicalPaymentIntentId, overrides = {}) {
  return CheckoutSession.create({
    checkoutId,
    flowVersion: 'v2',
    status: 'paid',
    paymentStatus: 'paid',
    finalizeStatus: 'open',
    canonicalPaymentIntentId,
    expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
    ...overrides
  });
}

function buildJob(checkoutId, paymentIntentId, overrides = {}) {
  return CheckoutFinalizationJob.create({
    checkoutId,
    paymentIntentId,
    status: 'failed_permanent',
    stage: 'acquire_lock',
    lastErrorCode: 'DUPLICATE_STAY_CONFLICT',
    createdReason: 'webhook',
    ...overrides
  });
}

function buildPayment(paymentIntentId, reservationId = null, overrides = {}) {
  return Payment.create({
    provider: 'stripe',
    providerReference: paymentIntentId,
    status: 'paid',
    amount: 150,
    currency: 'eur',
    source: 'webhook',
    reservationId,
    metadata: { checkoutId: paymentIntentId.split('_')[2] || null },
    ...overrides
  });
}

function buildIssue(paymentIntentId, occurrenceCount = 542) {
  return PaymentResolutionIssue.create({
    paymentIntentId,
    status: 'needs_review',
    issueType: 'paid_booking_conflict',
    errorCode: 'DUPLICATE_STAY_CONFLICT',
    occurrenceCount,
    firstFailedAt: new Date(),
    lastFailedAt: new Date()
  });
}

async function seedDanielaScenario() {
  const originalCheckoutId = 'orig_checkout_daniela_01';
  const originalPi = nextPi('orig');
  const duplicateCheckoutId = 'dup_checkout_daniela_02';
  const duplicatePi = nextPi('dup');

  const originalSession = await buildSession(originalCheckoutId, originalPi, {
    finalizeStatus: 'finalized',
    bookingId: new mongoose.Types.ObjectId()
  });
  const originalPayment = await buildPayment(originalPi, originalSession.bookingId);

  const duplicateSession = await buildSession(duplicateCheckoutId, duplicatePi, {
    finalizeStatus: 'open',
    bookingId: null
  });
  const duplicateJob = await buildJob(duplicateCheckoutId, duplicatePi);
  const duplicatePayment = await buildPayment(duplicatePi, null);
  const duplicateIssue = await buildIssue(duplicatePi, 542);

  return {
    original: { session: originalSession, payment: originalPayment, pi: originalPi },
    duplicate: {
      session: duplicateSession,
      job: duplicateJob,
      payment: duplicatePayment,
      issue: duplicateIssue,
      checkoutId: duplicateCheckoutId,
      pi: duplicatePi
    }
  };
}

test.before(async () => {
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());
  await Promise.all([
    CheckoutSession.syncIndexes(),
    CheckoutFinalizationJob.syncIndexes(),
    PaymentResolutionIssue.syncIndexes(),
    Payment.syncIndexes()
  ]);
});

test.beforeEach(async () => {
  await Promise.all([
    CheckoutSession.deleteMany({}),
    CheckoutFinalizationJob.deleteMany({}),
    PaymentResolutionIssue.deleteMany({}),
    Payment.deleteMany({})
  ]);
});

test.after(async () => {
  await mongoose.disconnect();
  if (mongoServer) await mongoServer.stop();
});

test('failed_permanent duplicate classifies as open_manual_review before terminalization', async () => {
  const { duplicate } = await seedDanielaScenario();
  const inspection = await inspectPaidCheckoutSubject({
    checkoutId: duplicate.checkoutId,
    paymentIntentId: duplicate.pi
  });
  assert.equal(inspection.classification, RECONCILE_CLASSIFICATIONS.PERMANENT_FINALIZATION_FAILURE);
  assert.equal(inspection.repairAction, 'open_manual_review');
});

test('terminalized job is suppressed with repairAction none', async () => {
  const { duplicate } = await seedDanielaScenario();
  await CheckoutFinalizationJob.updateOne(
    { _id: duplicate.job._id },
    { $set: { resolutionStatus: 'terminal', terminalAt: new Date(), terminalReason: TERMINAL_REASON } }
  );

  const inspection = await inspectPaidCheckoutSubject({
    checkoutId: duplicate.checkoutId,
    paymentIntentId: duplicate.pi
  });
  assert.equal(inspection.classification, RECONCILE_CLASSIFICATIONS.TERMINAL_RECONCILIATION_SUPPRESSED);
  assert.equal(inspection.repairAction, 'none');
});

test('terminal session paymentDisposition is suppressed', async () => {
  const { duplicate } = await seedDanielaScenario();
  await CheckoutSession.updateOne(
    { _id: duplicate.session._id },
    { $set: { paymentDisposition: 'refund_required' } }
  );

  const inspection = await inspectPaidCheckoutSubject({
    checkoutId: duplicate.checkoutId,
    paymentIntentId: duplicate.pi
  });
  assert.equal(inspection.classification, RECONCILE_CLASSIFICATIONS.TERMINAL_RECONCILIATION_SUPPRESSED);
  assert.equal(inspection.repairAction, 'none');
});

test('resolved/refunded issue status is suppressed', async () => {
  const { duplicate } = await seedDanielaScenario();
  await PaymentResolutionIssue.updateOne(
    { _id: duplicate.issue._id },
    { $set: { status: 'refunded', resolvedAt: new Date() } }
  );

  const inspection = await inspectPaidCheckoutSubject({
    checkoutId: duplicate.checkoutId,
    paymentIntentId: duplicate.pi
  });
  assert.equal(inspection.classification, RECONCILE_CLASSIFICATIONS.TERMINAL_RECONCILIATION_SUPPRESSED);
  assert.equal(inspection.repairAction, 'none');
});

test('candidate discovery excludes terminally-dispositioned jobs', async () => {
  const { duplicate } = await seedDanielaScenario();
  await CheckoutFinalizationJob.updateOne(
    { _id: duplicate.job._id },
    { $set: { resolutionStatus: 'terminal', terminalAt: new Date(), terminalReason: TERMINAL_REASON } }
  );
  await CheckoutSession.updateOne(
    { _id: duplicate.session._id },
    { $set: { paymentDisposition: 'refund_required' } }
  );

  const candidates = await discoverReconcileCandidates({});
  const terminalJobIncluded = candidates.some((c) => c.checkoutId === duplicate.checkoutId);
  assert.equal(terminalJobIncluded, false, 'terminalized duplicate must be excluded from discovery');
});

test('reconcile execute after terminalization does not bump occurrenceCount', async () => {
  const { duplicate } = await seedDanielaScenario();
  await CheckoutFinalizationJob.updateOne(
    { _id: duplicate.job._id },
    { $set: { resolutionStatus: 'terminal', terminalAt: new Date(), terminalReason: TERMINAL_REASON } }
  );

  const before = await PaymentResolutionIssue.findById(duplicate.issue._id).lean();
  const outcome = await reconcilePaidCheckoutSubject({
    checkoutId: duplicate.checkoutId,
    paymentIntentId: duplicate.pi,
    execute: true,
    automatic: true
  });
  assert.equal(outcome.classification, RECONCILE_CLASSIFICATIONS.TERMINAL_RECONCILIATION_SUPPRESSED);
  assert.equal(outcome.repairAction, 'none');

  const after = await PaymentResolutionIssue.findById(duplicate.issue._id).lean();
  assert.equal(after.occurrenceCount, before.occurrenceCount, 'occurrenceCount must not change');
  assert.equal(after.status, 'needs_review');
});

test('terminalizing the duplicate preserves the original booking/payment/session', async () => {
  const { original, duplicate } = await seedDanielaScenario();

  await CheckoutFinalizationJob.updateOne(
    { _id: duplicate.job._id },
    { $set: { resolutionStatus: 'terminal', terminalAt: new Date(), terminalReason: TERMINAL_REASON } }
  );
  await CheckoutSession.updateOne(
    { _id: duplicate.session._id },
    { $set: { paymentDisposition: 'refund_required' } }
  );

  await reconcilePaidCheckoutSubject({
    checkoutId: duplicate.checkoutId,
    paymentIntentId: duplicate.pi,
    execute: true,
    automatic: true
  });

  const origSession = await CheckoutSession.findById(original.session._id).lean();
  assert.equal(origSession.finalizeStatus, 'finalized');
  assert.equal(String(origSession.bookingId), String(original.session.bookingId));
  assert.equal(origSession.paymentDisposition, 'none');

  const origPayment = await Payment.findById(original.payment._id).lean();
  assert.equal(origPayment.status, 'paid');
  assert.equal(String(origPayment.reservationId), String(original.session.bookingId));

  const dupPayment = await Payment.findById(duplicate.payment._id).lean();
  assert.equal(dupPayment.reservationId, null, 'duplicate payment remains unlinked');
});
