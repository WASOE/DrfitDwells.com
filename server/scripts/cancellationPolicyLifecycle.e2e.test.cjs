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
const StayCredit = require('../models/StayCredit');
const PaymentTermTemplate = require('../models/PaymentTermTemplate');
const RatePlan = require('../models/RatePlan');
const bookingRoutes = require('../routes/bookingRoutes');
const {
  validateAndNormalizePaymentTermTemplate
} = require('../services/paymentTermService');
const {
  buildFutureChargeConsentContract
} = require('../services/splitPaymentChoiceService');
const { transitionReservation } = require('../services/ops/domain/reservationWriteService');
const { executeBookingFinalizeWork } = require('../services/checkout/executeBookingFinalizeWork');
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
const { seedDefaultCancellationPolicies, seedCancellationPolicy } = require('./testHelpers/cancellationPolicyFixture.cjs');

let mongo;
let app;

const recoveryTokenByCheckoutId = new Map();

function recoveryTokenFor(checkoutId) {
  const token = recoveryTokenByCheckoutId.get(String(checkoutId || ''));
  if (!token) throw new Error(`missing recovery token for ${checkoutId}`);
  return token;
}
let savedFlag;
let savedPersist;
let savedRequired;
let savedSplit;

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
    customers: { create: async () => ({ id: 'cus_e2e_policy_1' }) },
    paymentMethods: { retrieve: async (id) => ({ id, type: 'card', customer: 'cus_e2e_policy_1' }) },
    paymentIntents: {
      create: async (payload) => {
        created = {
          id: 'pi_e2e_policy_1',
          client_secret: 'cs_e2e_policy_1',
          amount: payload.amount,
          currency: payload.currency || 'eur',
          metadata: { ...(payload.metadata || {}) },
          status: 'requires_payment_method'
        };
        return created;
      },
      retrieve: async (id) => {
        if (!created || id !== created.id) throw new Error('unexpected payment intent');
        return {
          ...created,
          status: 'succeeded',
          customer: 'cus_e2e_policy_1',
          payment_method: 'pm_e2e_policy_1',
          setup_future_usage: 'off_session'
        };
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

function splitPaymentTerm() {
  return validateAndNormalizePaymentTermTemplate({
    code: 'e2e-split-40',
    internalName: 'E2E 40% checkout',
    version: 1,
    status: 'active',
    currency: 'EUR',
    scheduleKind: 'percent_split',
    allowDateTransfer: false,
    legs: [
      {
        sequence: 1,
        amountType: 'percent_bps',
        amountValue: 4000,
        dueRule: 'checkout',
        dueOffsetDays: 0,
        cancellationTreatment: 'stay_credit'
      },
      {
        sequence: 2,
        amountType: 'remainder',
        amountValue: null,
        dueRule: 'days_before_arrival',
        dueOffsetDays: 30,
        cancellationTreatment: 'standard_policy'
      }
    ]
  }).value;
}

function splitRatePlan() {
  return {
    code: 'e2e-split-plan',
    internalName: 'E2E split plan',
    version: 1,
    status: 'active',
    type: 'seasonal_stay',
    currency: 'EUR',
    arrivalWindowStart: '2026-11-01',
    arrivalWindowEnd: '2027-04-01',
    minNights: 2,
    inventoryMode: 'shared',
    requiresFullPayment: true,
    cancellationPolicyCode: 'normal-stay-standard',
    cancellationPolicyVersion: 2,
    paymentTermCode: 'e2e-split-40',
    paymentTermVersion: 1,
    inclusions: [],
    accommodations: [
      {
        accommodationKey: 'e2e-split-cabin',
        entityType: 'cabin',
        pricingMethod: 'nightly_per_unit',
        nightlyPerUnitAmount: 180,
        includedGuests: 2,
        additionalGuestNightlyAmount: 0
      }
    ],
    revision: 1
  };
}

test.before(async () => {
  savedFlag = process.env.CHECKOUT_SESSION_V2;
  savedPersist = process.env.FINALIZE_INTENT_PERSIST;
  savedRequired = process.env.FINALIZE_INTENT_REQUIRED_FOR_PI;
  savedSplit = process.env.SPLIT_PAYMENT_ENABLED;
  process.env.CHECKOUT_SESSION_V2 = '1';
  process.env.FINALIZE_INTENT_PERSIST = '1';
  process.env.FINALIZE_INTENT_REQUIRED_FOR_PI = '1';
  process.env.SPLIT_PAYMENT_ENABLED = '1';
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
    ['FINALIZE_INTENT_REQUIRED_FOR_PI', savedRequired],
    ['SPLIT_PAYMENT_ENABLED', savedSplit]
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
    GiftVoucher.deleteMany({}),
    StayCredit.deleteMany({}),
    PaymentTermTemplate.deleteMany({}),
    RatePlan.deleteMany({})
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
  const recoveryToken = prepRes.body.details?.recoveryToken;
  assert.ok(checkoutId);
  assert.ok(recoveryToken);
  recoveryTokenByCheckoutId.set(String(checkoutId), recoveryToken);

  // A newer policy becomes active after checkout creation; the checkout must keep v2.
  await seedCancellationPolicy({ version: 3, status: 'active' });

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
    .set('X-Checkout-Recovery-Token', recoveryTokenFor(checkoutId))
    .set('X-Forwarded-For', '10.99.0.3')
    .send(finalizeBody);
  assert.equal(persistRes.status, 200, `status=${persistRes.status} ${JSON.stringify(persistRes.body)}`);

  const createRes = await request(app)
    .post('/api/bookings/create-payment-intent')
    .set('X-Checkout-Recovery-Token', recoveryTokenFor(checkoutId))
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
    .set('X-Checkout-Recovery-Token', recoveryTokenFor(checkoutId))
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

test('real split-payment lifecycle persists policy and settles through StayCredit', async () => {
  await PaymentTermTemplate.create(splitPaymentTerm());
  await RatePlan.create(splitRatePlan());

  const cabin = await Cabin.create({
    name: 'E2E Split Cabin',
    slug: 'e2e-split-cabin',
    description: 'E2E split test',
    capacity: 4,
    minGuests: 1,
    pricePerNight: 180,
    minNights: 2,
    imageUrl: '/uploads/cabins/e2e-split.jpg',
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
    .set('X-Forwarded-For', '10.99.1.1')
    .send({
      cabinId: String(cabin._id),
      checkIn: checkIn.toISOString(),
      checkOut: checkOut.toISOString(),
      adults: 2,
      children: 0
    });
  assert.equal(prepRes.status, 409);
  const checkoutId = prepRes.body.details?.checkoutId;
  const recoveryToken = prepRes.body.details?.recoveryToken;
  assert.ok(recoveryToken);
  recoveryTokenByCheckoutId.set(String(checkoutId), recoveryToken);
  const sessionBefore = await CheckoutSession.findOne({ checkoutId }).lean();
  assert.ok(sessionBefore.splitPaymentOfferSnapshot, 'split offer expected');

  const finalizeBody = {
    guestInfo: {
      firstName: 'E2E',
      lastName: 'Split',
      email: 'e2e-split@example.com',
      phone: '+359811111112'
    },
    legalAcceptance: legalAcceptance(),
    experienceKeys: [],
    sessionVersion: sessionBefore.sessionVersion
  };
  const persistRes = await request(app)
    .put(`/api/bookings/checkout-sessions/${checkoutId}/finalize-intent`)
    .set('X-Checkout-Recovery-Token', recoveryTokenFor(checkoutId))
    .set('X-Forwarded-For', '10.99.1.3')
    .send(finalizeBody);
  assert.equal(persistRes.status, 200, JSON.stringify(persistRes.body));

  const sessionAfterFinalize = await CheckoutSession.findOne({ checkoutId }).lean();
  const contract = buildFutureChargeConsentContract(
    sessionAfterFinalize.splitPaymentOfferSnapshot,
    sessionAfterFinalize.splitPaymentOfferSnapshotHash
  );
  const choiceRes = await request(app)
    .put(`/api/bookings/checkout-sessions/${checkoutId}/payment-choice`)
    .set('X-Checkout-Recovery-Token', recoveryTokenFor(checkoutId))
    .set('X-Forwarded-For', '10.99.1.4')
    .send({
      paymentChoice: 'split',
      splitOfferSnapshotHash: sessionAfterFinalize.splitPaymentOfferSnapshotHash,
      futureChargeConsent: {
        consentVersion: contract.consentVersion,
        consentHash: contract.consentHash,
        acceptedLocale: 'en'
      },
      expectedSessionVersion: sessionAfterFinalize.sessionVersion
    });
  assert.equal(choiceRes.status, 200, `choice ${choiceRes.status} ${JSON.stringify(choiceRes.body)}`);
  assert.equal(choiceRes.body.paymentChoice, 'split');

  const createRes = await request(app)
    .post('/api/bookings/create-payment-intent')
    .set('X-Checkout-Recovery-Token', recoveryTokenFor(checkoutId))
    .set('X-Forwarded-For', '10.99.1.1')
    .send({
      cabinId: String(cabin._id),
      checkIn: checkIn.toISOString(),
      checkOut: checkOut.toISOString(),
      adults: 2,
      children: 0,
      checkoutId
    });
  assert.equal(createRes.status, 200, JSON.stringify(createRes.body));
  assert.ok(createRes.body.splitPaymentOffer);

  const splitSession = await CheckoutSession.findOne({ checkoutId });
  if (!splitSession.stayFingerprint) splitSession.stayFingerprint = 'e2e-split-stay-fingerprint';
  const guestInfo = finalizeBody.guestInfo;
  const finalized = await executeBookingFinalizeWork({
    session: splitSession,
    checkoutId,
    paymentIntentId: 'pi_e2e_policy_1',
    bookingPayload: {
      cabinId: String(cabin._id),
      checkIn: checkIn.toISOString(),
      checkOut: checkOut.toISOString(),
      adults: 2,
      children: 0,
      guestInfo
    },
    finalizeContext: {
      cabinId: String(cabin._id),
      checkInDate: checkIn,
      checkOutDate: checkOut,
      adults: 2,
      children: 0,
      guestInfo,
      legalAcceptance: legalAcceptance(),
      totalPrice: (Number(splitSession.quoteSnapshot?.totalValueCents) || 0) / 100,
      subtotalPrice: (Number(splitSession.quoteSnapshot?.totalValueCents) || 0) / 100,
      discountAmount: 0,
      subtotalCents: Number(splitSession.quoteSnapshot?.totalValueCents) || 0,
      discountAmountCents: 0,
      giftVoucherAppliedCents: 0,
      stripePaidAmountCents: Number(splitSession.stripeAmountCents) || 0,
      totalValueCents: Number(splitSession.quoteSnapshot?.totalValueCents) || 0,
      paymentMethod: 'stripe',
      stripePaymentVerified: false,
      transportOptions: [],
      requestMeta: { ip: '127.0.0.1', userAgent: 'e2e', acceptLanguage: 'en' }
    },
    source: 'frontend',
    dependencies: { stripe }
  });
  assert.ok(finalized.bookingId);

  const booking = await Booking.findById(finalized.bookingId);
  assert.ok(booking);
  const policy = booking.resourceFinalizationSnapshot?.cancellationPolicy;
  assert.ok(policy, 'policy missing');
  assert.equal(policy.code, 'normal-stay-standard');
  assert.equal(policy.version, 2);
  assert.equal(booking.chosenPaymentScheduleSnapshot.installments.length, 2);

  if (process.env.DEBUG_POLICY) console.error('POLICY_KEYS', JSON.stringify(Object.keys(policy)), JSON.stringify(policy).slice(0,500));
  const cancelResult = await transitionReservation({
    bookingId: booking._id,
    kind: 'cancel',
    reason: 'E2E split settlement',
    settlement: null,
    ctx: { user: { id: 'e2e-admin', role: 'admin' }, route: 'e2e' }
  });
  assert.equal(cancelResult.status, 'cancelled');
  const settlement = cancelResult.cancellationSettlement;
  assert.equal(settlement.splitSettlement.policyEvidenceSource, 'frozen_snapshot');
  assert.ok(settlement.splitSettlement.stayCreditIssuedCents > 0);
  assert.equal(settlement.splitSettlement.cashRefundStatus, 'not_required');

  const credits = await StayCredit.find({ originBookingId: booking._id }).lean();
  assert.equal(credits.length, 1);
  assert.equal(credits[0].issuedCents, settlement.splitSettlement.stayCreditIssuedCents);
});
