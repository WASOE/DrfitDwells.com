'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const Cabin = require('../models/Cabin');
const WinterOperationsConfig = require('../models/WinterOperationsConfig');
const {
  buildPublicBookingQuote,
  buildQuoteForResolvedEntity
} = require('../services/bookingQuoteService');
const {
  resolveWinterContext,
  isWinterApplicable
} = require('../services/winter/winterConfigService');
const {
  evaluateWeatherPostponementClaim,
  evaluateOrganizerCancellationClaim
} = require('../services/cancellationPolicyService');
const {
  seedDefaultCancellationPolicies,
  seedWinterPolicyV3,
  seedWinterConfig,
  policySnapshotFixture
} = require('./testHelpers/cancellationPolicyFixture.cjs');
const {
  buildValidatedFinalizeIntent
} = require('../services/checkout/finalizeIntentService');
const {
  LEGAL_ACCEPTANCE_TERMS_VERSION,
  LEGAL_ACCEPTANCE_ACTIVITY_RISK_VERSION,
  LEGAL_ACCEPTANCE_CHECKBOX_1_TEXT,
  LEGAL_ACCEPTANCE_CHECKBOX_2_TEXT
} = require('../config/legalAcceptance');

let mongo;
let savedFlag;

function dates(start = '2026-12-15', end = '2026-12-18') {
  return { checkIn: new Date(`${start}T12:00:00Z`), checkOut: new Date(`${end}T12:00:00Z`) };
}

async function cabin(slug, propertyKind) {
  return Cabin.create({
    name: `${slug} test`,
    slug,
    description: 'Winter config test',
    capacity: 4,
    minGuests: 1,
    pricePerNight: 100,
    minNights: 1,
    imageUrl: '/uploads/cabins/winter-test.jpg',
    location: 'Test',
    propertyKind,
    isActive: true,
    transportOptions: []
  });
}

test.before(async () => {
  savedFlag = process.env.WINTER_OPERATIONS_ENABLED;
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  await seedDefaultCancellationPolicies();
});

test.after(async () => {
  if (savedFlag === undefined) delete process.env.WINTER_OPERATIONS_ENABLED;
  else process.env.WINTER_OPERATIONS_ENABLED = savedFlag;
  await mongoose.disconnect();
  await mongo.stop();
});

test.beforeEach(async () => {
  await Promise.all([
    Cabin.deleteMany({}),
    WinterOperationsConfig.deleteMany({}),
    require('../models/CancellationPolicy').deleteMany({ version: 3 })
  ]);
  delete process.env.WINTER_OPERATIONS_ENABLED;
});

test('winter flag disabled ignores an active configuration', async () => {
  await seedWinterPolicyV3({ status: 'active' });
  await seedWinterConfig({ destinationKey: 'valley' });
  const entity = await cabin('a-frame', 'valley');
  const { checkIn, checkOut } = dates();
  const quote = await buildPublicBookingQuote({
    cabinId: String(entity._id),
    checkIn: checkIn.toISOString(),
    checkOut: checkOut.toISOString(),
    adults: 2,
    children: 0
  });
  assert.equal(quote.ok, true);
  assert.equal(quote.cancellationPolicy.version, 2);
  assert.equal(quote.winterEvidence, undefined);
});

test('missing and draft configurations do not apply', async () => {
  process.env.WINTER_OPERATIONS_ENABLED = '1';
  await seedWinterPolicyV3({ status: 'active' });
  const entity = await cabin('a-frame', 'valley');
  const { checkIn, checkOut } = dates();

  let context = await resolveWinterContext({ checkIn, checkOut, entity });
  assert.equal(context.applicable, false);

  await seedWinterConfig({ destinationKey: 'valley', status: 'draft' });
  context = await resolveWinterContext({ checkIn, checkOut, entity });
  assert.equal(context.applicable, false);
});

test('seasonal overlap boundaries and exclusive end', async () => {
  process.env.WINTER_OPERATIONS_ENABLED = '1';
  const config = await seedWinterConfig({ destinationKey: 'valley' });
  const entity = { propertyKind: 'valley', slug: 'a-frame' };

  assert.equal(isWinterApplicable({ ...dates('2026-11-29', '2026-12-01'), entity, config }), false);
  assert.equal(isWinterApplicable({ ...dates('2026-12-01', '2026-12-03'), entity, config }), true);
  assert.equal(isWinterApplicable({ ...dates('2027-03-30', '2027-04-01'), entity, config }), true);
  assert.equal(isWinterApplicable({ ...dates('2027-04-01', '2027-04-03'), entity, config }), false);
});

test('all Valley accommodation types apply; The Cabin is independent', async () => {
  process.env.WINTER_OPERATIONS_ENABLED = '1';
  await seedWinterPolicyV3({ status: 'active' });
  await seedWinterConfig({ destinationKey: 'valley' });
  const valleySlugs = ['a-frame', 'lux-cabin', 'stone-house'];
  for (const slug of valleySlugs) {
    const entity = await cabin(slug, 'valley');
    const quote = await buildPublicBookingQuote({
      cabinId: String(entity._id),
      ...Object.fromEntries(Object.entries(dates()).map(([k, v]) => [k, v.toISOString()])),
      adults: 2,
      children: 0
    });
    assert.equal(quote.ok, true);
    assert.equal(quote.cancellationPolicy.version, 3);
    assert.equal(quote.winterEvidence.destinationKey, 'valley');
  }

  const cabinEntity = await cabin('the-cabin', 'cabin');
  const cabinQuote = await buildPublicBookingQuote({
    cabinId: String(cabinEntity._id),
    ...Object.fromEntries(Object.entries(dates()).map(([k, v]) => [k, v.toISOString()])),
    adults: 2,
    children: 0
  });
  assert.equal(cabinQuote.cancellationPolicy.version, 2);
  assert.equal(cabinQuote.winterEvidence, undefined);
});

test('Cabin conditions are destination-specific and never claim frozen-pipe Valley facilities', async () => {
  process.env.WINTER_OPERATIONS_ENABLED = '1';
  await seedWinterPolicyV3({ status: 'active' });
  await seedWinterConfig({ destinationKey: 'cabin' });
  const entity = await cabin('the-cabin', 'cabin');
  const quote = await buildPublicBookingQuote({
    cabinId: String(entity._id),
    ...Object.fromEntries(Object.entries(dates()).map(([k, v]) => [k, v.toISOString()])),
    adults: 2,
    children: 0
  });
  assert.equal(quote.cancellationPolicy.version, 3);
  assert.equal(quote.winterEvidence.destinationKey, 'cabin');
  assert.match(quote.winterEvidence.disclosure.en, /without running water/i);
  assert.doesNotMatch(quote.winterEvidence.disclosure.en, /Frozen pipes/i);
  assert.doesNotMatch(JSON.stringify(quote.winterEvidence.conditions), /Frozen pipes/i);
});

test('destinations can be suspended independently', async () => {
  process.env.WINTER_OPERATIONS_ENABLED = '1';
  const valley = await seedWinterConfig({ destinationKey: 'valley' });
  const cabin = await seedWinterConfig({ destinationKey: 'cabin' });
  await WinterOperationsConfig.updateOne({ _id: valley._id }, { $set: { status: 'retired' } });
  const { checkIn, checkOut } = dates();

  const valleyContext = await resolveWinterContext({
    checkIn, checkOut, entity: { propertyKind: 'valley', slug: 'a-frame' }
  });
  const cabinContext = await resolveWinterContext({
    checkIn, checkOut, entity: { propertyKind: 'cabin', slug: 'the-cabin' }
  });
  assert.equal(valleyContext.applicable, false);
  assert.equal(cabinContext.applicable, true);
  assert.equal(await WinterOperationsConfig.findById(cabin._id).then((d) => d.status), 'active');
});

test('RatePlan v2 assignment is overridden by applicable winter policy; client policy fields cannot change it', async () => {
  process.env.WINTER_OPERATIONS_ENABLED = '1';
  await seedWinterPolicyV3({ status: 'active' });
  await seedWinterConfig({ destinationKey: 'valley' });
  const entity = await cabin('a-frame', 'valley');
  const rates = {
    code: 'winter-v2-plan',
    internalName: 'Winter v2 plan',
    version: 1,
    status: 'active',
    type: 'seasonal_stay',
    currency: 'EUR',
    arrivalWindowStart: '2026-12-01',
    arrivalWindowEnd: '2027-01-31',
    minNights: 1,
    inventoryMode: 'shared',
    requiresFullPayment: true,
    cancellationPolicyCode: 'normal-stay-standard',
    cancellationPolicyVersion: 2,
    inclusions: [],
    accommodations: [{
      accommodationKey: 'a-frame',
      entityType: 'cabin',
      pricingMethod: 'nightly_per_unit',
      nightlyPerUnitAmount: 100,
      includedGuests: 2,
      additionalGuestNightlyAmount: 0
    }],
    revision: 1
  };
  const { checkIn, checkOut } = dates();
  const quote = await buildQuoteForResolvedEntity(
    { entity, checkIn, checkOut, checkInDate: checkIn, checkOutDate: checkOut, adults: 2, children: 0 },
    {
      loadActiveSeasonalRatePlans: async () => [rates],
      loadNightlyRateOverrides: async () => []
    }
  );
  assert.equal(quote.ok, true, JSON.stringify(quote));
  assert.equal(quote.cancellationPolicy.version, 3);
  assert.equal(quote.winterEvidence.policyApplied, true);
});

test('weather postponement is evaluated separately from organizer service failure', () => {
  const snapshot = {
    organizerCancellationRule: {
      allowFullRefundOrReplacement: true,
      requiresManualExecution: true,
      ordinaryWeatherNotAutomatic: true
    },
    weatherPostponementRule: {
      enabled: true,
      defaultResolution: 'alternative_dates_or_stay_credit',
      adminFeeCents: 0,
      requiresManualExecution: true,
      ordinaryWeatherAutomatic: false,
      mandatoryRightsUnaffected: true
    }
  };
  const organizer = evaluateOrganizerCancellationClaim({
    policySnapshot: snapshot,
    reasonCode: 'cannot_provide_accommodation'
  });
  const weather = evaluateWeatherPostponementClaim({ policySnapshot: snapshot });
  assert.equal(organizer.automaticOrganizerCancellation, true);
  assert.equal(weather.automaticCancellation, false);
  assert.equal(weather.automaticRefund, false);
  assert.equal(weather.defaultResolution, 'alternative_dates_or_stay_credit');
});


test('client policy fields cannot change the winter policy', async () => {
  process.env.WINTER_OPERATIONS_ENABLED = '1';
  await seedWinterPolicyV3({ status: 'active' });
  await seedWinterConfig({ destinationKey: 'valley' });
  const entity = await cabin('a-frame', 'valley');
  const { checkIn, checkOut } = dates();
  const quote = await buildPublicBookingQuote({
    cabinId: String(entity._id),
    checkIn: checkIn.toISOString(),
    checkOut: checkOut.toISOString(),
    adults: 2,
    children: 0,
    cancellationPolicyCode: 'normal-stay-standard',
    cancellationPolicyVersion: 1,
    cancellationPolicyUrl: '/fake.pdf',
    refundPercent: 100
  });
  assert.equal(quote.ok, true);
  assert.equal(quote.cancellationPolicy.version, 3);
  assert.equal(quote.cancellationPolicy.url, '/legal/cancellation-policy-2026-12-01-v3.pdf');
});

test('checkout keeps stored winter evidence when configuration is retired', async () => {
  process.env.WINTER_OPERATIONS_ENABLED = '1';
  await seedWinterPolicyV3({ status: 'active' });
  const config = await seedWinterConfig({ destinationKey: 'cabin' });
  const entity = await cabin('the-cabin', 'cabin');
  const { checkIn, checkOut } = dates();
  const quote = await buildPublicBookingQuote({
    cabinId: String(entity._id),
    checkIn: checkIn.toISOString(),
    checkOut: checkOut.toISOString(),
    adults: 2,
    children: 0
  });
  const stored = {
    cancellationPolicySnapshot: quote.cancellationPolicySnapshot,
    winterEvidence: quote.winterEvidence
  };
  await WinterOperationsConfig.updateOne({ _id: config._id }, { $set: { status: 'retired' } });
  const later = await resolveWinterContext({
    checkIn, checkOut, entity: { propertyKind: 'cabin', slug: 'the-cabin' }
  });
  assert.equal(later.applicable, false);
  assert.equal(stored.cancellationPolicySnapshot.version, 3);
  assert.equal(stored.winterEvidence.destinationKey, 'cabin');
  assert.equal(stored.winterEvidence.disclosure.en.includes('without running water'), true);
});

test('winter legal acceptance rejects a mismatched policy URL', () => {
  const snapshot = policySnapshotFixture('normal-stay-standard', 2);
  const body = {
    guestInfo: {
      firstName: 'Winter',
      lastName: 'Guest',
      email: 'winter@example.com',
      phone: '+359811111111'
    },
    legalAcceptance: {
      acceptedTermsAndCancellation: true,
      acceptedActivityRisk: true,
      termsVersion: LEGAL_ACCEPTANCE_TERMS_VERSION,
      activityRiskVersion: LEGAL_ACCEPTANCE_ACTIVITY_RISK_VERSION,
      cancellationPolicyCode: 'normal-stay-standard',
      cancellationPolicyVersion: 2,
      cancellationPolicyUrl: '/wrong-policy.pdf',
      checkbox1TextSnapshot: LEGAL_ACCEPTANCE_CHECKBOX_1_TEXT,
      checkbox2TextSnapshot: LEGAL_ACCEPTANCE_CHECKBOX_2_TEXT
    },
    experienceKeys: []
  };
  assert.throws(
    () => buildValidatedFinalizeIntent({
      body,
      requestMeta: {},
      capturedAt: new Date(),
      quoteSnapshot: {
        experienceKeys: [],
        cancellationPolicySnapshot: snapshot
      }
    }),
    /cancellation policy mismatch/
  );
});

test('fixed packages preserve their commercial policy and attach winter evidence separately', async () => {
  process.env.WINTER_OPERATIONS_ENABLED = '1';
  await seedWinterPolicyV3({ status: 'active' });
  await seedWinterConfig({ destinationKey: 'valley' });
  const entity = await cabin('a-frame', 'valley');
  const plan = {
    code: 'winter-fixed-test',
    internalName: 'Winter fixed test',
    version: 1,
    status: 'active',
    type: 'fixed_package',
    currency: 'EUR',
    arrivalWindowStart: null,
    arrivalWindowEnd: null,
    bookingWindowStart: null,
    bookingWindowEnd: null,
    packageArrivalDate: '2026-12-15',
    packageDepartureDate: '2026-12-18',
    minNights: 3,
    inventoryMode: 'exclusive',
    requiresFullPayment: true,
    cancellationPolicyCode: 'normal-stay-standard',
    cancellationPolicyVersion: 2,
    inclusions: ['Firewood'],
    accommodations: [{
      accommodationKey: 'a-frame',
      entityType: 'cabin',
      pricingMethod: 'fixed_per_unit',
      nightlyPerUnitAmount: null,
      includedGuests: null,
      additionalGuestNightlyAmount: null,
      fixedPerUnitAmount: 500,
      adultPackageAmount: null,
      childPackageAmount: null,
      infantPackageAmount: null
    }],
    revision: 1
  };
  const { buildFixedPackageQuote } = require('../services/bookingQuoteService');
  const quote = await buildFixedPackageQuote({
    code: plan.code,
    version: plan.version,
    accommodationKey: 'a-frame',
    checkIn: '2026-12-15',
    checkOut: '2026-12-18',
    participants: [{ fullName: 'Adult One', dateOfBirth: '1990-01-01' }],
    entity
  }, {
    loadRatePlanByCodeVersion: async () => plan,
    listInventoryResources: async () => [entity],
    isResourceConflicted: async () => false,
    loadExclusiveFixedPackages: async () => [plan]
  });
  assert.equal(quote.ok, true, JSON.stringify(quote));
  assert.equal(quote.cancellationPolicy.version, 2);
  assert.equal(quote.winterEvidence.policyApplied, false);
  assert.equal(quote.winterEvidence.commercialPolicyVersion, 2);
  assert.equal(quote.winterEvidence.destinationKey, 'valley');
});
