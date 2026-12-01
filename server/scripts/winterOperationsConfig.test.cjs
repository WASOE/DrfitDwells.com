'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const Cabin = require('../models/Cabin');
const WinterOperationsConfig = require('../models/WinterOperationsConfig');
const AvailabilityBlock = require('../models/AvailabilityBlock');
const {
  buildPublicBookingQuote,
  buildQuoteForResolvedEntity
} = require('../services/bookingQuoteService');
const {
  resolveWinterContext,
  isWinterApplicable,
  loadActiveWinterConfig,
  CANONICAL_HOSTING_AVAILABILITY,
  WinterConfigIntegrityError
} = require('../services/winter/winterConfigService');
const {
  validateWinterConfigForActivation,
  activateWinterConfig,
  WinterConfigActivationError
} = require('../services/winter/winterConfigActivationService');
const {
  resolveCancellationPolicyDocument,
  resolveCancellationPolicyDocumentFromSnapshot
} = require('../services/cancellationPolicyDocumentResolver');
const {
  evaluateWeatherPostponementClaim,
  evaluateOrganizerCancellationClaim,
  buildCancellationPolicySnapshot
} = require('../services/cancellationPolicyService');
const { isSingleCabinGuestStayAvailable } = require('../services/publicAvailabilityService');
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
  buildWinterPolicyV3Document
} = require('../services/winter/winterPolicyContent');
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

function approvedConfigOverrides() {
  return {
    legalApprovalMetadata: {
      reviewedAt: new Date('2026-11-20T00:00:00Z'),
      reviewedBy: 'legal@driftdwells.test',
      notes: null
    }
  };
}

test.before(async () => {
  savedFlag = process.env.WINTER_OPERATIONS_ENABLED;
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  await seedDefaultCancellationPolicies();
  await WinterOperationsConfig.syncIndexes();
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
    AvailabilityBlock.deleteMany({}),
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

test('retiring winter terms per destination never suspends canonical hosting availability', async () => {
  process.env.WINTER_OPERATIONS_ENABLED = '1';
  const valley = await seedWinterConfig({ destinationKey: 'valley' });
  const valleyEntity = await cabin('a-frame', 'valley');
  const { checkIn, checkOut } = dates();

  assert.equal(await isSingleCabinGuestStayAvailable(valleyEntity, checkIn, checkOut), true);

  await WinterOperationsConfig.updateOne({ _id: valley._id }, { $set: { status: 'retired' } });

  const context = await resolveWinterContext({
    checkIn,
    checkOut,
    entity: { propertyKind: 'valley', slug: 'a-frame' }
  });
  assert.equal(context.applicable, false);
  assert.equal(context.reason, 'no_active_config');

  // Seasonal retirement must not touch the canonical availability system.
  const reloaded = await Cabin.findById(valleyEntity._id).lean();
  assert.equal(reloaded.isActive, true);
  assert.equal(await AvailabilityBlock.countDocuments({ cabinId: valleyEntity._id }), 0);
  assert.equal(await isSingleCabinGuestStayAvailable(valleyEntity, checkIn, checkOut), true);
  assert.equal(CANONICAL_HOSTING_AVAILABILITY.owner, 'canonical-availability');
});

test('multiple active configurations raise a typed integrity error instead of choosing the newest', async () => {
  process.env.WINTER_OPERATIONS_ENABLED = '1';
  const fakeModel = {
    find: () => ({
      lean: async () => [
        { _id: 'a', destinationKey: 'valley', status: 'active', version: 1 },
        { _id: 'b', destinationKey: 'valley', status: 'active', version: 2 }
      ]
    })
  };
  await assert.rejects(
    () => loadActiveWinterConfig({ destinationKey: 'valley', Model: fakeModel }),
    (err) => err instanceof WinterConfigIntegrityError && err.code === 'MULTIPLE_ACTIVE_WINTER_CONFIGS'
  );
  // The typed failure must propagate from resolveWinterContext, never be
  // downgraded to applicable:false.
  await assert.rejects(
    () => resolveWinterContext({
      checkIn: dates().checkIn,
      checkOut: dates().checkOut,
      entity: { propertyKind: 'valley', slug: 'a-frame' },
      Model: fakeModel
    }),
    (err) => err instanceof WinterConfigIntegrityError && err.code === 'MULTIPLE_ACTIVE_WINTER_CONFIGS'
  );
});

test('runtime legal integrity: active config without legal approval fails the quote closed', async () => {
  process.env.WINTER_OPERATIONS_ENABLED = '1';
  await seedWinterPolicyV3({ status: 'active' });
  const entity = await cabin('a-frame', 'valley');
  const { checkIn, checkOut } = dates();
  // Active config present but not legally approved (and no approval metadata).
  await seedWinterConfig({
    destinationKey: 'valley',
    status: 'active',
    overrides: { legalReviewStatus: 'pending', legalApprovalMetadata: { reviewedAt: null, reviewedBy: null, notes: null } }
  });
  const quote = await buildPublicBookingQuote({
    cabinId: String(entity._id),
    checkIn: checkIn.toISOString(),
    checkOut: checkOut.toISOString(),
    adults: 2,
    children: 0
  });
  assert.equal(quote.ok, false);
  assert.equal(quote.status, 503);
  assert.equal(quote.code, 'WINTER_CONFIG_INTEGRITY');
});

test('runtime legal integrity: referenced policy without legal approval fails the quote closed', async () => {
  process.env.WINTER_OPERATIONS_ENABLED = '1';
  // Winter policy active but not legally approved.
  await seedWinterPolicyV3({ status: 'active', legalReviewStatus: 'pending' });
  await seedWinterConfig({ destinationKey: 'valley', status: 'active' });
  const entity = await cabin('a-frame', 'valley');
  const { checkIn, checkOut } = dates();
  const quote = await buildPublicBookingQuote({
    cabinId: String(entity._id),
    checkIn: checkIn.toISOString(),
    checkOut: checkOut.toISOString(),
    adults: 2,
    children: 0
  });
  assert.equal(quote.ok, false);
  assert.equal(quote.status, 503);
  assert.equal(quote.code, 'WINTER_CONFIG_INTEGRITY');
});

test('policy document resolver is the single source for v1, v2 and v3', () => {
  assert.equal(resolveCancellationPolicyDocument('normal-stay-standard', 1).url, '/legal/cancellation-policy-2026-04-19-v1.pdf');
  assert.equal(resolveCancellationPolicyDocument('normal-stay-standard', 2).url, '/legal/cancellation-policy-2026-10-12-v2.pdf');
  assert.equal(resolveCancellationPolicyDocument('normal-stay-standard', 3).url, '/legal/cancellation-policy-2026-12-01-v3.pdf');
  assert.throws(
    () => resolveCancellationPolicyDocument('normal-stay-standard', 99),
    (err) => err.code === 'POLICY_DOCUMENT_UNPUBLISHED'
  );
  const v3 = buildCancellationPolicySnapshot(buildWinterPolicyV3Document());
  const resolved = resolveCancellationPolicyDocumentFromSnapshot(v3);
  assert.equal(resolved.url, '/legal/cancellation-policy-2026-12-01-v3.pdf');
});

test('canonical document registry covers every currently applicable commercial policy', async () => {
  await seedWinterPolicyV3({ status: 'active' });
  const policies = await require('../models/CancellationPolicy').find({ status: 'active' }).lean();
  assert.ok(policies.length >= 3);
  for (const policy of policies) {
    const resolved = resolveCancellationPolicyDocument(policy.code, policy.version);
    assert.equal(resolved.code, String(policy.code).toLowerCase());
    assert.equal(resolved.version, Number(policy.version));
    assert.ok(resolved.url.startsWith('/legal/'), `missing public document for ${policy.code}@v${policy.version}`);
  }
});

test('finalize intent accepts complete v1, v2 and v3 checkout policies', () => {
  const v3Snapshot = buildCancellationPolicySnapshot(buildWinterPolicyV3Document());
  const cases = [
    { snapshot: policySnapshotFixture('normal-stay-standard', 1), version: 1 },
    { snapshot: policySnapshotFixture('normal-stay-standard', 2), version: 2 },
    { snapshot: v3Snapshot, version: 3 }
  ];
  for (const { snapshot, version } of cases) {
    const doc = resolveCancellationPolicyDocumentFromSnapshot(snapshot);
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
        cancellationPolicyCode: doc.code,
        cancellationPolicyVersion: version,
        cancellationPolicyUrl: doc.url,
        checkbox1TextSnapshot: LEGAL_ACCEPTANCE_CHECKBOX_1_TEXT,
        checkbox2TextSnapshot: LEGAL_ACCEPTANCE_CHECKBOX_2_TEXT
      },
      experienceKeys: []
    };
    const result = buildValidatedFinalizeIntent({
      body,
      requestMeta: {},
      capturedAt: new Date(),
      quoteSnapshot: { experienceKeys: [], cancellationPolicySnapshot: snapshot }
    });
    assert.equal(result.legalAcceptance.cancellationPolicyVersion, version);
    assert.equal(result.legalAcceptance.cancellationPolicyUrl, doc.url);
  }

  const v2 = policySnapshotFixture('normal-stay-standard', 2);
  assert.throws(
    () => buildValidatedFinalizeIntent({
      body: {
        guestInfo: { firstName: 'A', lastName: 'B', email: 'a@b.com', phone: '+359811111111' },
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
      },
      requestMeta: {},
      capturedAt: new Date(),
      quoteSnapshot: { experienceKeys: [], cancellationPolicySnapshot: v2 }
    }),
    /cancellation policy mismatch/
  );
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

test('activation validation rejects invalid dates, scope, disclosure, policy and index', async () => {
  await seedWinterPolicyV3({ status: 'active' });
  const base = await seedWinterConfig({ destinationKey: 'valley', status: 'draft', overrides: approvedConfigOverrides() });
  const valid = base.toObject();
  assert.equal((await validateWinterConfigForActivation(valid)).ok, true);

  const badDates = { ...valid, startsOn: '2026-12-01', endsOn: '2026-12-01' };
  assert.match((await validateWinterConfigForActivation(badDates)).errors.join(';'), /precede/);
  const badSofia = { ...valid, startsOn: '2026-02-30' };
  assert.match((await validateWinterConfigForActivation(badSofia)).errors.join(';'), /Sofia calendar date/);

  const badScope = { ...valid, accommodationKeys: [] };
  assert.match((await validateWinterConfigForActivation(badScope)).errors.join(';'), /must not be empty/);
  const dupScope = { ...valid, accommodationKeys: ['a-frame', 'A-FRAME'] };
  assert.match((await validateWinterConfigForActivation(dupScope)).errors.join(';'), /duplicate/);
  const kindMismatch = { ...valid, propertyKind: 'cabin' };
  assert.match((await validateWinterConfigForActivation(kindMismatch)).errors.join(';'), /propertyKind must match/);

  const badDisclosure = { ...valid, disclosure: { en: 'short', bg: valid.disclosure.bg } };
  assert.match((await validateWinterConfigForActivation(badDisclosure)).errors.join(';'), /disclosure\.en/);

  const noLegal = { ...valid, legalApprovalMetadata: { reviewedAt: null, reviewedBy: null } };
  assert.match((await validateWinterConfigForActivation(noLegal)).errors.join(';'), /reviewedAt/);

  const missingPolicy = { ...valid, policyVersion: 99 };
  assert.match((await validateWinterConfigForActivation(missingPolicy)).errors.join(';'), /does not exist|not found/);

  const fakeModel = { collection: { indexes: async () => [] } };
  const indexErrors = (await validateWinterConfigForActivation(valid, { Model: fakeModel })).errors.join(';');
  assert.match(indexErrors, /index/);
});

test('activation refuses a non-atomic swap and leaves the active configuration untouched on failure', async () => {
  await seedWinterPolicyV3({ status: 'active' });
  const v1 = await seedWinterConfig({ destinationKey: 'cabin', status: 'active', version: 1, overrides: approvedConfigOverrides() });
  const v2 = await seedWinterConfig({ destinationKey: 'cabin', status: 'draft', version: 2, overrides: approvedConfigOverrides() });

  // Plain (non-replica-set) Mongo cannot guarantee an atomic swap, so activation
  // must refuse rather than drop winter protection for even a moment.
  await assert.rejects(
    () => activateWinterConfig({ destinationKey: 'cabin', version: 2 }),
    (err) => err instanceof WinterConfigActivationError && err.code === 'ACTIVATION_REQUIRES_TRANSACTION'
  );
  assert.equal((await WinterOperationsConfig.findById(v1._id).lean()).status, 'active');
  assert.equal((await WinterOperationsConfig.findById(v2._id).lean()).status, 'draft');

  // An invalid replacement fails validation and leaves the active one untouched.
  const v3 = await seedWinterConfig({
    destinationKey: 'cabin',
    status: 'draft',
    version: 3,
    overrides: { ...approvedConfigOverrides(), startsOn: '2026-12-01', endsOn: '2026-12-01' }
  });
  await assert.rejects(
    () => activateWinterConfig({ destinationKey: 'cabin', version: 3 }),
    (err) => err instanceof WinterConfigActivationError && err.code === 'CONFIG_INVALID'
  );
  assert.equal((await WinterOperationsConfig.findById(v1._id).lean()).status, 'active');
  assert.equal((await WinterOperationsConfig.findById(v3._id).lean()).status, 'draft');
  const actives = await WinterOperationsConfig.find({ destinationKey: 'cabin', status: 'active' }).lean();
  assert.equal(actives.length, 1);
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

test('fixed packages preserve commercial terms and attach both winter documents', async () => {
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
  // Commercial cancellation terms are preserved.
  assert.equal(quote.cancellationPolicy.version, 2);
  assert.equal(quote.cancellationPolicy.url, '/legal/cancellation-policy-2026-10-12-v2.pdf');
  // Winter evidence identifies both contractual documents without replacing the commercial one.
  assert.equal(quote.winterEvidence.policyApplied, false);
  assert.equal(quote.winterEvidence.commercialPolicyVersion, 2);
  assert.equal(quote.winterEvidence.commercialPolicyUrl, '/legal/cancellation-policy-2026-10-12-v2.pdf');
  assert.equal(quote.winterEvidence.documentUrl, '/legal/cancellation-policy-2026-12-01-v3.pdf');
  assert.equal(quote.winterEvidence.destinationKey, 'valley');
  // Weather postponement can be evaluated from winter evidence alone.
  const weather = evaluateWeatherPostponementClaim({ winterEvidence: quote.winterEvidence });
  assert.equal(weather.available, true);
  assert.equal(weather.automaticRefund, false);
  assert.equal(weather.defaultResolution, 'alternative_dates_or_stay_credit');
});
