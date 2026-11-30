'use strict';

/**
 * Genuine lifecycle regression: public quote -> V2 checkout session -> payment
 * finalization -> Booking persistence -> canonical cancellation settlement.
 * Uses the real routes and a mocked Stripe transport only.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const request = require('supertest');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const Cabin = require('../models/Cabin');
const Booking = require('../models/Booking');
const CheckoutSession = require('../models/CheckoutSession');
const CancellationPolicy = require('../models/CancellationPolicy');
const GiftVoucher = require('../models/GiftVoucher');
const bookingRoutes = require('../routes/bookingRoutes');
const { transitionReservation } = require('../services/ops/domain/reservationWriteService');
const {
  calculateCancellationOutcome
} = require('../services/cancellationPolicyService');
const {
  LEGAL_ACCEPTANCE_TERMS_VERSION,
  LEGAL_ACCEPTANCE_ACTIVITY_RISK_VERSION,
  LEGAL_ACCEPTANCE_CANCELLATION_POLICY_CODE,
  LEGAL_ACCEPTANCE_CANCELLATION_POLICY_VERSION,
  LEGAL_ACCEPTANCE_CANCELLATION_POLICY_URL,
  LEGAL_ACCEPTANCE_CHECKBOX_1_TEXT,
  LEGAL_ACCEPTANCE_CHECKBOX_2_TEXT
} = require('../config/legalAcceptance');
const { seedDefaultCancellationPolicies } = require('./testHelpers/cancellationPolicyFixture.cjs');

let mongo;
let app;
let savedFlag;
let savedPersist;
let savedRequired;

function daysFromNow(days) {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return d;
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
    checkbox1TextSnapshot: LEGAL_ACCEPTANCE_CHECKBOX_1_TEXT,
    checkbox2TextSnapshot: LEGAL_ACCEPTANCE_CHECKBOX_2_TEXT
  };
}

function buildStripeMock() {
  let created = null;
  return {
    paymentIntents: {
      create: async (payload) => {
        created = {
          id: 'pi_e2e_policy_1',
          client_secret: 'cs_e2e_policy_1',
          amount: payload.amount,
          metadata: { ...(payload.metadata || {}) },
          status: 'requires_payment_method'
        };
        return created;
      },
      retrieve: async (id) => {
        if (!created || id !== created.id) throw new Error('unexpected payment intent');
        return { ...created, status: 'succeeded' };
      },
      update: async (id, payload) => {
        if (!created || id !== created.id) throw new Error('unexpected payment intent update');
        if (payload?.metadata) created.metadata = { ...created.metadata, ...payload.metadata };
        return created;
      },
      cancel: async () => ({ status: 'canceled' })
    }
  };
}

test.before(async () => {
  savedFlag = process.env.CHECKOUT_SESSION_V2;
  savedPersist = process.env.FINALIZE_INTENT_PERSIST;
  savedRequired = process.env.FINALIZE_INTENT_REQUIRED_FOR_PI;
  process.env.CHECKOUT_SESSION_V2 = '1';
  process.env.FINALIZE_INTENT_PERSIST = '1';
  process.env.FINALIZE_INTENT_REQUIRED_FOR_PI = '1';
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  await Promise.all([
    Cabin.syncIndexes(),
    Booking.syncIndexes(),
    CheckoutSession.syncIndexes(),
    CancellationPolicy.syncIndexes()
  ]);
  await seedDefaultCancellationPolicies();
  app = express();
  app.set('trust proxy', 1);
  app.use(express.json());
  app.use('/api/bookings', bookingRoutes);
});

test.after(async () => {
  for (const [key, value] of [
    ['CHECKOUT_SESSION_V2', savedFlag],
    ['FINALIZE_INTENT_PERSIST', savedPersist],
    ['FINALIZE_INTENT_REQUIRED_FOR_PI', savedRequired]
  ]) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  bookingRoutes.__resetStripeClientForTesting();
  await mongoose.disconnect();
  await mongo.stop();
});

test.beforeEach(async () => {
  await Promise.all([
    Booking.deleteMany({}),
    CheckoutSession.deleteMany({}),
    Cabin.deleteMany({}),
    GiftVoucher.deleteMany({})
  ]);
});

test('real quote->checkout->finalize persists policy and settles exactly once', async () => {
  const cabin = await Cabin.create({
    name: 'E2E Policy Cabin',
    slug: 'e2e-policy-cabin',
    description: 'E2E policy test',
    capacity: 4,
    minGuests: 1,
    pricePerNight: 180,
    minNights: 1,
    imageUrl: '/uploads/cabins/e2e.jpg',
    location: 'Bansko',
    isActive: true,
    transportOptions: []
  });
  const checkIn = daysFromNow(40);
  const checkOut = daysFromNow(43);
  const stripe = buildStripeMock();
  bookingRoutes.__setStripeClientForTesting(stripe);

  const prepRes = await request(app)
    .post('/api/bookings/create-payment-intent')
    .set('X-Forwarded-For', '10.99.0.1')
    .send({
      cabinId: String(cabin._id),
      checkIn: checkIn.toISOString(),
      checkOut: checkOut.toISOString(),
      adults: 2,
      children: 0
    });
  assert.equal(prepRes.status, 409);
  assert.equal(prepRes.body.code, 'FINALIZE_INTENT_REQUIRED');
  const checkoutId = prepRes.body.details?.checkoutId;
  assert.ok(checkoutId);

  const finalizeBody = {
    guestInfo: {
      firstName: 'E2E',
      lastName: 'Policy',
      email: 'e2e-policy@example.com',
      phone: '+359811111111'
    },
    legalAcceptance: legalAcceptance(),
    experienceKeys: []
  };
  const persistRes = await request(app)
    .put(`/api/bookings/checkout-sessions/${checkoutId}/finalize-intent`)
    .set('X-Forwarded-For', '10.99.0.3')
    .send(finalizeBody);
  assert.equal(persistRes.status, 200, `status=${persistRes.status} ${JSON.stringify(persistRes.body)}`);

  const createRes = await request(app)
    .post('/api/bookings/create-payment-intent')
    .set('X-Forwarded-For', '10.99.0.1')
    .send({
      cabinId: String(cabin._id),
      checkIn: checkIn.toISOString(),
      checkOut: checkOut.toISOString(),
      adults: 2,
      children: 0,
      checkoutId
    });
  assert.equal(createRes.status, 200, JSON.stringify(createRes.body));

  const session = await CheckoutSession.findOne({ checkoutId }).lean();
  assert.ok(session.quoteSnapshot.cancellationPolicySnapshot, JSON.stringify(Object.keys(session.quoteSnapshot || {})));
  assert.equal(session.quoteSnapshot.cancellationPolicySnapshot.code, 'normal-stay-standard');
  assert.equal(session.quoteSnapshot.cancellationPolicySnapshot.version, 2);

  const bookingRes = await request(app)
    .post('/api/bookings')
    .set('X-Forwarded-For', '10.99.0.2')
    .send({
      cabinId: String(cabin._id),
      checkIn: checkIn.toISOString(),
      checkOut: checkOut.toISOString(),
      adults: 2,
      children: 0,
      checkoutId,
      paymentIntentId: 'pi_e2e_policy_1',
      guestInfo: {
        firstName: 'E2E',
        lastName: 'Policy',
        email: 'e2e-policy@example.com',
        phone: '+359811111111'
      },
      legalAcceptance: legalAcceptance()
    });
  assert.equal(bookingRes.status, 201, JSON.stringify(bookingRes.body));

  const booking = await Booking.findOne({ checkoutId });
  assert.ok(booking);
  const frozen = booking.resourceFinalizationSnapshot?.cancellationPolicy;
  assert.ok(frozen, JSON.stringify(booking.resourceFinalizationSnapshot || null));
  assert.equal(frozen.code, 'normal-stay-standard');
  assert.equal(frozen.version, 2);
  assert.deepEqual(frozen.refundTiers, session.quoteSnapshot.cancellationPolicySnapshot.refundTiers);
  assert.equal(booking.legalAcceptance.cancellationPolicyCode, 'normal-stay-standard');
  assert.equal(booking.legalAcceptance.cancellationPolicyVersion, 2);

  // Policy mutation after checkout must not change accepted booking evidence.
  const originalTiers = frozen.refundTiers.map((t) => ({ ...t }));
  await CancellationPolicy.updateOne(
    { code: 'normal-stay-standard', version: 2 },
    { $set: { refundTiers: [{ minDaysBeforeArrival: 0, maxDaysBeforeArrival: null, refundPercent: 0 }] } }
  );
  const reloaded = await Booking.findById(booking._id).lean();
  assert.deepEqual(
    reloaded.resourceFinalizationSnapshot.cancellationPolicy.refundTiers,
    originalTiers
  );

  const outcome = calculateCancellationOutcome({
    policySnapshot: reloaded.resourceFinalizationSnapshot.cancellationPolicy,
    arrivalDate: reloaded.checkIn,
    bookingTimestamp: reloaded.createdAt,
    cancellationTimestamp: new Date(),
    cancellableAmount: (Number(reloaded.stripePaidAmountCents) || 0) / 100,
    eventType: 'customer_cancellation'
  });
  assert.equal(outcome.refundPercent, 100);

  const paidCents = Number(reloaded.stripePaidAmountCents) || 0;
  assert.ok(paidCents > 0);

  const cancelResult = await transitionReservation({
    bookingId: booking._id,
    kind: 'cancel',
    reason: 'E2E policy settlement',
    settlement: { outcome: 'credits_issued', creditAmountCents: paidCents },
    ctx: { user: { id: 'e2e-admin', role: 'admin' }, route: 'e2e' }
  });
  assert.equal(cancelResult.status, 'cancelled');
  assert.equal(cancelResult.cancellationSettlement.outcome, 'credits_issued');
  assert.equal(cancelResult.cancellationSettlement.creditAmountCents, paidCents);

  const cancelled = await Booking.findById(booking._id).lean();
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.cancellationSettlement.creditAmountCents, paidCents);
  assert.ok(cancelled.cancellationSettlement.compensationGiftVoucherId);

  const voucher = await GiftVoucher.findById(
    cancelled.cancellationSettlement.compensationGiftVoucherId
  ).lean();
  assert.ok(voucher);
  assert.equal(voucher.amountOriginalCents, paidCents);
});
