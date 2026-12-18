'use strict';

/**
 * Winter operations lifecycle (Batch 1B) — genuine persisted checkout sessions.
 *
 * Drives the real routes (public quote -> V2 checkout session -> finalize intent
 * -> booking) with a mocked Stripe transport only, then asserts winter evidence
 * and the v3 cancellation policy are frozen on the Booking. Covers every
 * production accommodation identity, split payments, configuration retirement
 * between checkout and finalization, and payment recovery while the winter flag
 * is disabled.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const request = require('supertest');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const Cabin = require('../models/Cabin');
const CabinType = require('../models/CabinType');
const Unit = require('../models/Unit');
const Booking = require('../models/Booking');
const CheckoutSession = require('../models/CheckoutSession');
const CancellationPolicy = require('../models/CancellationPolicy');
const PaymentTermTemplate = require('../models/PaymentTermTemplate');
const RatePlan = require('../models/RatePlan');
const WinterOperationsConfig = require('../models/WinterOperationsConfig');
const bookingRoutes = require('../routes/bookingRoutes');
const { validateAndNormalizePaymentTermTemplate } = require('../services/paymentTermService');
const { buildFutureChargeConsentContract } = require('../services/splitPaymentChoiceService');
const { executeBookingFinalizeWork } = require('../services/checkout/executeBookingFinalizeWork');
const { resolveCancellationPolicyDocument } = require('../services/cancellationPolicyDocumentResolver');
const { formatSofiaDateOnly } = require('../utils/dateTime');
const {
  LEGAL_ACCEPTANCE_TERMS_VERSION,
  LEGAL_ACCEPTANCE_ACTIVITY_RISK_VERSION,
  LEGAL_ACCEPTANCE_CHECKBOX_1_TEXT,
  LEGAL_ACCEPTANCE_CHECKBOX_2_TEXT
} = require('../config/legalAcceptance');
const {
  seedDefaultCancellationPolicies,
  seedWinterPolicyV3,
  seedWinterConfig
} = require('./testHelpers/cancellationPolicyFixture.cjs');

let mongo;
let app;
const saved = {};

function daysFromNow(days) {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return d;
}

function winterWindow() {
  return {
    startsOn: formatSofiaDateOnly(daysFromNow(-10)),
    endsOn: formatSofiaDateOnly(daysFromNow(120))
  };
}

async function seedWinter() {
  const window = winterWindow();
  await seedWinterPolicyV3({ status: 'active' });
  await seedWinterConfig({ destinationKey: 'cabin', ...window });
  await seedWinterConfig({ destinationKey: 'valley', ...window });
}

function legalV3() {
  const doc = resolveCancellationPolicyDocument('normal-stay-standard', 3);
  return {
    acceptedTermsAndCancellation: true,
    acceptedActivityRisk: true,
    termsVersion: LEGAL_ACCEPTANCE_TERMS_VERSION,
    activityRiskVersion: LEGAL_ACCEPTANCE_ACTIVITY_RISK_VERSION,
    cancellationPolicyCode: doc.code,
    cancellationPolicyVersion: doc.version,
    cancellationPolicyUrl: doc.url,
    checkbox1TextSnapshot: LEGAL_ACCEPTANCE_CHECKBOX_1_TEXT,
    checkbox2TextSnapshot: LEGAL_ACCEPTANCE_CHECKBOX_2_TEXT
  };
}

function legalV2() {
  const doc = resolveCancellationPolicyDocument('normal-stay-standard', 2);
  return {
    acceptedTermsAndCancellation: true,
    acceptedActivityRisk: true,
    termsVersion: LEGAL_ACCEPTANCE_TERMS_VERSION,
    activityRiskVersion: LEGAL_ACCEPTANCE_ACTIVITY_RISK_VERSION,
    cancellationPolicyCode: doc.code,
    cancellationPolicyVersion: doc.version,
    cancellationPolicyUrl: doc.url,
    checkbox1TextSnapshot: LEGAL_ACCEPTANCE_CHECKBOX_1_TEXT,
    checkbox2TextSnapshot: LEGAL_ACCEPTANCE_CHECKBOX_2_TEXT
  };
}

function buildStripeMock() {
  let seq = 0;
  const store = new Map();
  return {
    customers: { create: async () => ({ id: 'cus_winter_lifecycle' }) },
    paymentMethods: { retrieve: async (id) => ({ id, type: 'card', customer: 'cus_winter_lifecycle' }) },
    paymentIntents: {
      create: async (payload) => {
        seq += 1;
        const pi = {
          id: `pi_winter_lifecycle_${seq}`,
          client_secret: `cs_winter_lifecycle_${seq}`,
          amount: payload.amount,
          currency: payload.currency || 'eur',
          metadata: { ...(payload.metadata || {}) },
          status: 'requires_payment_method'
        };
        store.set(pi.id, pi);
        return pi;
      },
      retrieve: async (id) => {
        const pi = store.get(id);
        if (!pi) throw new Error('unexpected payment intent');
        return {
          ...pi,
          status: 'succeeded',
          customer: 'cus_winter_lifecycle',
          payment_method: 'pm_winter_lifecycle',
          setup_future_usage: 'off_session'
        };
      },
      update: async (id, payload) => {
        const pi = store.get(id);
        if (!pi) throw new Error('unexpected payment intent update');
        if (payload?.metadata) pi.metadata = { ...pi.metadata, ...payload.metadata };
        return pi;
      },
      cancel: async () => ({ status: 'canceled' })
    }
  };
}

async function createCabin(slug, propertyKind) {
  return Cabin.create({
    name: `${slug} winter`,
    slug,
    description: 'Winter lifecycle',
    capacity: 4,
    minGuests: 1,
    pricePerNight: 180,
    minNights: 1,
    imageUrl: '/uploads/cabins/winter-lifecycle.jpg',
    location: 'Bansko',
    propertyKind,
    isActive: true,
    transportOptions: []
  });
}

async function createAframeInventory() {
  const cabinType = await CabinType.create({
    name: 'A-Frame winter',
    slug: 'a-frame',
    description: 'Winter A-Frame',
    capacity: 4,
    minGuests: 1,
    pricePerNight: 150,
    minNights: 1,
    imageUrl: '/uploads/cabins/a-frame-winter.jpg',
    location: 'Bansko',
    propertyKind: 'valley',
    isActive: true
  });
  await Cabin.create({
    name: 'A-Frame parent',
    slug: 'a-frame-parent',
    description: 'parent',
    capacity: 4,
    pricePerNight: 150,
    minNights: 1,
    imageUrl: '/uploads/cabins/parent.jpg',
    location: 'Bansko',
    propertyKind: 'valley',
    isActive: true,
    cabinTypeId: cabinType._id
  });
  await Unit.create({
    cabinTypeId: cabinType._id,
    unitNumber: 'AF-01',
    isActive: true
  });
  return cabinType;
}

const recoveryTokenByCheckoutId = new Map();

function recoveryTokenFor(checkoutId) {
  const token = recoveryTokenByCheckoutId.get(String(checkoutId || ''));
  if (!token) throw new Error(`missing recovery token for ${checkoutId}`);
  return token;
}

function withCheckoutRecoveryToken(req, checkoutId) {
  return req.set('X-Checkout-Recovery-Token', recoveryTokenFor(checkoutId));
}

async function startCheckout(body, ip) {
  const prep = await request(app)
    .post('/api/bookings/create-payment-intent')
    .set('X-Forwarded-For', ip)
    .send(body);
  assert.equal(prep.status, 409, JSON.stringify(prep.body));
  assert.equal(prep.body.code, 'FINALIZE_INTENT_REQUIRED');
  const checkoutId = prep.body.details?.checkoutId;
  const recoveryToken = prep.body.details?.recoveryToken;
  assert.ok(checkoutId);
  assert.ok(recoveryToken, 'server must release the issued recovery token on the first error response');
  recoveryTokenByCheckoutId.set(String(checkoutId), recoveryToken);
  return checkoutId;
}

async function finalizeAndBook({ body, checkoutId, guest, legal, ipPrefix }) {
  const session = await CheckoutSession.findOne({ checkoutId }).lean();
  const finalizeRes = await request(app)
    .put(`/api/bookings/checkout-sessions/${checkoutId}/finalize-intent`)
    .set('X-Checkout-Recovery-Token', recoveryTokenFor(checkoutId))
    .set('X-Forwarded-For', `${ipPrefix}.3`)
    .send({
      guestInfo: guest,
      legalAcceptance: legal,
      experienceKeys: [],
      sessionVersion: session.sessionVersion
    });
  assert.equal(finalizeRes.status, 200, JSON.stringify(finalizeRes.body));

  const createRes = await request(app)
    .post('/api/bookings/create-payment-intent')
    .set('X-Checkout-Recovery-Token', recoveryTokenFor(checkoutId))
    .set('X-Forwarded-For', `${ipPrefix}.1`)
    .send({ ...body, checkoutId });
  assert.equal(createRes.status, 200, JSON.stringify(createRes.body));
  const paidSession = await CheckoutSession.findOne({ checkoutId }).lean();
  const paymentIntentId = paidSession.canonicalPaymentIntentId;

  const bookingRes = await request(app)
    .post('/api/bookings')
    .set('X-Checkout-Recovery-Token', recoveryTokenFor(checkoutId))
    .set('X-Forwarded-For', `${ipPrefix}.2`)
    .send({
      ...body,
      checkoutId,
      paymentIntentId,
      guestInfo: guest,
      legalAcceptance: legal
    });
  assert.equal(bookingRes.status, 201, JSON.stringify(bookingRes.body));
  return Booking.findOne({ checkoutId });
}

/**
 * Finalize through the canonical finalization service for a persisted session.
 * Used for multi-inventory (CabinType) stays whose public booking route defers
 * to manual review; the checkout session, quote snapshot and resource lease are
 * still fully persisted before this runs.
 */
async function finalizeViaService({ body, checkoutId, guest, legal, stripe, ipPrefix }) {
  const sessionBefore = await CheckoutSession.findOne({ checkoutId }).lean();
  const finalizeRes = await request(app)
    .put(`/api/bookings/checkout-sessions/${checkoutId}/finalize-intent`)
    .set('X-Checkout-Recovery-Token', recoveryTokenFor(checkoutId))
    .set('X-Forwarded-For', `${ipPrefix}.3`)
    .send({ guestInfo: guest, legalAcceptance: legal, experienceKeys: [], sessionVersion: sessionBefore.sessionVersion });
  assert.equal(finalizeRes.status, 200, JSON.stringify(finalizeRes.body));

  const createRes = await request(app)
    .post('/api/bookings/create-payment-intent')
    .set('X-Checkout-Recovery-Token', recoveryTokenFor(checkoutId))
    .set('X-Forwarded-For', `${ipPrefix}.1`)
    .send({ ...body, checkoutId });
  assert.equal(createRes.status, 200, JSON.stringify(createRes.body));

  const session = await CheckoutSession.findOne({ checkoutId });
  if (!session.stayFingerprint) session.stayFingerprint = 'winter-aframe-fingerprint';
  const total = Number(session.quoteSnapshot?.totalValueCents) || 0;
  const finalized = await executeBookingFinalizeWork({
    session,
    checkoutId,
    paymentIntentId: session.canonicalPaymentIntentId,
    bookingPayload: { ...body, guestInfo: guest },
    finalizeContext: {
      ...body,
      checkInDate: new Date(body.checkIn),
      checkOutDate: new Date(body.checkOut),
      guestInfo: guest,
      legalAcceptance: legal,
      totalPrice: total / 100,
      subtotalPrice: total / 100,
      discountAmount: 0,
      subtotalCents: total,
      discountAmountCents: 0,
      giftVoucherAppliedCents: 0,
      stripePaidAmountCents: Number(session.stripeAmountCents) || 0,
      totalValueCents: total,
      paymentMethod: 'stripe',
      stripePaymentVerified: false,
      transportOptions: [],
      requestMeta: { ip: '127.0.0.1', userAgent: 'e2e', acceptLanguage: 'en' }
    },
    source: 'frontend',
    dependencies: { stripe }
  });
  return Booking.findById(finalized.bookingId);
}

function assertWinterBooking(booking, destinationKey) {
  assert.ok(booking, 'booking missing');
  const winter = booking.resourceFinalizationSnapshot?.winterEvidence;
  assert.ok(winter, 'winter evidence missing');
  assert.equal(winter.destinationKey, destinationKey);
  assert.equal(winter.policyApplied, true);
  assert.equal(winter.documentUrl, '/legal/cancellation-policy-2026-12-01-v3.pdf');
  assert.equal(booking.resourceFinalizationSnapshot.cancellationPolicy.version, 3);
  assert.equal(booking.legalAcceptance.cancellationPolicyVersion, 3);
  assert.equal(booking.legalAcceptance.cancellationPolicyUrl, '/legal/cancellation-policy-2026-12-01-v3.pdf');
}

test.before(async () => {
  saved.CHECKOUT_SESSION_V2 = process.env.CHECKOUT_SESSION_V2;
  saved.FINALIZE_INTENT_PERSIST = process.env.FINALIZE_INTENT_PERSIST;
  saved.FINALIZE_INTENT_REQUIRED_FOR_PI = process.env.FINALIZE_INTENT_REQUIRED_FOR_PI;
  saved.SPLIT = process.env.SPLIT_PAYMENT_ENABLED;
  saved.WINTER = process.env.WINTER_OPERATIONS_ENABLED;
  saved.MULTI = process.env.MULTI_UNIT_ENABLED;
  saved.MULTI_TYPES = process.env.MULTI_UNIT_TYPES;
  process.env.CHECKOUT_SESSION_V2 = '1';
  process.env.FINALIZE_INTENT_PERSIST = '1';
  process.env.FINALIZE_INTENT_REQUIRED_FOR_PI = '1';
  process.env.SPLIT_PAYMENT_ENABLED = '1';
  process.env.WINTER_OPERATIONS_ENABLED = '1';
  process.env.MULTI_UNIT_ENABLED = '1';
  process.env.MULTI_UNIT_TYPES = 'a-frame';

  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  await Promise.all([
    Cabin.syncIndexes(),
    CabinType.syncIndexes(),
    Unit.syncIndexes(),
    Booking.syncIndexes(),
    CheckoutSession.syncIndexes(),
    CancellationPolicy.syncIndexes(),
    require('../models/CabinNightClaim').syncIndexes()
  ]);
  await seedDefaultCancellationPolicies();
  await require('../models/CabinNightClaim').collection.createIndex(
    { cabinId: 1, night: 1 },
    { unique: true, name: 'cabinNightClaim_cabinId_night_unique' }
  );
  await require('../models/UnitNightClaim').collection.createIndex(
    { unitId: 1, night: 1 },
    { unique: true, name: 'unitNightClaim_unitId_night_unique' }
  );
  app = express();
  app.set('trust proxy', 1);
  app.use(express.json());
  app.use('/api/bookings', bookingRoutes);
});

test.after(async () => {
  for (const [key, value] of [
    ['CHECKOUT_SESSION_V2', saved.CHECKOUT_SESSION_V2],
    ['FINALIZE_INTENT_PERSIST', saved.FINALIZE_INTENT_PERSIST],
    ['FINALIZE_INTENT_REQUIRED_FOR_PI', saved.FINALIZE_INTENT_REQUIRED_FOR_PI],
    ['SPLIT_PAYMENT_ENABLED', saved.SPLIT],
    ['WINTER_OPERATIONS_ENABLED', saved.WINTER],
    ['MULTI_UNIT_ENABLED', saved.MULTI],
    ['MULTI_UNIT_TYPES', saved.MULTI_TYPES]
  ]) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  bookingRoutes.__resetStripeClientForTesting();
  await mongoose.disconnect();
  await mongo.stop();
});

test.beforeEach(async () => {
  process.env.WINTER_OPERATIONS_ENABLED = '1';
  await Promise.all([
    Booking.deleteMany({}),
    CheckoutSession.deleteMany({}),
    Cabin.deleteMany({}),
    CabinType.deleteMany({}),
    Unit.deleteMany({}),
    PaymentTermTemplate.deleteMany({}),
    RatePlan.deleteMany({}),
    require('../models/WinterOperationsConfig').deleteMany({}),
    CancellationPolicy.deleteMany({ version: 3 }),
    require('../models/GiftVoucher').deleteMany({}),
    require('../models/StayCredit').deleteMany({})
  ]);
  await seedWinter();
});

test('The Cabin persists winter v3 evidence through a real checkout', async () => {
  const cabin = await createCabin('the-cabin', 'cabin');
  const checkIn = daysFromNow(20);
  const checkOut = daysFromNow(23);
  const body = { cabinId: String(cabin._id), checkIn: checkIn.toISOString(), checkOut: checkOut.toISOString(), adults: 2, children: 0 };
  bookingRoutes.__setStripeClientForTesting(buildStripeMock());

  const checkoutId = await startCheckout(body, '10.61.0.1');
  const session = await CheckoutSession.findOne({ checkoutId }).lean();
  assert.equal(session.quoteSnapshot.cancellationPolicySnapshot.version, 3);
  assert.equal(session.quoteSnapshot.winterEvidence.destinationKey, 'cabin');
  assert.match(session.quoteSnapshot.winterEvidence.disclosure.en, /without running water/i);

  const booking = await finalizeAndBook({
    body,
    checkoutId,
    guest: { firstName: 'Cabin', lastName: 'Guest', email: 'cabin@example.com', phone: '+359811111110' },
    legal: legalV3(),
    ipPrefix: '10.61.1'
  });
  assertWinterBooking(booking.toObject(), 'cabin');
  assert.doesNotMatch(JSON.stringify(booking.resourceFinalizationSnapshot.winterEvidence.disclosure), /Frozen pipes/i);
});

test('all Valley accommodation identities persist winter v3 evidence (incl multi-inventory A-Frame)', async () => {
  const stripe = buildStripeMock();
  bookingRoutes.__setStripeClientForTesting(stripe);
  const checkIn = daysFromNow(25);
  const checkOut = daysFromNow(28);
  const bookingBodyBase = { checkIn: checkIn.toISOString(), checkOut: checkOut.toISOString(), adults: 2, children: 0 };

  const aframeType = await createAframeInventory();
  const aframeBody = { cabinTypeId: String(aframeType._id), ...bookingBodyBase };
  const aframeCheckout = await startCheckout(aframeBody, '10.62.0.1');
  const aframeSession = await CheckoutSession.findOne({ checkoutId: aframeCheckout }).lean();
  assert.equal(aframeSession.quoteSnapshot.winterEvidence.destinationKey, 'valley');
  assert.equal(aframeSession.quoteSnapshot.cancellationPolicySnapshot.version, 3);
  const aframeBooking = await finalizeViaService({
    body: aframeBody,
    checkoutId: aframeCheckout,
    guest: { firstName: 'Aframe', lastName: 'Guest', email: 'aframe@example.com', phone: '+359811111111' },
    legal: legalV3(),
    stripe,
    ipPrefix: '10.62.1'
  });
  assertWinterBooking(aframeBooking.toObject(), 'valley');
  assert.ok(aframeBooking.unitId, 'multi-inventory booking must persist an assigned unit');

  for (const [idx, slug] of ['lux-cabin', 'stone-house'].entries()) {
    const cabin = await createCabin(slug, 'valley');
    const body = { cabinId: String(cabin._id), ...bookingBodyBase };
    const ipPrefix = `10.63.${idx}`;
    const checkoutId = await startCheckout(body, `${ipPrefix}.1`);
    const session = await CheckoutSession.findOne({ checkoutId }).lean();
    assert.equal(session.quoteSnapshot.winterEvidence.destinationKey, 'valley');
    assert.equal(session.quoteSnapshot.cancellationPolicySnapshot.version, 3);
    const booking = await finalizeAndBook({
      body,
      checkoutId,
      guest: { firstName: 'Valley', lastName: slug, email: `${slug}@example.com`, phone: '+359811111112' },
      legal: legalV3(),
      ipPrefix
    });
    assertWinterBooking(booking.toObject(), 'valley');
  }
});

test('split payment winter lifecycle persists frozen evidence and v3 policy', async () => {
  await PaymentTermTemplate.create(validateAndNormalizePaymentTermTemplate({
    code: 'winter-split-40',
    internalName: 'Winter split 40%',
    version: 1,
    status: 'active',
    currency: 'EUR',
    scheduleKind: 'percent_split',
    allowDateTransfer: false,
    legs: [
      { sequence: 1, amountType: 'percent_bps', amountValue: 4000, dueRule: 'checkout', dueOffsetDays: 0, cancellationTreatment: 'stay_credit' },
      { sequence: 2, amountType: 'remainder', amountValue: null, dueRule: 'days_before_arrival', dueOffsetDays: 30, cancellationTreatment: 'standard_policy' }
    ]
  }).value);
  await RatePlan.create({
    code: 'winter-split-plan',
    internalName: 'Winter split plan',
    version: 1,
    status: 'active',
    type: 'seasonal_stay',
    currency: 'EUR',
    arrivalWindowStart: formatSofiaDateOnly(daysFromNow(-10)),
    arrivalWindowEnd: formatSofiaDateOnly(daysFromNow(120)),
    minNights: 2,
    inventoryMode: 'shared',
    requiresFullPayment: true,
    cancellationPolicyCode: 'normal-stay-standard',
    cancellationPolicyVersion: 2,
    paymentTermCode: 'winter-split-40',
    paymentTermVersion: 1,
    inclusions: [],
    accommodations: [
      { accommodationKey: 'lux-cabin', entityType: 'cabin', pricingMethod: 'nightly_per_unit', nightlyPerUnitAmount: 180, includedGuests: 2, additionalGuestNightlyAmount: 0 }
    ],
    revision: 1
  });

  const cabin = await createCabin('lux-cabin', 'valley');
  const checkIn = daysFromNow(35);
  const checkOut = daysFromNow(38);
  const stripe = buildStripeMock();
  bookingRoutes.__setStripeClientForTesting(stripe);
  const body = { cabinId: String(cabin._id), checkIn: checkIn.toISOString(), checkOut: checkOut.toISOString(), adults: 2, children: 0 };

  const checkoutId = await startCheckout(body, '10.64.0.1');
  const sessionBefore = await CheckoutSession.findOne({ checkoutId }).lean();
  assert.ok(sessionBefore.splitPaymentOfferSnapshot, 'split offer expected');
  assert.equal(sessionBefore.quoteSnapshot.winterEvidence.destinationKey, 'valley');

  const guest = { firstName: 'Split', lastName: 'Winter', email: 'split-winter@example.com', phone: '+359811111113' };
  const persistRes = await request(app)
    .put(`/api/bookings/checkout-sessions/${checkoutId}/finalize-intent`)
    .set('X-Checkout-Recovery-Token', recoveryTokenFor(checkoutId))
    .set('X-Forwarded-For', '10.64.1.3')
    .send({ guestInfo: guest, legalAcceptance: legalV3(), experienceKeys: [], sessionVersion: sessionBefore.sessionVersion });
  assert.equal(persistRes.status, 200, JSON.stringify(persistRes.body));

  const afterFinalize = await CheckoutSession.findOne({ checkoutId }).lean();
  const contract = buildFutureChargeConsentContract(afterFinalize.splitPaymentOfferSnapshot, afterFinalize.splitPaymentOfferSnapshotHash);
  const choiceRes = await request(app)
    .put(`/api/bookings/checkout-sessions/${checkoutId}/payment-choice`)
    .set('X-Checkout-Recovery-Token', recoveryTokenFor(checkoutId))
    .set('X-Forwarded-For', '10.64.1.4')
    .send({
      paymentChoice: 'split',
      splitOfferSnapshotHash: afterFinalize.splitPaymentOfferSnapshotHash,
      futureChargeConsent: { consentVersion: contract.consentVersion, consentHash: contract.consentHash, acceptedLocale: 'en' },
      expectedSessionVersion: afterFinalize.sessionVersion
    });
  assert.equal(choiceRes.status, 200, JSON.stringify(choiceRes.body));

  const createRes = await request(app)
    .post('/api/bookings/create-payment-intent')
    .set('X-Checkout-Recovery-Token', recoveryTokenFor(checkoutId))
    .set('X-Forwarded-For', '10.64.1.1')
    .send({ ...body, checkoutId });
  assert.equal(createRes.status, 200, JSON.stringify(createRes.body));

  const splitSession = await CheckoutSession.findOne({ checkoutId });
  if (!splitSession.stayFingerprint) splitSession.stayFingerprint = 'winter-split-fingerprint';
  const finalized = await executeBookingFinalizeWork({
    session: splitSession,
    checkoutId,
    paymentIntentId: splitSession.canonicalPaymentIntentId,
    bookingPayload: { ...body, guestInfo: guest },
    finalizeContext: {
      ...body,
      checkInDate: checkIn,
      checkOutDate: checkOut,
      guestInfo: guest,
      legalAcceptance: legalV3(),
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
  const booking = await Booking.findById(finalized.bookingId);
  assertWinterBooking(booking.toObject(), 'valley');
  assert.equal(booking.resourceFinalizationSnapshot.cancellationPolicy.version, 3);
  assert.equal(booking.chosenPaymentScheduleSnapshot.installments.length, 2);
});

test('retiring winter configuration between checkout and finalization keeps stored evidence', async () => {
  const cabin = await createCabin('lux-cabin', 'valley');
  const checkIn = daysFromNow(30);
  const checkOut = daysFromNow(33);
  const body = { cabinId: String(cabin._id), checkIn: checkIn.toISOString(), checkOut: checkOut.toISOString(), adults: 2, children: 0 };
  bookingRoutes.__setStripeClientForTesting(buildStripeMock());

  const checkoutId = await startCheckout(body, '10.65.0.1');
  const session = await CheckoutSession.findOne({ checkoutId }).lean();
  assert.equal(session.quoteSnapshot.winterEvidence.destinationKey, 'valley');

  // Retire the destination configuration after the checkout was created.
  await require('../models/WinterOperationsConfig').updateOne(
    { destinationKey: 'valley', status: 'active' },
    { $set: { status: 'retired' } }
  );

  const booking = await finalizeAndBook({
    body,
    checkoutId,
    guest: { firstName: 'Retired', lastName: 'Guest', email: 'retired@example.com', phone: '+359811111114' },
    legal: legalV3(),
    ipPrefix: '10.65.1'
  });
  assertWinterBooking(booking.toObject(), 'valley');

  // A NEW quote after retirement must fall back to the default v2 policy.
  const newQuote = await request(app)
    .post('/api/bookings/quote')
    .set('X-Forwarded-For', '10.65.9.1')
    .send({ ...body, checkIn: daysFromNow(60).toISOString(), checkOut: daysFromNow(63).toISOString() });
  assert.equal(newQuote.status, 200, JSON.stringify(newQuote.body));
  assert.equal(newQuote.body.data.cancellationPolicy.version, 2);
  assert.equal(newQuote.body.data.winterEvidence, null);
});

test('payment recovery while the winter flag is disabled keeps stored evidence', async () => {
  const cabin = await createCabin('stone-house', 'valley');
  const checkIn = daysFromNow(32);
  const checkOut = daysFromNow(35);
  const body = { cabinId: String(cabin._id), checkIn: checkIn.toISOString(), checkOut: checkOut.toISOString(), adults: 2, children: 0 };
  bookingRoutes.__setStripeClientForTesting(buildStripeMock());

  const checkoutId = await startCheckout(body, '10.66.0.1');
  const session = await CheckoutSession.findOne({ checkoutId }).lean();
  assert.equal(session.quoteSnapshot.winterEvidence.destinationKey, 'valley');

  // Flag is turned off (recovery) after the checkout was created.
  process.env.WINTER_OPERATIONS_ENABLED = '0';

  const booking = await finalizeAndBook({
    body,
    checkoutId,
    guest: { firstName: 'Recovery', lastName: 'Guest', email: 'recovery@example.com', phone: '+359811111115' },
    legal: legalV3(),
    ipPrefix: '10.66.1'
  });
  assertWinterBooking(booking.toObject(), 'valley');

  const newQuote = await request(app)
    .post('/api/bookings/quote')
    .set('X-Forwarded-For', '10.66.9.1')
    .send({ ...body, checkIn: daysFromNow(60).toISOString(), checkOut: daysFromNow(63).toISOString() });
  assert.equal(newQuote.status, 200, JSON.stringify(newQuote.body));
  assert.equal(newQuote.body.data.cancellationPolicy.version, 2);
  assert.equal(newQuote.body.data.winterEvidence, null);
});

test('winter activated AFTER a non-winter checkout does not inject winter evidence on refresh', async () => {
  const cabin = await createCabin('lux-cabin', 'valley');
  // Remove valley winter configuration so this checkout is created as non-winter.
  await WinterOperationsConfig.deleteMany({ destinationKey: 'valley' });
  const checkIn = daysFromNow(20);
  const checkOut = daysFromNow(23);
  const body = { cabinId: String(cabin._id), checkIn: checkIn.toISOString(), checkOut: checkOut.toISOString(), adults: 2, children: 0 };
  bookingRoutes.__setStripeClientForTesting(buildStripeMock());

  const checkoutId = await startCheckout(body, '10.72.0.1');
  const sessionBefore = await CheckoutSession.findOne({ checkoutId }).lean();
  assert.equal(sessionBefore.quoteSnapshot.cancellationPolicySnapshot.version, 2);
  assert.equal(Boolean(sessionBefore.quoteSnapshot.winterEvidence), false);

  // Activate winter for valley AFTER the checkout was created (covers the stay).
  await seedWinterConfig({ destinationKey: 'valley', ...winterWindow() });

  const booking = await finalizeAndBook({
    body,
    checkoutId,
    guest: { firstName: 'Pre', lastName: 'Winter', email: 'pre-winter@example.com', phone: '+359811111120' },
    legal: legalV2(),
    ipPrefix: '10.72.1'
  });

  // Absence of winter evidence is preserved: refresh must never silently add it.
  const sessionAfter = await CheckoutSession.findOne({ checkoutId }).lean();
  assert.equal(Boolean(sessionAfter.quoteSnapshot.winterEvidence), false);
  assert.equal(sessionAfter.quoteSnapshot.cancellationPolicySnapshot.version, 2);
  assert.equal(Boolean(booking.resourceFinalizationSnapshot.winterEvidence), false);
  assert.equal(booking.resourceFinalizationSnapshot.cancellationPolicy.version, 2);
  assert.equal(booking.legalAcceptance.cancellationPolicyVersion, 2);
});

test('replacing the winter configuration during checkout keeps the original frozen evidence', async () => {
  const cabin = await createCabin('lux-cabin', 'valley');
  const checkIn = daysFromNow(21);
  const checkOut = daysFromNow(24);
  const body = { cabinId: String(cabin._id), checkIn: checkIn.toISOString(), checkOut: checkOut.toISOString(), adults: 2, children: 0 };
  bookingRoutes.__setStripeClientForTesting(buildStripeMock());

  const checkoutId = await startCheckout(body, '10.73.0.1');
  const before = await CheckoutSession.findOne({ checkoutId }).lean();
  assert.equal(before.quoteSnapshot.winterEvidence.configVersion, 1);
  const originalDisclosureEn = before.quoteSnapshot.winterEvidence.disclosure.en;
  const originalDisclosureVersion = before.quoteSnapshot.winterEvidence.disclosureVersion;

  // Replace the active winter configuration mid-checkout with a different one.
  await WinterOperationsConfig.updateMany(
    { destinationKey: 'valley', status: 'active' },
    { $set: { status: 'retired' } }
  );
  await seedWinterConfig({
    destinationKey: 'valley',
    version: 2,
    overrides: {
      disclosureVersion: 'valley-winter-replacement-v2',
      disclosure: { en: 'Replacement disclosure (must not leak)', bg: 'Заменено (не трябва да изтече)' }
    },
    ...winterWindow()
  });

  const booking = await finalizeAndBook({
    body,
    checkoutId,
    guest: { firstName: 'Replace', lastName: 'Guest', email: 'replace@example.com', phone: '+359811111121' },
    legal: legalV3(),
    ipPrefix: '10.73.1'
  });

  const winter = booking.resourceFinalizationSnapshot.winterEvidence;
  assert.equal(winter.configVersion, 1, 'frozen config version must not be replaced');
  assert.equal(winter.disclosureVersion, originalDisclosureVersion);
  assert.equal(winter.disclosure.en, originalDisclosureEn);
  assert.doesNotMatch(JSON.stringify(winter), /Replacement disclosure/);
});

test('legacy checkout session without contractual winter fields keeps winter absent on refresh', async () => {
  const cabin = await createCabin('stone-house', 'valley');
  const checkIn = daysFromNow(22);
  const checkOut = daysFromNow(25);
  const body = { cabinId: String(cabin._id), checkIn: checkIn.toISOString(), checkOut: checkOut.toISOString(), adults: 2, children: 0 };
  bookingRoutes.__setStripeClientForTesting(buildStripeMock());

  const checkoutId = await startCheckout(body, '10.74.0.1');
  // Simulate a legacy persisted session whose snapshot never carried winterEvidence.
  await CheckoutSession.updateOne({ checkoutId }, { $unset: { 'quoteSnapshot.winterEvidence': '' } });
  const legacyBefore = await CheckoutSession.findOne({ checkoutId }).lean();
  assert.equal(Boolean(legacyBefore.quoteSnapshot.winterEvidence), false);

  const booking = await finalizeAndBook({
    body,
    checkoutId,
    guest: { firstName: 'Legacy', lastName: 'Guest', email: 'legacy@example.com', phone: '+359811111122' },
    legal: legalV3(),
    ipPrefix: '10.74.1'
  });

  const sessionAfter = await CheckoutSession.findOne({ checkoutId }).lean();
  assert.equal(Boolean(sessionAfter.quoteSnapshot.winterEvidence), false);
  assert.equal(Boolean(booking.resourceFinalizationSnapshot.winterEvidence), false);
});
