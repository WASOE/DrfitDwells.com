'use strict';
/**
 * Real Stripe test-mode end-to-end verification for the V2 checkout.
 *
 * Recovered from the successful 2026-12-16 B1 run (evidence:
 * pi_3UnB4TITK7w1tlgb2xVXA1RN / ch_3UnB4TITK7w1tlgb2Fk9jnEu /
 * refund re_3UnB4TITK7w1tlgb2lH54PM4). Procedure:
 * docs/runbooks/real-stripe-test-mode-e2e.md.
 *
 * SAFETY: refuses to run unless the key starts with sk_test_. Never point
 * B1_STRIPE_TEST_ENV_FILE at a file containing a live key.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('node:assert/strict');

const REPO = path.resolve(__dirname, '../..');
const SERVER_DIR = path.join(REPO, 'server');

function readDotenvValue(file, key) {
  const text = fs.readFileSync(file, 'utf8');
  for (const line of text.split(/\r?\n/)) {
    const s = line.trim();
    if (!s || s.startsWith('#')) continue;
    const i = s.indexOf('=');
    if (i < 0) continue;
    if (s.slice(0, i).trim() === key) {
      return s.slice(i + 1).trim().replace(/^['"]|['"]$/g, '');
    }
  }
  return '';
}
const ENV_FILE = process.env.B1_STRIPE_TEST_ENV_FILE || path.join(REPO, 'server/.env');
const TEST_KEY = readDotenvValue(ENV_FILE, 'STRIPE_SECRET_KEY');
if (!TEST_KEY.startsWith('sk_test_')) {
  throw new Error(`${ENV_FILE} does not contain a Stripe test-mode key (sk_test_ required).`);
}

process.env.NODE_ENV = 'test';
process.env.STRIPE_SECRET_KEY = TEST_KEY;
process.env.STRIPE_CURRENCY = 'eur';
delete process.env.STRIPE_API_BASE;
process.env.CHECKOUT_SESSION_V2 = '1';
process.env.FINALIZE_INTENT_PERSIST = '1';
process.env.FINALIZE_INTENT_REQUIRED_FOR_PI = '1';
process.env.MULTI_UNIT_ENABLED = 'true';
process.env.MULTI_UNIT_TYPES = 'a-frame';
process.env.WINTER_OPERATIONS_ENABLED = '0';
process.env.EMAIL_DELIVERY_REQUIRED = '0';

const express = require(path.join(SERVER_DIR, 'node_modules/express'));
const request = require(path.join(SERVER_DIR, 'node_modules/supertest'));
const mongoose = require(path.join(SERVER_DIR, 'node_modules/mongoose'));
const { MongoMemoryServer } = require(path.join(SERVER_DIR, 'node_modules/mongodb-memory-server'));

const Cabin = require(path.join(SERVER_DIR, 'models/Cabin'));
const CabinType = require(path.join(SERVER_DIR, 'models/CabinType'));
const Unit = require(path.join(SERVER_DIR, 'models/Unit'));
const RatePlan = require(path.join(SERVER_DIR, 'models/RatePlan'));
const CancellationPolicy = require(path.join(SERVER_DIR, 'models/CancellationPolicy'));
const Booking = require(path.join(SERVER_DIR, 'models/Booking'));
const CheckoutSession = require(path.join(SERVER_DIR, 'models/CheckoutSession'));
const PaymentResolutionIssue = require(path.join(SERVER_DIR, 'models/PaymentResolutionIssue'));
const UnitNightClaim = require(path.join(SERVER_DIR, 'models/UnitNightClaim'));
const CabinNightClaim = require(path.join(SERVER_DIR, 'models/CabinNightClaim'));
const bookingQuoteService = require(path.join(SERVER_DIR, 'services/bookingQuoteService'));
const legal = require(path.join(SERVER_DIR, 'config/legalAcceptance'));
const { createStripeClient } = require(path.join(SERVER_DIR, 'config/stripeClient'));

async function main() {
  process.env.MONGOMS_SYSTEM_BINARY = '/usr/bin/mongod';
  const mongo = await MongoMemoryServer.create({ binary: { systemBinary: '/usr/bin/mongod' } });
  let stripe;
  let chargeId = null;
  let testRefund = null;
  try {
    await mongoose.connect(mongo.getUri(), { serverSelectionTimeoutMS: 15000 });
    await Promise.all([
      CheckoutSession.syncIndexes(),
      Booking.syncIndexes(),
      UnitNightClaim.syncIndexes(),
      CabinNightClaim.syncIndexes(),
      PaymentResolutionIssue.syncIndexes()
    ]);

    const cabinType = await CabinType.create({
      name: 'A-Frame',
      slug: 'a-frame',
      description: 'B1 Stripe test-mode verification fixture',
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
    await Cabin.create({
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
      cabinTypeId: cabinType._id
    });
    await Unit.create({ cabinTypeId: cabinType._id, unitNumber: 'AF-01', isActive: true });
    await CancellationPolicy.create({
      code: 'normal-stay-standard',
      internalName: 'Local normal stay standard v2',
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
      bookingCreditRules: { enabled: true, minDaysBeforeArrival: 0, creditPercent: 100, requiresExplicitChoice: true, subjectToAvailability: true },
      noShowRefundPercent: 0,
      earlyDepartureRefundPercent: 0,
      dateTransferRules: { enabled: false, maxTransfers: 0, minDaysBeforeArrival: null, compatibleRatePlanCodes: [], subjectToAvailability: true, higherPriceDifferencePayable: true, replacementBecomesNonRefundable: true },
      nameTransferRules: { enabled: false, maxTransfers: 0, minDaysBeforeArrival: null, free: true, identityOnly: true },
      organizerCancellationRule: { allowFullRefundOrReplacement: true, requiresManualExecution: true, ordinaryWeatherNotAutomatic: true, statutoryExceptionManualReview: true },
      nonQualifyingCancellationReasons: [],
      travelInsuranceRecommendation: 'Travel insurance is recommended.',
      legalReviewStatus: 'approved'
    });
    await RatePlan.create({
      code: 'winter-cabin-stay-2026-27',
      internalName: 'Winter Cabin Stay 2026/27',
      version: 3,
      status: 'active',
      type: 'seasonal_stay',
      currency: 'EUR',
      arrivalWindowStart: new Date('2026-12-01T00:00:00.000Z'),
      arrivalWindowEnd: new Date('2027-03-31T00:00:00.000Z'),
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
      accommodations: [{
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
      }]
    });

    const checkIn = '2027-01-15';
    const checkOut = '2027-01-17';
    const guestInfo = {
      firstName: 'Local',
      lastName: 'B1Verify',
      email: 'local-b1-verify@example.com',
      phone: '+359888000001'
    };
    const legalAcceptance = {
      acceptedTermsAndCancellation: true,
      acceptedActivityRisk: true,
      termsVersion: legal.LEGAL_ACCEPTANCE_TERMS_VERSION,
      activityRiskVersion: legal.LEGAL_ACCEPTANCE_ACTIVITY_RISK_VERSION,
      cancellationPolicyCode: legal.LEGAL_ACCEPTANCE_CANCELLATION_POLICY_CODE,
      cancellationPolicyVersion: legal.LEGAL_ACCEPTANCE_CANCELLATION_POLICY_VERSION,
      cancellationPolicyUrl: legal.LEGAL_ACCEPTANCE_CANCELLATION_POLICY_URL,
      checkbox1TextSnapshot: legal.LEGAL_ACCEPTANCE_CHECKBOX_1_TEXT_EN_APPROVED,
      checkbox2TextSnapshot: legal.LEGAL_ACCEPTANCE_CHECKBOX_2_TEXT,
      locale: 'en'
    };

    const bookingRoutes = require(path.join(SERVER_DIR, 'routes/bookingRoutes'));
    const app = express();
    app.set('trust proxy', 1);
    app.use(express.json({ limit: '1mb' }));
    app.use('/api/bookings', bookingRoutes);

    const quotePayload = {
      cabinTypeId: String(cabinType._id),
      checkIn,
      checkOut,
      adults: 2,
      children: 0,
      experienceKeys: []
    };
    const quoteRes = await request(app).post('/api/bookings/quote').send(quotePayload);
    assert.equal(quoteRes.status, 200, JSON.stringify(quoteRes.body));
    const publicQuote = quoteRes.body.data;
    assert.equal(publicQuote.totalPrice, 150);

    const legacyQuote = await bookingQuoteService.computeQuoteFromEntity(
      cabinType,
      new Date('2027-01-15T12:00:00.000Z'),
      new Date('2027-01-17T12:00:00.000Z'),
      2,
      0,
      [],
      undefined,
      undefined,
      undefined
    );
    assert.equal(legacyQuote.totalPrice, 150);

    // B1: omit client checkoutId; server issues checkoutId + recovery token.
    const prepRes = await request(app).post('/api/bookings/create-payment-intent').send({
      ...quotePayload,
      guestInfo,
      legalAcceptance,
      expectedSessionVersion: 1
    });
    assert.equal(prepRes.status, 200, JSON.stringify(prepRes.body));
    assert.equal(prepRes.body.success, true);
    assert.equal(prepRes.body.flowVersion, 'v2');
    const checkoutId = prepRes.body.checkoutId;
    const recoveryToken = prepRes.body.recoveryToken;
    assert.ok(checkoutId && recoveryToken);
    const piId = prepRes.body.canonicalPaymentIntentId;
    assert.ok(piId && piId.startsWith('pi_'));
    assert.equal(prepRes.body.stripeAmountCents, 15000);

    stripe = createStripeClient({ STRIPE_SECRET_KEY: TEST_KEY });
    const confirmed = await stripe.paymentIntents.confirm(piId, {
      payment_method: 'pm_card_visa',
      return_url: 'http://127.0.0.1/b1-stripe-test-return'
    });
    assert.equal(confirmed.status, 'succeeded');
    assert.equal(confirmed.amount, 15000);
    assert.equal(confirmed.amount_received, 15000);
    chargeId = typeof confirmed.latest_charge === 'string' ? confirmed.latest_charge : confirmed.latest_charge?.id || null;

    // Prove B1 V2 finalize never calls the legacy quote helper.
    const originalLegacy = bookingQuoteService.computeQuoteFromEntity;
    let legacyQuoteCalledDuringFinalize = false;
    bookingQuoteService.computeQuoteFromEntity = async () => {
      legacyQuoteCalledDuringFinalize = true;
      throw new Error('legacy quote must not run for B1 V2 finalize');
    };
    let bookRes;
    try {
      bookRes = await request(app).post('/api/bookings').send({
        ...quotePayload,
        checkoutId,
        paymentIntentId: piId,
        guestInfo,
        legalAcceptance,
        specialRequests: '',
        quoteDeliveryRequested: false,
        bookingReminderConsent: false,
        marketingConsent: false
      });
    } finally {
      bookingQuoteService.computeQuoteFromEntity = originalLegacy;
    }
    assert.equal(legacyQuoteCalledDuringFinalize, false);
    assert.equal(bookRes.status, 201, JSON.stringify(bookRes.body));
    assert.equal(bookRes.body.success, true);

    const booking = await Booking.findOne({ checkoutId }).lean();
    assert.ok(booking);
    const session = await CheckoutSession.findOne({ checkoutId }).lean();
    assert.ok(session);
    assert.equal(booking.totalPrice, 150);
    assert.equal(booking.stripePaidAmountCents, 15000);
    assert.equal(booking.stripePaymentIntentId, piId);
    assert.equal(session.quoteSnapshot.totalValueCents, 15000);
    assert.equal(session.paymentStatus, 'paid');
    assert.equal(session.finalizeStatus, 'finalized');
    assert.equal(await Booking.countDocuments({ checkoutId }), 1);
    assert.equal(await Booking.countDocuments({ stripePaymentIntentId: piId }), 1);
    assert.equal(await PaymentResolutionIssue.countDocuments({ paymentIntentId: piId }), 0);

    // Idempotent replay: same checkoutId/PI returns 200 and creates no second booking.
    const replayRes = await request(app).post('/api/bookings').send({
      ...quotePayload,
      checkoutId,
      paymentIntentId: piId,
      guestInfo,
      legalAcceptance
    });
    assert.equal(replayRes.status, 200, JSON.stringify(replayRes.body));
    assert.equal(replayRes.body.idempotentReplay, true);
    assert.equal(await Booking.countDocuments({ checkoutId }), 1);
    assert.equal(await Booking.countDocuments({ stripePaymentIntentId: piId }), 1);

    // Recovery endpoint capability checks.
    const noTokenStatus = await request(app).get(`/api/bookings/checkout-sessions/${checkoutId}/status`);
    assert.equal(noTokenStatus.status, 404);
    assert.equal(noTokenStatus.body.bookingId, undefined);
    const authStatus = await request(app)
      .get(`/api/bookings/checkout-sessions/${checkoutId}/status`)
      .set('X-Checkout-Recovery-Token', recoveryToken);
    assert.equal(authStatus.status, 200);
    assert.equal(authStatus.body.status, 'confirmed');
    assert.equal(authStatus.body.bookingId, undefined);
    assert.equal(authStatus.body.bookingReference, undefined);

    if (chargeId) {
      const refund = await stripe.refunds.create(
        { charge: chargeId, reason: 'requested_by_customer', metadata: { purpose: 'local_b1_test_mode_cleanup' } },
        { idempotencyKey: `local-b1-test-mode-cleanup:${piId}:v1` }
      );
      testRefund = {
        id: refund.id,
        status: refund.status,
        amount: refund.amount,
        currency: refund.currency
      };
    }

    const evidence = {
      ok: true,
      stripeMode: TEST_KEY.startsWith('sk_test_') ? 'test' : 'unknown',
      stripeApiHost: 'api.stripe.com (test key only; no live key loaded)',
      localMongo: 'MongoMemoryServer systemBinary /usr/bin/mongod',
      fixture: {
        cabinTypeSlug: cabinType.slug,
        basePricePerNight: cabinType.pricePerNight,
        activeRatePlan: { code: 'winter-cabin-stay-2026-27', version: 3, nightlyPerUnitAmount: 75 },
        stay: { checkIn, checkOut, nights: 2 }
      },
      publicQuote: { status: quoteRes.status, totalPrice: publicQuote.totalPrice },
      legacyHelperQuote: { totalPrice: legacyQuote.totalPrice },
      createPaymentIntent: {
        status: prepRes.status,
        flowVersion: prepRes.body.flowVersion,
        serverIssuedCheckoutId: /^[0-9a-f-]{36}$/i.test(checkoutId),
        recoveryTokenReturnedOnce: Boolean(recoveryToken),
        stripeAmountCents: prepRes.body.stripeAmountCents
      },
      paymentIntent: {
        id: piId,
        status: confirmed.status,
        amount: confirmed.amount,
        amountReceived: confirmed.amount_received,
        currency: confirmed.currency,
        chargeId
      },
      bookingFinalize: {
        status: bookRes.status,
        legacyQuoteCalledDuringFinalize,
        bookingId: String(booking._id),
        totalPrice: booking.totalPrice,
        stripePaidAmountCents: booking.stripePaidAmountCents,
        stripePaymentIntentId: booking.stripePaymentIntentId,
        sessionQuoteSnapshotTotalCents: session.quoteSnapshot.totalValueCents,
        sessionPaymentStatus: session.paymentStatus,
        sessionFinalizeStatus: session.finalizeStatus,
        bookingCountForCheckout: await Booking.countDocuments({ checkoutId }),
        bookingCountForPaymentIntent: await Booking.countDocuments({ stripePaymentIntentId: piId }),
        openResolutionIssues: await PaymentResolutionIssue.countDocuments({ paymentIntentId: piId })
      },
      replay: {
        status: replayRes.status,
        idempotentReplay: replayRes.body.idempotentReplay,
        bookingCountForCheckout: await Booking.countDocuments({ checkoutId })
      },
      recoveryAuth: {
        noTokenStatus: noTokenStatus.status,
        noTokenLeaksBookingId: noTokenStatus.body.bookingId !== undefined,
        authorizedStatus: authStatus.status,
        authorizedState: authStatus.body.status,
        authorizedLeaksBookingId: authStatus.body.bookingId !== undefined,
        authorizedLeaksBookingReference: authStatus.body.bookingReference !== undefined
      },
      financialInvariants: {
        chargedCents: confirmed.amount_received,
        snapshotCents: session.quoteSnapshot.totalValueCents,
        bookingPaidCents: booking.stripePaidAmountCents,
        oneBookingPerCheckout: (await Booking.countDocuments({ checkoutId })) === 1,
        oneBookingPerPaymentIntent: (await Booking.countDocuments({ stripePaymentIntentId: piId })) === 1,
        onePaymentIntentPerSession: session.canonicalPaymentIntentId === piId,
        noPaidReviewIssue: (await PaymentResolutionIssue.countDocuments({ paymentIntentId: piId })) === 0
      },
      testModeCleanupRefund: testRefund
    };
    const outPath =
      process.env.B1_STRIPE_EVIDENCE_PATH || path.join(os.tmpdir(), 'b1-real-stripe-test-mode-e2e.evidence.json');
    fs.writeFileSync(outPath, JSON.stringify(evidence, null, 2));
    console.log(JSON.stringify(evidence, null, 2));
  } finally {
    await mongoose.disconnect().catch(() => {});
    await mongo.stop().catch(() => {});
  }
}
main().catch((err) => {
  console.error(JSON.stringify({ ok: false, error: String(err?.stack || err?.message || err).replace(/sk_(?:test|live)_[A-Za-z0-9_]+/g, 'sk_[redacted]') }));
  process.exitCode = 1;
});
