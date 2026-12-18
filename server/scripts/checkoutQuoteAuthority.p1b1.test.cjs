/**
 * P1 B1 — authoritative checkout quote + false-failure elimination + recovery auth.
 *
 * Uses a local Stripe test-mode double (no live network/Stripe key) and the real
 * Express routes + MongoMemoryServer.
 *
 * Run: cd server && node --test scripts/checkoutQuoteAuthority.p1b1.test.cjs
 */
'use strict';

const test = require('node:test');
const { mock } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const request = require('supertest');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const Cabin = require('../models/Cabin');
const CabinType = require('../models/CabinType');
const Unit = require('../models/Unit');
const RatePlan = require('../models/RatePlan');
const CancellationPolicy = require('../models/CancellationPolicy');
const PromoCode = require('../models/PromoCode');
const CheckoutSession = require('../models/CheckoutSession');
const Booking = require('../models/Booking');
const UnitNightClaim = require('../models/UnitNightClaim');
const CabinNightClaim = require('../models/CabinNightClaim');
const PaymentResolutionIssue = require('../models/PaymentResolutionIssue');
const bookingRoutes = require('../routes/bookingRoutes');
const bookingQuoteService = require('../services/bookingQuoteService');
const {
  LEGAL_ACCEPTANCE_TERMS_VERSION,
  LEGAL_ACCEPTANCE_ACTIVITY_RISK_VERSION,
  LEGAL_ACCEPTANCE_CHECKBOX_1_TEXT,
  LEGAL_ACCEPTANCE_CHECKBOX_2_TEXT
} = require('../config/legalAcceptance');

let mongo;
let app;
let aFrameType;
let parentCabin;
let unit;

const ORIG_ENV = {};
const ENV_KEYS = [
  'CHECKOUT_SESSION_V2',
  'FINALIZE_INTENT_PERSIST',
  'FINALIZE_INTENT_REQUIRED_FOR_PI',
  'FINALIZE_DOMAIN_SERVICE',
  'FINALIZE_SIDE_EFFECTS',
  'MULTI_UNIT_ENABLED',
  'MULTI_UNIT_TYPES',
  'EMAIL_DELIVERY_REQUIRED',
  'SMTP_HOST',
  'SMTP_URL'
];

function setEnv() {
  process.env.CHECKOUT_SESSION_V2 = '1';
  process.env.FINALIZE_INTENT_PERSIST = '1';
  process.env.FINALIZE_INTENT_REQUIRED_FOR_PI = '1';
  process.env.FINALIZE_DOMAIN_SERVICE = '0';
  process.env.FINALIZE_SIDE_EFFECTS = '0';
  process.env.MULTI_UNIT_ENABLED = 'true';
  process.env.MULTI_UNIT_TYPES = 'a-frame';
  process.env.EMAIL_DELIVERY_REQUIRED = '0';
  process.env.SMTP_HOST = '';
  process.env.SMTP_URL = '';
}

function restoreEnv() {
  for (const key of ENV_KEYS) {
    if (ORIG_ENV[key] === undefined) delete process.env[key];
    else process.env[key] = ORIG_ENV[key];
  }
}

function buildGuestInfo() {
  return {
    firstName: 'Daniela',
    lastName: 'Test',
    email: 'daniela.p1b1@example.com',
    phone: '+359888000000'
  };
}

function buildLegalAcceptance() {
  return {
    acceptedTermsAndCancellation: true,
    acceptedActivityRisk: true,
    termsVersion: LEGAL_ACCEPTANCE_TERMS_VERSION,
    activityRiskVersion: LEGAL_ACCEPTANCE_ACTIVITY_RISK_VERSION,
    cancellationPolicyCode: 'normal-stay-standard',
    cancellationPolicyVersion: 2,
    cancellationPolicyUrl: '/legal/cancellation-policy-2026-10-12-v2.pdf',
    checkbox1TextSnapshot: LEGAL_ACCEPTANCE_CHECKBOX_1_TEXT,
    checkbox2TextSnapshot: LEGAL_ACCEPTANCE_CHECKBOX_2_TEXT,
    locale: 'en'
  };
}

function buildPublicPayload(overrides = {}) {
  return {
    cabinTypeId: String(aFrameType._id),
    checkIn: '2030-06-10',
    checkOut: '2030-06-12',
    adults: 2,
    children: 0,
    experienceKeys: [],
    guestInfo: buildGuestInfo(),
    legalAcceptance: buildLegalAcceptance(),
    quoteDeliveryRequested: false,
    bookingReminderConsent: false,
    marketingConsent: false,
    ...overrides
  };
}

function createStripeTestDouble() {
  let seq = 0;
  const store = new Map();
  const refunds = [];
  return {
    paymentIntents: {
      create: async (payload, options = {}) => {
        seq += 1;
        const id = `pi_p1b1_test_${seq}`;
        const pi = {
          id,
          client_secret: `${id}_secret_test`,
          amount: payload.amount,
          currency: payload.currency || 'eur',
          metadata: { ...(payload.metadata || {}) },
          status: 'requires_payment_method',
          amount_received: 0,
          idempotencyKey: options.idempotencyKey || null
        };
        store.set(id, pi);
        return { ...pi, metadata: { ...pi.metadata } };
      },
      retrieve: async (id) => {
        const pi = store.get(String(id));
        if (!pi) {
          const err = new Error(`No such payment_intent: ${id}`);
          err.code = 'resource_missing';
          throw err;
        }
        return { ...pi, metadata: { ...pi.metadata } };
      },
      update: async (id, patch) => {
        const pi = store.get(String(id));
        if (!pi) throw new Error('missing payment intent');
        if (patch?.metadata) pi.metadata = { ...pi.metadata, ...patch.metadata };
        return { ...pi, metadata: { ...pi.metadata } };
      },
      cancel: async (id) => {
        const pi = store.get(String(id));
        if (pi) pi.status = 'canceled';
        return pi ? { ...pi } : { id, status: 'canceled' };
      }
    },
    refunds: {
      create: async (payload) => {
        const refund = {
          id: `re_p1b1_test_${refunds.length + 1}`,
          status: 'succeeded',
          amount: payload.amount,
          currency: 'eur'
        };
        refunds.push(refund);
        return refund;
      }
    },
    __store: store,
    __refunds: refunds,
    markSucceeded(id, { amountReceived } = {}) {
      const pi = store.get(String(id));
      assert.ok(pi, `missing test PI ${id}`);
      pi.status = 'succeeded';
      pi.amount_received = amountReceived != null ? amountReceived : pi.amount;
      pi.latest_charge = {
        id: `ch_p1b1_${id}`,
        status: 'succeeded',
        paid: true,
        captured: true,
        amount: pi.amount,
        amount_captured: pi.amount,
        amount_refunded: 0
      };
      return pi;
    }
  };
}

function setStripe(stripe) {
  bookingRoutes.__setStripeClientForTesting(stripe);
}

test.before(async () => {
  for (const key of ENV_KEYS) ORIG_ENV[key] = process.env[key];
  setEnv();
  mongo = await MongoMemoryServer.create({ binary: { systemBinary: '/usr/bin/mongod' } });
  await mongoose.connect(mongo.getUri(), { serverSelectionTimeoutMS: 15000 });
  await Promise.all([
    CheckoutSession.syncIndexes(),
    Booking.syncIndexes(),
    UnitNightClaim.syncIndexes(),
    CabinNightClaim.syncIndexes(),
    PaymentResolutionIssue.syncIndexes()
  ]);

  await CancellationPolicy.create({
    code: 'normal-stay-standard',
    internalName: 'Normal stay standard v2',
    version: 2,
    status: 'active',
    policyType: 'normal_stay',
    correctionWindowHours: 0,
    correctionWindowMinDaysBeforeArrival: 0,
    refundTiers: [
      { minDaysBeforeArrival: 0, maxDaysBeforeArrival: 13, refundPercent: 0 },
      { minDaysBeforeArrival: 14, maxDaysBeforeArrival: 29, refundPercent: 50 },
      { minDaysBeforeArrival: 30, maxDaysBeforeArrival: null, refundPercent: 100 }
    ],
    cashRefundAdminFeeCents: 0,
    bookingCreditRules: {
      enabled: true,
      minDaysBeforeArrival: 0,
      creditPercent: 100,
      requiresExplicitChoice: true,
      subjectToAvailability: true
    },
    noShowRefundPercent: 0,
    earlyDepartureRefundPercent: 0,
    dateTransferRules: {
      enabled: false,
      maxTransfers: 0,
      minDaysBeforeArrival: null,
      compatibleRatePlanCodes: [],
      subjectToAvailability: true,
      higherPriceDifferencePayable: true,
      replacementBecomesNonRefundable: true
    },
    nameTransferRules: {
      enabled: false,
      maxTransfers: 0,
      minDaysBeforeArrival: null,
      free: true,
      identityOnly: true
    },
    organizerCancellationRule: {
      allowFullRefundOrReplacement: true,
      requiresManualExecution: true,
      ordinaryWeatherNotAutomatic: true,
      statutoryExceptionManualReview: true
    },
    nonQualifyingCancellationReasons: [],
    travelInsuranceRecommendation: 'Travel insurance is recommended.',
    legalReviewStatus: 'approved'
  });

  aFrameType = await CabinType.create({
    name: 'A-Frame',
    slug: 'a-frame',
    description: 'P1 B1 A-frame fixture',
    capacity: 2,
    minGuests: 1,
    pricePerNight: 60,
    pricingModel: 'per_night',
    minNights: 2,
    imageUrl: '/uploads/cabins/a-frame.jpg',
    location: 'The Valley',
    propertyKind: 'valley',
    isActive: true,
    inventoryType: 'multi'
  });
  parentCabin = await Cabin.create({
    name: 'A-Frame parent',
    slug: 'a-frame-parent',
    description: 'Parent fixture',
    capacity: 2,
    minGuests: 1,
    pricePerNight: 60,
    minNights: 2,
    imageUrl: '/uploads/cabins/parent.jpg',
    location: 'The Valley',
    propertyKind: 'valley',
    isActive: true,
    cabinTypeId: aFrameType._id
  });
  unit = await Unit.create({
    cabinTypeId: aFrameType._id,
    unitNumber: 'AF-01',
    isActive: true
  });

  await RatePlan.create({
    code: 'winter-cabin-stay-2026-27',
    internalName: 'Winter seasonal test plan',
    version: 3,
    status: 'active',
    type: 'seasonal_stay',
    currency: 'EUR',
    arrivalWindowStart: new Date('2030-01-01T00:00:00.000Z'),
    arrivalWindowEnd: new Date('2030-12-31T00:00:00.000Z'),
    bookingWindowStart: null,
    bookingWindowEnd: null,
    minNights: 2,
    packageArrivalDate: null,
    packageDepartureDate: null,
    inventoryMode: 'shared',
    requiresFullPayment: true,
    cancellationPolicyCode: 'normal-stay-standard',
    cancellationPolicyVersion: 2,
    inclusions: [],
    accommodations: [
      {
        accommodationKey: 'a-frame',
        entityType: 'cabinType',
        pricingMethod: 'nightly_per_unit',
        nightlyPerUnitAmount: 75,
        includedGuests: null,
        additionalGuestNightlyAmount: null,
        fixedPerUnitAmount: null,
        adultPackageAmount: null,
        childPackageAmount: null,
        infantPackageAmount: null
      }
    ]
  });

  app = express();
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '1mb' }));
  app.use('/api/bookings', bookingRoutes);
});

test.after(async () => {
  bookingRoutes.__resetStripeClientForTesting();
  bookingRoutes.__resetClaimBookingConfirmationSideEffectsForTesting();
  restoreEnv();
  await mongoose.disconnect();
  if (mongo) await mongo.stop();
});

test.beforeEach(async () => {
  setEnv();
  await Promise.all([
    CheckoutSession.deleteMany({}),
    Booking.deleteMany({}),
    UnitNightClaim.deleteMany({}),
    CabinNightClaim.deleteMany({}),
    PaymentResolutionIssue.deleteMany({}),
    PromoCode.deleteMany({})
  ]);
  bookingRoutes.__resetStripeClientForTesting();
  bookingRoutes.__resetClaimBookingConfirmationSideEffectsForTesting();
  bookingRoutes.__setClaimBookingConfirmationSideEffectsForTesting(async () => ({
    claimed: false,
    claimedAt: new Date()
  }));
});

test('B1 quote parity: legacy helper without resolvedRatePlan equals public seasonal quote', async () => {
  const checkIn = new Date('2030-06-10T12:00:00.000Z');
  const checkOut = new Date('2030-06-12T12:00:00.000Z');

  const publicQuote = await bookingQuoteService.buildPublicBookingQuote({
    cabinTypeId: String(aFrameType._id),
    checkIn: '2030-06-10',
    checkOut: '2030-06-12',
    adults: 2,
    children: 0,
    experienceKeys: []
  });
  assert.equal(publicQuote.ok, true);
  assert.equal(publicQuote.totalPrice, 150);

  const legacyStyleQuote = await bookingQuoteService.computeQuoteFromEntity(
    aFrameType,
    checkIn,
    checkOut,
    2,
    0,
    [],
    undefined,
    undefined,
    undefined
  );
  assert.equal(legacyStyleQuote.totalPrice, 150);
  assert.equal(legacyStyleQuote.totalPrice, publicQuote.totalPrice);
});

test('B1 quote parity preserves promo discounts with seasonal rate plan', async () => {
  await PromoCode.create({
    code: 'P1B110OFF',
    internalName: 'P1 B1 ten percent',
    discountType: 'percent',
    discountValue: 10,
    isActive: true
  });
  const publicQuote = await bookingQuoteService.buildPublicBookingQuote({
    cabinTypeId: String(aFrameType._id),
    checkIn: '2030-06-10',
    checkOut: '2030-06-12',
    adults: 2,
    children: 0,
    experienceKeys: [],
    promoCode: 'P1B110OFF'
  });
  assert.equal(publicQuote.ok, true);
  assert.equal(publicQuote.totalPrice, 135);

  const legacyStyle = await bookingQuoteService.computeQuoteFromEntity(
    aFrameType,
    new Date('2030-06-10T12:00:00.000Z'),
    new Date('2030-06-12T12:00:00.000Z'),
    2,
    0,
    [],
    undefined,
    undefined,
    'P1B110OFF'
  );
  assert.equal(legacyStyle.totalPrice, 135);
});

test('B1 create-payment-intent: server-issued checkoutId + recovery token; PI matches seasonal snapshot', async () => {
  const stripe = createStripeTestDouble();
  setStripe(stripe);

  const res = await request(app)
    .post('/api/bookings/create-payment-intent')
    .set('X-Forwarded-For', '10.90.0.11')
    .send(buildPublicPayload());

  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.success, true);
  assert.equal(res.body.flowVersion, 'v2');
  assert.match(res.body.checkoutId, /^[0-9a-f-]{36}$/i);
  assert.ok(res.body.recoveryToken && res.body.recoveryToken.length >= 40);
  assert.equal(res.body.stripeAmountCents, 15000);

  const session = await CheckoutSession.findOne({ checkoutId: res.body.checkoutId }).lean();
  assert.ok(session);
  assert.equal(session.quoteSnapshot.totalValueCents, 15000);
  assert.equal(session.quoteSnapshot.ratePlan.code, 'winter-cabin-stay-2026-27');
  assert.equal(session.recoveryTokenHash.length, 64);
  assert.notEqual(session.recoveryTokenHash, res.body.recoveryToken);
  assert.equal(session.finalizeIntentHash, res.body.finalizeIntentHash);

  const pi = stripe.__store.get(res.body.canonicalPaymentIntentId);
  assert.equal(pi.amount, 15000);
  assert.equal(pi.metadata.checkoutId, res.body.checkoutId);
  assert.equal(pi.metadata.quoteSnapshotHash, session.quoteSnapshotHash);
});

test('B1 rejects arbitrary client-minted cold-start checkoutId', async () => {
  const stripe = createStripeTestDouble();
  setStripe(stripe);

  const res = await request(app)
    .post('/api/bookings/create-payment-intent')
    .set('X-Forwarded-For', '10.90.0.12')
    .send(buildPublicPayload({ checkoutId: 'chk_client_minted_should_not_exist' }));

  assert.equal(res.status, 404);
  assert.equal(res.body.code, 'CHECKOUT_SESSION_NOT_FOUND');
  assert.equal(stripe.__store.size, 0);
  assert.equal(await CheckoutSession.countDocuments({}), 0);
});

test('B1 finalize uses persisted snapshot: seasonal PI succeeds without legacy quote re-pricing', async () => {
  const stripe = createStripeTestDouble();
  setStripe(stripe);

  const prep = await request(app)
    .post('/api/bookings/create-payment-intent')
    .set('X-Forwarded-For', '10.90.0.21')
    .send(buildPublicPayload());
  assert.equal(prep.status, 200, JSON.stringify(prep.body));
  const { checkoutId, canonicalPaymentIntentId, recoveryToken } = prep.body;
  const pi = stripe.markSucceeded(canonicalPaymentIntentId);

  // Prove V2 finalize does not invoke the legacy quote function.
  const legacySpy = mock.method(bookingQuoteService, 'computeQuoteFromEntity', async () => {
    throw new Error('legacy quote must not run for V2 finalize');
  });

  let res;
  const previousDomainFlag = process.env.FINALIZE_DOMAIN_SERVICE;
  process.env.FINALIZE_DOMAIN_SERVICE = '1';
  try {
    res = await request(app)
      .post('/api/bookings')
      .set('X-Forwarded-For', '10.90.0.22')
      .set('X-Checkout-Recovery-Token', recoveryToken)
      .send({
        checkoutId,
        paymentIntentId: canonicalPaymentIntentId,
        cabinTypeId: String(aFrameType._id),
        checkIn: '2030-06-10',
        checkOut: '2030-06-12',
        adults: 2,
        children: 0,
        guestInfo: buildGuestInfo(),
        legalAcceptance: buildLegalAcceptance()
      });
  } finally {
    if (previousDomainFlag === undefined) delete process.env.FINALIZE_DOMAIN_SERVICE;
    else process.env.FINALIZE_DOMAIN_SERVICE = previousDomainFlag;
    legacySpy.mock.restore();
  }

  assert.equal(res.status, 201, JSON.stringify(res.body));
  assert.equal(res.body.success, true);
  const booking = await Booking.findOne({ checkoutId }).lean();
  assert.ok(booking);
  assert.equal(booking.totalPrice, 150);
  assert.equal(booking.subtotalCents, 15000);
  assert.equal(booking.stripePaidAmountCents, 15000);
  assert.equal(booking.stripePaymentIntentId, pi.id);
  assert.equal(await Booking.countDocuments({ checkoutId }), 1);

  const session = await CheckoutSession.findOne({ checkoutId }).lean();
  assert.equal(session.paymentStatus, 'paid');
  assert.equal(session.finalizeStatus, 'finalized');
  assert.equal(String(session.bookingId), String(booking._id));

  // Replay with same checkoutId/PI returns 200 and never creates a second booking.
  const replay = await request(app)
    .post('/api/bookings')
    .set('X-Forwarded-For', '10.90.0.23')
    .set('X-Checkout-Recovery-Token', recoveryToken)
    .send({
      checkoutId,
      paymentIntentId: canonicalPaymentIntentId,
      cabinTypeId: String(aFrameType._id),
      checkIn: '2030-06-10',
      checkOut: '2030-06-12',
      adults: 2,
      children: 0,
      guestInfo: buildGuestInfo(),
      legalAcceptance: buildLegalAcceptance()
    });
  assert.equal(replay.status, 200, JSON.stringify(replay.body));
  assert.equal(replay.body.idempotentReplay, true);
  assert.equal(await Booking.countDocuments({ checkoutId }), 1);
  assert.ok(recoveryToken);
});

test('B1 finalize and replay require the recovery token before returning booking data', async () => {
  const stripe = createStripeTestDouble();
  setStripe(stripe);
  const prep = await request(app)
    .post('/api/bookings/create-payment-intent')
    .set('X-Forwarded-For', '10.90.0.41')
    .send(buildPublicPayload());
  assert.equal(prep.status, 200, JSON.stringify(prep.body));
  const { checkoutId, canonicalPaymentIntentId, recoveryToken } = prep.body;
  stripe.markSucceeded(canonicalPaymentIntentId);
  const finalizeBody = { ...buildPublicPayload(), checkoutId, paymentIntentId: canonicalPaymentIntentId };

  const noToken = await request(app)
    .post('/api/bookings')
    .set('X-Forwarded-For', '10.90.0.42')
    .send(finalizeBody);
  assert.equal(noToken.status, 404);
  assert.equal(noToken.body.code, 'CHECKOUT_SESSION_NOT_FOUND');
  assert.equal(noToken.body.bookingId, undefined);

  const wrongToken = await request(app)
    .post('/api/bookings')
    .set('X-Forwarded-For', '10.90.0.43')
    .set('X-Checkout-Recovery-Token', 'x'.repeat(43))
    .send(finalizeBody);
  assert.equal(wrongToken.status, 404);
  assert.equal(wrongToken.body.message, noToken.body.message);
  assert.equal(await Booking.countDocuments({ checkoutId }), 0);

  const allowed = await request(app)
    .post('/api/bookings')
    .set('X-Forwarded-For', '10.90.0.44')
    .set('X-Checkout-Recovery-Token', recoveryToken)
    .send(finalizeBody);
  assert.equal(allowed.status, 201, JSON.stringify(allowed.body));
  assert.equal(await Booking.countDocuments({ checkoutId }), 1);

  const replayNoToken = await request(app)
    .post('/api/bookings')
    .set('X-Forwarded-For', '10.90.0.45')
    .send(finalizeBody);
  assert.equal(replayNoToken.status, 404);
  assert.equal(replayNoToken.body.bookingId, undefined);

  const replayWithToken = await request(app)
    .post('/api/bookings')
    .set('X-Forwarded-For', '10.90.0.46')
    .set('X-Checkout-Recovery-Token', recoveryToken)
    .send(finalizeBody);
  assert.equal(replayWithToken.status, 200, JSON.stringify(replayWithToken.body));
  assert.equal(replayWithToken.body.idempotentReplay, true);
});

test('B1 pre-B1 session without a stored hash is authorized only by exact PI proof', async () => {
  const stripe = createStripeTestDouble();
  setStripe(stripe);
  const prep = await request(app)
    .post('/api/bookings/create-payment-intent')
    .set('X-Forwarded-For', '10.90.0.51')
    .send(buildPublicPayload());
  assert.equal(prep.status, 200, JSON.stringify(prep.body));
  const { checkoutId, canonicalPaymentIntentId } = prep.body;
  stripe.markSucceeded(canonicalPaymentIntentId);
  await CheckoutSession.updateOne({ checkoutId }, { $unset: { recoveryTokenHash: '' } });

  const wrongPi = await request(app)
    .post('/api/bookings')
    .set('X-Forwarded-For', '10.90.0.52')
    .send({ ...buildPublicPayload(), checkoutId, paymentIntentId: 'pi_wrong_legacy' });
  assert.equal(wrongPi.status, 404);
  assert.equal(wrongPi.body.code, 'CHECKOUT_SESSION_NOT_FOUND');

  const proven = await request(app)
    .post('/api/bookings')
    .set('X-Forwarded-For', '10.90.0.53')
    .send({ ...buildPublicPayload(), checkoutId, paymentIntentId: canonicalPaymentIntentId });
  assert.equal(proven.status, 201, JSON.stringify(proven.body));
  assert.equal(await Booking.countDocuments({ checkoutId }), 1);
});

test('B1 captured payment mismatch returns paid needs-review, never false 400 payment failure', async () => {
  const stripe = createStripeTestDouble();
  setStripe(stripe);

  const prep = await request(app)
    .post('/api/bookings/create-payment-intent')
    .set('X-Forwarded-For', '10.90.0.31')
    .send(buildPublicPayload());
  assert.equal(prep.status, 200, JSON.stringify(prep.body));
  const { checkoutId, canonicalPaymentIntentId, recoveryToken } = prep.body;
  stripe.markSucceeded(canonicalPaymentIntentId, { amountReceived: 15000 });

  // Client sends a stale/wrong price hint after capture; snapshot remains authority
  // and mismatch is a permanent paid review outcome, not a payment-failure 400.
  const res = await request(app)
    .post('/api/bookings')
    .set('X-Forwarded-For', '10.90.0.32')
    .set('X-Checkout-Recovery-Token', recoveryToken)
    .send({
      checkoutId,
      paymentIntentId: canonicalPaymentIntentId,
      cabinTypeId: String(aFrameType._id),
      checkIn: '2030-06-10',
      checkOut: '2030-06-12',
      adults: 2,
      children: 0,
      totalPrice: 120,
      guestInfo: buildGuestInfo(),
      legalAcceptance: buildLegalAcceptance()
    });

  assert.equal(res.status, 409, JSON.stringify(res.body));
  assert.equal(res.body.code, 'PAYMENT_RECEIVED_BOOKING_NEEDS_REVIEW');
  assert.equal(res.body.requiresManualReview, true);
  assert.notEqual(res.body.message, 'Payment amount does not match booking total');
  assert.equal(await Booking.countDocuments({ checkoutId }), 0);

  const session = await CheckoutSession.findOne({ checkoutId }).lean();
  assert.equal(session.finalizeStatus, 'needs_review');
  assert.equal(session.status, 'needs_review');

  const issue = await PaymentResolutionIssue.findOne({
    paymentIntentId: canonicalPaymentIntentId
  }).lean();
  assert.ok(issue);
  assert.equal(issue.status, 'needs_review');
  assert.equal(issue.errorCode, 'CONFIRM_BODY_MISMATCH');
});

test('B1 recovery endpoints require token and never expose booking identifiers', async () => {
  const stripe = createStripeTestDouble();
  setStripe(stripe);

  const prep = await request(app)
    .post('/api/bookings/create-payment-intent')
    .set('X-Forwarded-For', '10.90.0.41')
    .send(buildPublicPayload());
  assert.equal(prep.status, 200, JSON.stringify(prep.body));
  const { checkoutId, recoveryToken, canonicalPaymentIntentId } = prep.body;

  const noTokenStatus = await request(app).get(
    `/api/bookings/checkout-sessions/${checkoutId}/status`
  );
  assert.equal(noTokenStatus.status, 404);
  assert.equal(noTokenStatus.body.code, 'CHECKOUT_SESSION_NOT_FOUND');
  assert.equal(noTokenStatus.body.bookingId, undefined);

  const wrongTokenStatus = await request(app)
    .get(`/api/bookings/checkout-sessions/${checkoutId}/status`)
    .set('X-Checkout-Recovery-Token', 'wrong-token');
  assert.equal(wrongTokenStatus.status, 404);
  assert.equal(wrongTokenStatus.body.code, noTokenStatus.body.code);
  assert.equal(wrongTokenStatus.body.message, noTokenStatus.body.message);
  assert.equal(wrongTokenStatus.body.bookingId, undefined);
  assert.equal(wrongTokenStatus.body.bookingReference, undefined);

  const noTokenState = await request(app).get(
    `/api/bookings/checkout-sessions/${checkoutId}`
  );
  assert.equal(noTokenState.status, 404);
  assert.equal(noTokenState.body.code, 'CHECKOUT_SESSION_NOT_FOUND');

  const wrongTokenFinalize = await request(app)
    .put(`/api/bookings/checkout-sessions/${checkoutId}/finalize-intent`)
    .set('X-Checkout-Recovery-Token', 'wrong-token')
    .send({ guestInfo: buildGuestInfo(), legalAcceptance: buildLegalAcceptance() });
  assert.equal(wrongTokenFinalize.status, 404);

  const validState = await request(app)
    .get(`/api/bookings/checkout-sessions/${checkoutId}`)
    .set('X-Checkout-Recovery-Token', recoveryToken);
  assert.equal(validState.status, 200);
  assert.equal(validState.body.checkoutSession.checkoutId, checkoutId);
  assert.equal(validState.body.checkoutSession.recoveryToken, undefined);
  assert.equal(validState.body.checkoutSession.recoveryTokenHash, undefined);

  stripe.markSucceeded(canonicalPaymentIntentId);
  const finalizeRes = await request(app)
    .post('/api/bookings')
    .set('X-Forwarded-For', '10.90.0.42')
    .set('X-Checkout-Recovery-Token', recoveryToken)
    .send({
      checkoutId,
      paymentIntentId: canonicalPaymentIntentId,
      cabinTypeId: String(aFrameType._id),
      checkIn: '2030-06-10',
      checkOut: '2030-06-12',
      adults: 2,
      children: 0,
      guestInfo: buildGuestInfo(),
      legalAcceptance: buildLegalAcceptance()
    });
  assert.equal(finalizeRes.status, 201, JSON.stringify(finalizeRes.body));

  const statusRes = await request(app)
    .get(`/api/bookings/checkout-sessions/${checkoutId}/status`)
    .set('X-Checkout-Recovery-Token', recoveryToken);
  assert.equal(statusRes.status, 200);
  assert.equal(statusRes.body.status, 'confirmed');
  assert.equal(statusRes.body.bookingId, undefined);
  assert.equal(statusRes.body.bookingReference, undefined);
  assert.doesNotMatch(JSON.stringify(statusRes.body), /daniela\.p1b1@example\.com/);
  assert.doesNotMatch(JSON.stringify(statusRes.body), /paymentIntent|client_secret|guestInfo/i);
});

test('B1 recovery status hides booking identifier from authorized polling too', async () => {
  const stripe = createStripeTestDouble();
  setStripe(stripe);
  const prep = await request(app)
    .post('/api/bookings/create-payment-intent')
    .set('X-Forwarded-For', '10.90.0.51')
    .send(buildPublicPayload());
  assert.equal(prep.status, 200, JSON.stringify(prep.body));
  const { checkoutId, recoveryToken, canonicalPaymentIntentId } = prep.body;
  stripe.markSucceeded(canonicalPaymentIntentId);
  const finalizeRes = await request(app)
    .post('/api/bookings')
    .set('X-Forwarded-For', '10.90.0.52')
    .set('X-Checkout-Recovery-Token', recoveryToken)
    .send({
      checkoutId,
      paymentIntentId: canonicalPaymentIntentId,
      cabinTypeId: String(aFrameType._id),
      checkIn: '2030-06-10',
      checkOut: '2030-06-12',
      adults: 2,
      children: 0,
      guestInfo: buildGuestInfo(),
      legalAcceptance: buildLegalAcceptance()
    });
  assert.equal(finalizeRes.status, 201, JSON.stringify(finalizeRes.body));

  const status = await request(app)
    .get(`/api/bookings/checkout-sessions/${checkoutId}/status`)
    .set('X-Checkout-Recovery-Token', recoveryToken);
  assert.equal(status.status, 200);
  assert.equal(status.body.status, 'confirmed');
  assert.equal(status.body.bookingId, undefined);
  assert.equal(status.body.bookingReference, undefined);
  assert.equal(unit.isActive, true);
  assert.equal(parentCabin.isActive, true);
});

test('B1 captured payment amount mismatch returns paid needs-review, not false 400 payment failure', async () => {
  const stripe = createStripeTestDouble();
  setStripe(stripe);

  const prep = await request(app)
    .post('/api/bookings/create-payment-intent')
    .set('X-Forwarded-For', '10.90.0.61')
    .send(buildPublicPayload());
  assert.equal(prep.status, 200, JSON.stringify(prep.body));
  const { checkoutId, canonicalPaymentIntentId, recoveryToken } = prep.body;
  stripe.markSucceeded(canonicalPaymentIntentId, { amountReceived: 14999 });

  const res = await request(app)
    .post('/api/bookings')
    .set('X-Forwarded-For', '10.90.0.62')
    .set('X-Checkout-Recovery-Token', recoveryToken)
    .send({
      checkoutId,
      paymentIntentId: canonicalPaymentIntentId,
      cabinTypeId: String(aFrameType._id),
      checkIn: '2030-06-10',
      checkOut: '2030-06-12',
      adults: 2,
      children: 0,
      guestInfo: buildGuestInfo(),
      legalAcceptance: buildLegalAcceptance()
    });

  assert.equal(res.status, 409, JSON.stringify(res.body));
  assert.equal(res.body.code, 'PAYMENT_RECEIVED_BOOKING_NEEDS_REVIEW');
  assert.equal(res.body.requiresManualReview, true);
  assert.notEqual(res.body.message, 'Payment amount does not match booking total');
  assert.equal(await Booking.countDocuments({ checkoutId }), 0);

  const session = await CheckoutSession.findOne({ checkoutId }).lean();
  assert.equal(session.finalizeStatus, 'needs_review');
  const issue = await PaymentResolutionIssue.findOne({ paymentIntentId: canonicalPaymentIntentId }).lean();
  assert.ok(issue);
  assert.equal(issue.status, 'needs_review');
  assert.equal(issue.errorCode, 'AMOUNT_MISMATCH');
});

test('B1 superseded captured PaymentIntent can never create a booking', async () => {
  const stripe = createStripeTestDouble();
  setStripe(stripe);

  const prep = await request(app)
    .post('/api/bookings/create-payment-intent')
    .set('X-Forwarded-For', '10.90.0.71')
    .send(buildPublicPayload());
  assert.equal(prep.status, 200, JSON.stringify(prep.body));
  const { checkoutId, canonicalPaymentIntentId, recoveryToken } = prep.body;
  stripe.markSucceeded(canonicalPaymentIntentId);

  await CheckoutSession.updateOne(
    { checkoutId },
    {
      $set: {
        canonicalPaymentIntentId: 'pi_replacement_not_created',
        supersededPaymentIntentIds: [canonicalPaymentIntentId]
      }
    }
  );

  const res = await request(app)
    .post('/api/bookings')
    .set('X-Forwarded-For', '10.90.0.72')
    .set('X-Checkout-Recovery-Token', recoveryToken)
    .send({
      checkoutId,
      paymentIntentId: canonicalPaymentIntentId,
      cabinTypeId: String(aFrameType._id),
      checkIn: '2030-06-10',
      checkOut: '2030-06-12',
      adults: 2,
      children: 0,
      guestInfo: buildGuestInfo(),
      legalAcceptance: buildLegalAcceptance()
    });

  assert.equal(res.status, 409, JSON.stringify(res.body));
  assert.equal(res.body.code, 'PAYMENT_RECEIVED_BOOKING_NEEDS_REVIEW');
  assert.equal(await Booking.countDocuments({ checkoutId }), 0);
  assert.equal(await Booking.countDocuments({ stripePaymentIntentId: canonicalPaymentIntentId }), 0);
  const issue = await PaymentResolutionIssue.findOne({ paymentIntentId: canonicalPaymentIntentId }).lean();
  assert.ok(issue);
  assert.equal(issue.status, 'needs_review');
  assert.equal(issue.errorCode, 'SUPERSEDED_PAYMENT_INTENT');
});

test('B1 recovery read endpoints are rate-limited with a uniform safe 429', async () => {
  const ip = '10.90.9.99';
  let last;
  for (let i = 0; i < 61; i += 1) {
    last = await request(app)
      .get('/api/bookings/checkout-sessions/00000000-0000-4000-8000-000000000000/status')
      .set('X-Forwarded-For', ip);
    if (i < 60) {
      assert.equal(last.status, 404);
      assert.equal(last.body.code, 'CHECKOUT_SESSION_NOT_FOUND');
    }
  }
  assert.equal(last.status, 429);
  assert.equal(last.body.success, false);
  assert.equal(last.body.code, 'CHECKOUT_RECOVERY_RATE_LIMITED');
  assert.equal(last.body.bookingId, undefined);
});

test('B1 legacy pre-token session claims recovery token only with canonical PI id', async () => {
  const stripe = createStripeTestDouble();
  setStripe(stripe);
  const prep = await request(app)
    .post('/api/bookings/create-payment-intent')
    .set('X-Forwarded-For', '10.90.8.1')
    .send(buildPublicPayload());
  assert.equal(prep.status, 200, JSON.stringify(prep.body));
  const { checkoutId, canonicalPaymentIntentId } = prep.body;

  // Simulate a pre-B1 session created before recoveryTokenHash existed.
  await CheckoutSession.updateOne({ checkoutId }, { $unset: { recoveryTokenHash: '' } });

  const wrong = await request(app)
    .post(`/api/bookings/checkout-sessions/${checkoutId}/recovery-token`)
    .set('X-Forwarded-For', '10.90.8.2')
    .send({ paymentIntentId: 'pi_wrong_not_canonical' });
  assert.equal(wrong.status, 404);
  assert.equal(wrong.body.code, 'CHECKOUT_SESSION_NOT_FOUND');
  assert.equal(wrong.body.recoveryToken, undefined);
  const stillUnclaimed = await CheckoutSession.findOne({ checkoutId }).select('recoveryTokenHash').lean();
  assert.ok(!stillUnclaimed.recoveryTokenHash);

  const claimed = await request(app)
    .post(`/api/bookings/checkout-sessions/${checkoutId}/recovery-token`)
    .set('X-Forwarded-For', '10.90.8.3')
    .send({ paymentIntentId: canonicalPaymentIntentId });
  assert.equal(claimed.status, 200, JSON.stringify(claimed.body));
  assert.equal(claimed.body.success, true);
  assert.equal(claimed.body.checkoutId, checkoutId);
  assert.ok(claimed.body.recoveryToken && claimed.body.recoveryToken.length >= 40);

  const secondClaim = await request(app)
    .post(`/api/bookings/checkout-sessions/${checkoutId}/recovery-token`)
    .set('X-Forwarded-For', '10.90.8.4')
    .send({ paymentIntentId: canonicalPaymentIntentId });
  assert.equal(secondClaim.status, 404);
  assert.equal(secondClaim.body.code, 'CHECKOUT_SESSION_NOT_FOUND');
  assert.equal(secondClaim.body.recoveryToken, undefined);

  const stored = await CheckoutSession.findOne({ checkoutId }).select('recoveryTokenHash').lean();
  assert.equal(stored.recoveryTokenHash.length, 64);
  assert.notEqual(stored.recoveryTokenHash, claimed.body.recoveryToken);

  const statusNoToken = await request(app)
    .get(`/api/bookings/checkout-sessions/${checkoutId}/status`)
    .set('X-Forwarded-For', '10.90.8.5');
  assert.equal(statusNoToken.status, 404);
  const statusWithToken = await request(app)
    .get(`/api/bookings/checkout-sessions/${checkoutId}/status`)
    .set('X-Forwarded-For', '10.90.8.6')
    .set('X-Checkout-Recovery-Token', claimed.body.recoveryToken);
  assert.equal(statusWithToken.status, 200);
  assert.equal(statusWithToken.body.status, 'checking_payment');
  assert.equal(statusWithToken.body.bookingId, undefined);
});

test('B1 pre-token legacy session still finalizes previously issued PI through POST /bookings', async () => {
  const stripe = createStripeTestDouble();
  setStripe(stripe);
  const prep = await request(app)
    .post('/api/bookings/create-payment-intent')
    .set('X-Forwarded-For', '10.90.8.11')
    .send(buildPublicPayload());
  assert.equal(prep.status, 200, JSON.stringify(prep.body));
  const { checkoutId, canonicalPaymentIntentId } = prep.body;
  stripe.markSucceeded(canonicalPaymentIntentId);
  await CheckoutSession.updateOne({ checkoutId }, { $unset: { recoveryTokenHash: '' } });

  const oldStatus = await request(app)
    .get(`/api/bookings/checkout-sessions/${checkoutId}/status`)
    .set('X-Checkout-Recovery-Token', prep.body.recoveryToken);
  assert.equal(oldStatus.status, 404);

  const res = await request(app)
    .post('/api/bookings')
    .set('X-Forwarded-For', '10.90.8.12')
    .send({
      checkoutId,
      paymentIntentId: canonicalPaymentIntentId,
      cabinTypeId: String(aFrameType._id),
      checkIn: '2030-06-10',
      checkOut: '2030-06-12',
      adults: 2,
      children: 0,
      guestInfo: buildGuestInfo(),
      legalAcceptance: buildLegalAcceptance()
    });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  assert.equal(await Booking.countDocuments({ checkoutId }), 1);
  assert.equal(await Booking.countDocuments({ stripePaymentIntentId: canonicalPaymentIntentId }), 1);
});

test('B1 V2 finalize is awaited so route async errors reach the error handler', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const source = fs.readFileSync(path.join(__dirname, '../routes/bookingRoutes.js'), 'utf8');
  assert.match(source, /return await executeV2BookingFinalize\(/);
});
