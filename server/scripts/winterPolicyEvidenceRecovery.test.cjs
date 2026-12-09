'use strict';

/**
 * Winter cancellation-policy evidence recovery. MongoMemoryServer only.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const Booking = require('../models/Booking');
const CheckoutSession = require('../models/CheckoutSession');
const CancellationPolicy = require('../models/CancellationPolicy');
const {
  runRecovery,
  classifyBookingPolicyEvidence
} = require('./recoverWinterCancellationPolicyEvidence.cjs');
const { hashFinalizeIntent } = require('../services/checkout/finalizeIntentService');

let mongoServer;

const POLICY = {
  code: 'winter-2026',
  version: 2,
  internalName: 'Winter 2026',
  policyType: 'normal_stay',
  correctionWindowHours: 48,
  correctionWindowMinDaysBeforeArrival: 7,
  refundTiers: [{ minDaysBeforeArrival: 0, maxDaysBeforeArrival: null, refundPercent: 0 }],
  cashRefundAdminFeeCents: 0
};

async function seedPolicy() {
  await CancellationPolicy.collection.insertOne({
    _id: new mongoose.Types.ObjectId(),
    ...POLICY,
    status: 'active',
    createdAt: new Date('2026-09-01T00:00:00Z'),
    updatedAt: new Date('2026-09-01T00:00:00Z')
  });
}

async function insertBooking({ id = new mongoose.Types.ObjectId(), checkoutId, sessionId, overrides = {} } = {}) {
  await Booking.collection.insertOne({
    _id: id,
    cabinId: new mongoose.Types.ObjectId(),
    checkIn: new Date('2026-12-15T15:00:00Z'),
    checkOut: new Date('2026-12-18T11:00:00Z'),
    status: 'confirmed',
    adults: 2,
    children: 0,
    guestInfo: {
      firstName: 'Test',
      lastName: 'Guest',
      email: 'guest@example.com',
      phone: '+359000000000'
    },
    totalPrice: 600,
    checkoutId: checkoutId || null,
    checkoutSessionId: sessionId || null,
    createdAt: new Date('2026-11-01T00:00:00Z'),
    updatedAt: new Date('2026-11-01T00:00:00Z'),
    ...overrides
  });
  return Booking.findById(id).lean();
}

async function insertSession({ checkoutId, finalizeIntent, finalizeIntentHash, quoteSnapshot, sessionId }) {
  const _id = sessionId || new mongoose.Types.ObjectId();
  await CheckoutSession.collection.insertOne({
    _id,
    checkoutId,
    finalizeIntent,
    finalizeIntentHash,
    quoteSnapshot: quoteSnapshot || null,
    quoteSnapshotHash: quoteSnapshot ? 'quote-hash' : null,
    createdAt: new Date('2026-11-01T00:00:00Z'),
    updatedAt: new Date('2026-11-01T00:00:00Z')
  });
  return String(_id);
}

function finalizeIntentFor(identity) {
  return {
    schemaVersion: 2,
    capturedAt: new Date('2026-11-01T00:00:00Z'),
    legalAcceptance: {
      acceptedTermsAndCancellation: true,
      acceptedActivityRisk: true,
      cancellationPolicyCode: identity.code,
      cancellationPolicyVersion: identity.version,
      cancellationPolicyUrl: `https://driftdwells.com/policies/${identity.code}-v${identity.version}`
    }
  };
}

test.before(async () => {
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());
});

test.after(async () => {
  await mongoose.disconnect();
  await mongoServer.stop();
});

test.beforeEach(async () => {
  await Promise.all([
    Booking.deleteMany({}),
    CheckoutSession.deleteMany({}),
    CancellationPolicy.deleteMany({})
  ]);
  await seedPolicy();
});

test('recovers the exact hash-verified identity from the checkout session', async () => {
  const intent = finalizeIntentFor(POLICY);
  const checkoutId = 'chk_winter_recover_1';
  const sessionId = await insertSession({
    checkoutId,
    finalizeIntent: intent,
    finalizeIntentHash: hashFinalizeIntent(intent),
    quoteSnapshot: {
      cancellationPolicySnapshot: {
        code: POLICY.code,
        version: POLICY.version,
        url: 'https://driftdwells.com/policies/winter-2026-v2'
      }
    }
  });
  const booking = await insertBooking({ checkoutId, sessionId });

  const report = await runRecovery({ from: '2026-10-01', to: '2027-03-31', apply: false });
  assert.equal(report.byStatus.recoverable, 1);
  const row = report.results[0];
  assert.equal(row.decision.source, 'checkout_session_finalize_intent');
  assert.deepEqual(row.decision.identity, { code: POLICY.code, version: POLICY.version });

  const applied = await runRecovery({
    from: '2026-10-01',
    to: '2027-03-31',
    apply: true,
    confirmed: true
  });
  assert.equal(applied.applied, 1);

  const after = await Booking.findById(booking._id).lean();
  assert.equal(after.legalAcceptance.cancellationPolicyCode, POLICY.code);
  assert.equal(after.legalAcceptance.cancellationPolicyVersion, POLICY.version);
  assert.equal(after.policyEvidenceRecovery.source, 'checkout_session_finalize_intent');
  assert.equal(after.policyEvidenceRecovery.checkoutSessionId, sessionId);
  // Never fabricate a frozen policy snapshot.
  assert.equal(after.resourceFinalizationSnapshot, undefined);
});

test('refuses a session whose finalize-intent hash does not match', async () => {
  const intent = finalizeIntentFor(POLICY);
  const checkoutId = 'chk_winter_hash_bad';
  await insertSession({
    checkoutId,
    finalizeIntent: intent,
    finalizeIntentHash: 'deadbeef'.repeat(8),
    quoteSnapshot: null
  });
  await insertBooking({ checkoutId });

  const report = await runRecovery({ from: '2026-10-01', to: '2027-03-31', apply: true, confirmed: true });
  assert.equal(report.byStatus.integrity_failed, 1);
  assert.equal(report.applied, 0);
});

test('conflicting finalize and quote identities are never resolved by guessing', async () => {
  const intent = finalizeIntentFor(POLICY);
  const checkoutId = 'chk_winter_conflict';
  await insertSession({
    checkoutId,
    finalizeIntent: intent,
    finalizeIntentHash: hashFinalizeIntent(intent),
    quoteSnapshot: {
      cancellationPolicySnapshot: { code: POLICY.code, version: 1 }
    }
  });
  const booking = await insertBooking({ checkoutId });

  const report = await runRecovery({ from: '2026-10-01', to: '2027-03-31', apply: true, confirmed: true });
  assert.equal(report.byStatus.conflict, 1);
  assert.equal(report.applied, 0);
  const after = await Booking.findById(booking._id).lean();
  assert.equal(after.legalAcceptance, undefined);
});

test('a recorded identity that does not exist as a policy is not applied', async () => {
  const identity = { code: POLICY.code, version: 9 };
  const intent = finalizeIntentFor(identity);
  const checkoutId = 'chk_winter_missing_policy';
  await insertSession({
    checkoutId,
    finalizeIntent: intent,
    finalizeIntentHash: hashFinalizeIntent(intent)
  });
  await insertBooking({ checkoutId });

  const report = await runRecovery({ from: '2026-10-01', to: '2027-03-31', apply: true, confirmed: true });
  assert.equal(report.byStatus.policy_not_found, 1);
  assert.equal(report.applied, 0);
});

test('already-protected and already-accepted bookings are not rewritten', async () => {
  const frozen = await insertBooking({
    overrides: {
      resourceFinalizationSnapshot: {
        cancellationPolicy: { code: POLICY.code, version: POLICY.version }
      }
    }
  });
  const accepted = await insertBooking({
    overrides: {
      legalAcceptance: {
        cancellationPolicyCode: POLICY.code,
        cancellationPolicyVersion: POLICY.version
      }
    }
  });

  const report = await runRecovery({ from: '2026-10-01', to: '2027-03-31', apply: true, confirmed: true });
  assert.equal(report.byStatus.already_protected, 1);
  assert.equal(report.byStatus.already_accepted, 1);
  assert.equal(report.applied, 0);

  const frozenAfter = await Booking.findById(frozen._id).lean();
  assert.equal(frozenAfter.policyEvidenceRecovery, undefined);
  const acceptedAfter = await Booking.findById(accepted._id).lean();
  assert.equal(acceptedAfter.policyEvidenceRecovery, undefined);
});

test('missing evidence is reported and apply writes nothing', async () => {
  const booking = await insertBooking({});
  const report = await runRecovery({ from: '2026-10-01', to: '2027-03-31', apply: true, confirmed: true });
  assert.equal(report.byStatus.missing, 1);
  assert.equal(report.applied, 0);
  const after = await Booking.findById(booking._id).lean();
  assert.equal(after.legalAcceptance, undefined);
});

test('apply refuses without explicit confirmation', async () => {
  await assert.rejects(
    () => runRecovery({ from: '2026-10-01', to: '2027-03-31', apply: true, confirmed: false }),
    /confirm-evidence-recovery/
  );
});

test('pure classifier never substitutes the latest policy', () => {
  const decision = classifyBookingPolicyEvidence({
    booking: { _id: 'b1' },
    session: null,
    stripePi: null,
    policyExists: () => true
  });
  assert.equal(decision.status, 'missing');
});
