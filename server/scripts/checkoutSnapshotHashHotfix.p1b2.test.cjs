'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const Attempt = require('../models/CheckoutResourceAttempt');
const Booking = require('../models/Booking');
const Session = require('../models/CheckoutSession');
const Hold = require('../models/AccommodationCheckoutLease');
const Unit = require('../models/Unit');
const Cabin = require('../models/Cabin');
const CabinType = require('../models/CabinType');
const UnitNight = require('../models/UnitNightClaim');
const CabinNight = require('../models/CabinNightClaim');
const FacilityReservation = require('../models/FacilityReservation');
const {
  LEGAL_ACCEPTANCE_TERMS_VERSION,
  LEGAL_ACCEPTANCE_ACTIVITY_RISK_VERSION,
  LEGAL_ACCEPTANCE_CHECKBOX_1_TEXT,
  LEGAL_ACCEPTANCE_CHECKBOX_2_TEXT
} = require('../config/legalAcceptance');
const crypto = require('node:crypto');
const {
  buildQuoteSnapshot,
  buildQuoteSnapshotHashPayload,
  hashQuoteSnapshot
} = require('../services/checkout/checkoutSessionSnapshot');
const {
  createCheckoutSession,
  normalizeCheckoutSessionInput
} = require('../services/checkout/checkoutSessionService');
const {
  ensureCanonicalPaymentIntent
} = require('../services/checkout/checkoutCanonicalPaymentIntentService');
const {
  ensureCheckoutResourceAttemptIndexesForTests
} = require('../services/checkout/checkoutResourceAttemptFenceService');
const {
  ensureResourceLeaseIndexesForTests
} = require('../services/checkout/checkoutResourceLeaseService');
const {
  ensureLeaseIndexesForTests
} = require('../services/checkout/accommodationCheckoutHoldService');
const unitClaims = require('../services/inventory/unitNightClaimService');
const cabinClaims = require('../services/inventory/cabinNightClaimService');
const {
  ensureVoucherLedgerIndexesForTests
} = require('../services/giftVouchers/giftVoucherLedgerService');
const {
  ensureFacilityReservationUniqueIndexForTests
} = require('../services/facilityBookingService');
const {
  resolveCancellationPolicyDocument
} = require('../services/cancellationPolicyDocumentResolver');
const express = require('express');
const request = require('supertest');
const bookingRoutes = require('../routes/bookingRoutes');
const bookingQuoteService = require('../services/bookingQuoteService');

const CHECK_IN = '2099-12-10';
const CHECK_OUT = '2099-12-12';
const REVIEWED_AT = '2026-12-08T12:04:13.397Z';

let mongod;
let cabinType;
let cabin;
let unit;

function fakeStripe() {
  const store = new Map();
  const byKey = new Map();
  let seq = 0;
  const stripe = {
    paymentIntents: {
      async create(payload, options = {}) {
        const key = options.idempotencyKey || `k${seq}`;
        if (byKey.has(key)) return { ...byKey.get(key) };
        seq += 1;
        const id = `pi_hotfix_${seq}`;
        const pi = {
          ...payload,
          id,
          status: 'requires_payment_method',
          amount_received: 0,
          client_secret: `${id}_secret`,
          created: Math.floor(Date.now() / 1000)
        };
        store.set(id, pi);
        byKey.set(key, pi);
        return { ...pi };
      },
      async retrieve(id) {
        return store.has(id) ? { ...store.get(id) } : null;
      },
      async cancel(id) {
        const pi = store.get(id);
        pi.status = 'canceled';
        return { ...pi };
      },
      async update(id, { metadata } = {}) {
        const pi = store.get(id);
        pi.metadata = { ...pi.metadata, ...metadata };
        return { ...pi };
      }
    }
  };
  return { stripe, store };
}

function policySnapshot() {
  return {
    code: 'normal-stay-standard',
    version: 3,
    policyType: 'normal_stay',
    correctionWindowHours: 0,
    correctionWindowMinDaysBeforeArrival: 0,
    refundTiers: [
      { minDaysBeforeArrival: 0, maxDaysBeforeArrival: 13, refundPercent: 0 },
      { minDaysBeforeArrival: 14, maxDaysBeforeArrival: 29, refundPercent: 50 },
      { minDaysBeforeArrival: 30, maxDaysBeforeArrival: null, refundPercent: 100 }
    ],
    cashRefundAdminFeeCents: 1500,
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
    legalReviewStatus: 'approved',
    legalApprovalMetadata: {
      // Date is the production trigger: stableSortKeys must not reduce it to {}.
      reviewedAt: new Date(REVIEWED_AT),
      reviewedBy: 'Drift & Dwells owner',
      notes: 'hotfix fixture'
    },
    winterConditions: {
      shared: { intro: 'Winter conditions' },
      emptyBranch: {}
    },
    weatherPostponementRule: {
      enabled: true,
      defaultResolution: 'alternative_dates_or_stay_credit',
      adminFeeCents: 0,
      requiresManualExecution: true
    }
  };
}

function requestFixture({ email = 'hotfix@example.com' } = {}) {
  return {
    input: {
      cabinTypeId: String(cabinType._id),
      checkIn: CHECK_IN,
      checkOut: CHECK_OUT,
      adults: 2,
      children: 0,
      guestInfo: { firstName: 'Hotfix', lastName: 'Guest', email, phone: '+359888000111' },
      legalAcceptance: {
        acceptedTermsAndCancellation: true,
        acceptedActivityRisk: true,
        termsVersion: LEGAL_ACCEPTANCE_TERMS_VERSION,
        activityRiskVersion: LEGAL_ACCEPTANCE_ACTIVITY_RISK_VERSION,
        cancellationPolicyCode: 'normal-stay-standard',
        cancellationPolicyVersion: 3,
        cancellationPolicyUrl: resolveCancellationPolicyDocument('normal-stay-standard', 3).url,
        checkbox1TextSnapshot: LEGAL_ACCEPTANCE_CHECKBOX_1_TEXT,
        checkbox2TextSnapshot: LEGAL_ACCEPTANCE_CHECKBOX_2_TEXT,
        locale: 'en'
      }
    },
    quote: {
      entityType: 'cabinType',
      entity: cabinType,
      checkInDate: new Date(`${CHECK_IN}T12:00:00Z`),
      checkOutDate: new Date(`${CHECK_OUT}T12:00:00Z`),
      subtotalPrice: 200,
      discountAmount: 0,
      totalPrice: 200,
      voucherAppliedCents: 0,
      remainingDueCents: 20000,
      fullVoucherCoverage: false,
      ratePlan: {
        code: 'winter-cabin-stay-2026-27',
        version: 3,
        type: 'seasonal_stay',
        currency: 'EUR'
      },
      cancellationPolicySnapshot: policySnapshot(),
      winterEvidence: {
        applicable: true,
        keep: 'value',
        emptyBranch: {},
        list: [{}, 'value']
      }
    }
  };
}

test.before(async () => {
  mongod = await MongoMemoryServer.create({ binary: { systemBinary: '/usr/bin/mongod' } });
  await mongoose.connect(mongod.getUri());
  await Promise.all([
    ensureCheckoutResourceAttemptIndexesForTests(),
    ensureResourceLeaseIndexesForTests(),
    ensureLeaseIndexesForTests(),
    ensureVoucherLedgerIndexesForTests(),
    ensureFacilityReservationUniqueIndexForTests(),
    unitClaims.ensureAuthoritativeUniqueIndexForTests(),
    unitClaims.ensureCheckoutLookupIndexesForTests(),
    cabinClaims.ensureAuthoritativeUniqueIndexForTests(),
    cabinClaims.ensureCheckoutLookupIndexesForTests()
  ]);
  await Attempt.collection.createIndex(
    Attempt.COMMERCIAL_STAY_LIVE_INDEX_SPEC.keys,
    Attempt.COMMERCIAL_STAY_LIVE_INDEX_SPEC.options
  );
  cabinType = await CabinType.create({
    name: 'Hotfix A-frame',
    slug: 'hotfix-a-frame',
    description: 'hotfix',
    capacity: 2,
    pricePerNight: 100,
    minNights: 1,
    imageUrl: 'https://example.com/a.jpg',
    location: 'Bulgaria',
    propertyKind: 'valley'
  });
  cabin = await Cabin.create({
    name: 'Hotfix parent',
    slug: 'hotfix-parent',
    description: 'hotfix parent',
    capacity: 2,
    pricePerNight: 100,
    minNights: 1,
    imageUrl: 'https://example.com/a.jpg',
    location: 'Bulgaria',
    propertyKind: 'valley',
    isActive: true,
    salesStatus: 'ready',
    cabinTypeId: cabinType._id
  });
  unit = await Unit.create({
    cabinTypeId: cabinType._id,
    unitNumber: 'HF-01',
    isActive: true,
    salesStatus: 'ready'
  });
});

test.after(async () => {
  await mongoose.disconnect();
  await mongod?.stop();
});

test.beforeEach(async () => {
  await Promise.all(
    [Attempt, Booking, Session, Hold, UnitNight, CabinNight, FacilityReservation].map((model) =>
      model.deleteMany({})
    )
  );
});

test('canonical hash normalizes Dates, drops empty properties and preserves array empties', () => {
  const base = buildQuoteSnapshot({
    normalizedInput: normalizeCheckoutSessionInput(requestFixture().input),
    quote: requestFixture().quote
  });
  const withDate = hashQuoteSnapshot({
    ...base,
    cancellationPolicySnapshot: {
      ...base.cancellationPolicySnapshot,
      legalApprovalMetadata: {
        ...base.cancellationPolicySnapshot.legalApprovalMetadata,
        reviewedAt: new Date(REVIEWED_AT)
      }
    }
  });
  const withIso = hashQuoteSnapshot(base);
  assert.equal(withDate, withIso);
  assert.equal(
    base.cancellationPolicySnapshot.legalApprovalMetadata.reviewedAt,
    REVIEWED_AT
  );
  assert.equal(
    Object.prototype.hasOwnProperty.call(
      base.cancellationPolicySnapshot.winterConditions,
      'emptyBranch'
    ),
    false
  );
  assert.deepEqual(base.winterEvidence.list, [{}, 'value']);
  assert.equal(
    Object.prototype.hasOwnProperty.call(base.winterEvidence, 'emptyBranch'),
    false
  );
});

test('existing plain snapshots keep their legacy canonical hash', () => {
  const fixture = requestFixture();
  const base = buildQuoteSnapshot({
    normalizedInput: normalizeCheckoutSessionInput(fixture.input),
    quote: fixture.quote
  });
  const legacyStable = (value) => {
    if (value === null || typeof value !== 'object') return value;
    if (Array.isArray(value)) return value.map(legacyStable);
    const sorted = {};
    for (const key of Object.keys(value).sort()) sorted[key] = legacyStable(value[key]);
    return sorted;
  };
  const legacyHash = crypto
    .createHash('sha256')
    .update(JSON.stringify(legacyStable(buildQuoteSnapshotHashPayload(base))), 'utf8')
    .digest('hex');
  assert.equal(hashQuoteSnapshot(base), legacyHash);
});

test('persisted quoteSnapshot hash survives a real MongoDB round-trip', async () => {
  const fixture = requestFixture();
  const { session } = await createCheckoutSession(fixture);
  const stored = await Session.findOne({ checkoutId: session.checkoutId }).lean();

  assert.equal(
    stored.quoteSnapshot.cancellationPolicySnapshot.legalApprovalMetadata.reviewedAt,
    REVIEWED_AT
  );
  assert.equal(
    typeof stored.quoteSnapshot.cancellationPolicySnapshot.legalApprovalMetadata.reviewedAt,
    'string'
  );
  assert.equal(
    Object.prototype.hasOwnProperty.call(
      stored.quoteSnapshot.cancellationPolicySnapshot.winterConditions,
      'emptyBranch'
    ),
    false
  );
  assert.deepEqual(stored.quoteSnapshot.winterEvidence.list, [{}, 'value']);
  assert.equal(
    Object.prototype.hasOwnProperty.call(stored.quoteSnapshot.winterEvidence, 'emptyBranch'),
    false
  );
  assert.equal(hashQuoteSnapshot(stored.quoteSnapshot), stored.quoteSnapshotHash);
});

test('gate-on payment preparation succeeds with a Date-bearing policy', async () => {
  const payment = fakeStripe();
  const fixture = requestFixture();
  const { session } = await createCheckoutSession(fixture);

  const dto = await ensureCanonicalPaymentIntent({
    checkoutId: session.checkoutId,
    input: fixture.input,
    quote: fixture.quote,
    stripe: payment.stripe,
    resourceLeaseGateEnabled: true,
    clock: () => new Date()
  });

  assert.ok(dto.clientSecret);
  assert.ok(dto.canonicalPaymentIntentId);
  assert.equal(payment.store.size, 1);

  const stored = await Session.findOne({ checkoutId: session.checkoutId }).lean();
  assert.equal(stored.resourceLease.status, 'active');
  assert.equal(stored.canonicalPaymentIntentId, dto.canonicalPaymentIntentId);
  assert.equal(hashQuoteSnapshot(stored.quoteSnapshot), stored.quoteSnapshotHash);
  assert.equal(await Attempt.countDocuments({ checkoutId: session.checkoutId, isLive: true }), 1);
});

test('a legacy mismatched unpaid session heals through the gate-on refresh', async () => {
  const payment = fakeStripe();
  const fixture = requestFixture({ email: 'legacy-heal@example.com' });
  const created = await createCheckoutSession(fixture);

  const legacy = await Session.findOne({ checkoutId: created.session.checkoutId }).lean();
  const legacySnapshot = JSON.parse(JSON.stringify(legacy.quoteSnapshot));
  delete legacySnapshot.cancellationPolicySnapshot.legalApprovalMetadata.reviewedAt;
  await Session.updateOne(
    { checkoutId: created.session.checkoutId },
    {
      $set: {
        quoteSnapshot: legacySnapshot,
        quoteSnapshotHash: 'f'.repeat(64)
      },
      $inc: { sessionVersion: 1 }
    }
  );

  const dto = await ensureCanonicalPaymentIntent({
    checkoutId: created.session.checkoutId,
    input: fixture.input,
    quote: fixture.quote,
    stripe: payment.stripe,
    resourceLeaseGateEnabled: true,
    clock: () => new Date()
  });

  assert.ok(dto.canonicalPaymentIntentId);
  const healed = await Session.findOne({ checkoutId: created.session.checkoutId }).lean();
  assert.equal(hashQuoteSnapshot(healed.quoteSnapshot), healed.quoteSnapshotHash);
  assert.equal(healed.canonicalPaymentIntentId, dto.canonicalPaymentIntentId);
  assert.equal(healed.resourceLease.status, 'active');
});

test('public HTTP checkout route completes gate-on prep and persists a stable hash', async (t) => {
  const previousV2 = process.env.CHECKOUT_SESSION_V2;
  const previousLease = process.env.CHECKOUT_RESOURCE_LEASE_ENABLED;
  process.env.CHECKOUT_SESSION_V2 = '1';
  process.env.CHECKOUT_RESOURCE_LEASE_ENABLED = '1';

  const fixture = requestFixture({ email: 'http-route@example.com' });
  t.mock.method(bookingQuoteService, 'buildPublicBookingQuote', async () => ({
    ok: true,
    ...fixture.quote
  }));
  const payment = fakeStripe();
  bookingRoutes.__setStripeClientForTesting(payment.stripe);
  const app = express();
  app.use(express.json());
  app.use('/api/bookings', bookingRoutes);

  try {
    const response = await request(app)
      .post('/api/bookings/create-payment-intent')
      .set('X-Forwarded-For', '10.90.0.1')
      .send(fixture.input);

    assert.equal(response.status, 200, JSON.stringify(response.body));
    assert.ok(response.body.clientSecret);
    assert.ok(response.body.checkoutId);

    const stored = await Session.findOne({ checkoutId: response.body.checkoutId }).lean();
    assert.equal(hashQuoteSnapshot(stored.quoteSnapshot), stored.quoteSnapshotHash);
    assert.equal(stored.resourceLease.status, 'active');
    assert.equal(payment.store.size, 1);
  } finally {
    bookingRoutes.__resetStripeClientForTesting();
    if (previousV2 === undefined) delete process.env.CHECKOUT_SESSION_V2;
    else process.env.CHECKOUT_SESSION_V2 = previousV2;
    if (previousLease === undefined) delete process.env.CHECKOUT_RESOURCE_LEASE_ENABLED;
    else process.env.CHECKOUT_RESOURCE_LEASE_ENABLED = previousLease;
  }
});
