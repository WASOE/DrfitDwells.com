'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const Cabin = require('../models/Cabin');
const CancellationPolicy = require('../models/CancellationPolicy');
const {
  applyCancellationPolicyToQuote,
  resolveQuoteCancellationPolicyIdentity,
  CancellationPolicyError
} = require('../services/cancellationPolicyService');
const { buildPublicBookingQuote } = require('../services/bookingQuoteService');
const {
  sanitizeCancellationPolicySnapshotForCheckout,
  hashQuoteSnapshot
} = require('../services/checkout/checkoutSessionSnapshot');
const {
  assertAcceptedPolicyMatchesQuote
} = require('../services/checkout/finalizeIntentService');
const {
  resolveCancellationPolicyEvidence
} = require('../services/cancellationPolicyEvidenceService');
const {
  buildResourceFinalizationSnapshot
} = require('../services/checkout/executeBookingFinalizeWork');
const {
  seedCancellationPolicy,
  seedDefaultCancellationPolicies
} = require('./testHelpers/cancellationPolicyFixture.cjs');

let mongo;
let cabin;

function daysFromNow(days) {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return d;
}

test.before(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  await seedDefaultCancellationPolicies();
  await seedCancellationPolicy({ version: 3, status: 'draft' });
  cabin = await Cabin.create({
    name: 'Policy Snapshot Cabin',
    slug: 'policy-snapshot-cabin',
    description: 'Snapshot test',
    capacity: 4,
    minGuests: 1,
    pricePerNight: 180,
    minNights: 1,
    imageUrl: '/uploads/cabins/test.jpg',
    location: 'Bansko',
    isActive: true,
    transportOptions: []
  });
});

test.after(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

test('explicit v1 and v2 identities resolve independently while both are active', async () => {
  const v1 = await applyCancellationPolicyToQuote(
    { totalPrice: 100 },
    { cancellationPolicyCode: 'normal-stay-standard', cancellationPolicyVersion: 1 }
  );
  const v2 = await applyCancellationPolicyToQuote(
    { totalPrice: 100 },
    { cancellationPolicyCode: 'normal-stay-standard', cancellationPolicyVersion: 2 }
  );
  assert.equal(v1.cancellationPolicySnapshot.version, 1);
  assert.equal(v2.cancellationPolicySnapshot.version, 2);
  assert.equal(v1.cancellationPolicyCode, 'normal-stay-standard');
  assert.notEqual(v1.cancellationPolicySnapshot.refundTiers, v2.cancellationPolicySnapshot.refundTiers);
});

test('identity resolution never guesses when code or version is missing', () => {
  assert.throws(
    () => resolveQuoteCancellationPolicyIdentity({ ratePlan: { cancellationPolicyCode: 'normal-stay-standard' } }),
    (err) => err instanceof CancellationPolicyError && err.code === 'CANCELLATION_POLICY_IDENTITY_AMBIGUOUS'
  );
  assert.throws(
    () => resolveQuoteCancellationPolicyIdentity({}),
    (err) => err instanceof CancellationPolicyError && err.code === 'CANCELLATION_POLICY_REF_MISSING'
  );
  assert.throws(
    () => resolveQuoteCancellationPolicyIdentity({}, {
      defaultCancellationPolicyCode: 'normal-stay-standard',
      defaultCancellationPolicyVersion: 0
    }),
    (err) => err.code === 'CANCELLATION_POLICY_IDENTITY_AMBIGUOUS'
  );
});

test('conflicting source identities are rejected instead of combining code and version', () => {
  assert.throws(
    () => resolveQuoteCancellationPolicyIdentity({
      ratePlan: { cancellationPolicyCode: 'normal-stay-standard', cancellationPolicyVersion: 1 },
      packageSnapshot: { cancellationPolicyCode: 'normal-stay-standard', cancellationPolicyVersion: 2 }
    }),
    (err) => err.code === 'CANCELLATION_POLICY_IDENTITY_CONFLICT'
  );
  assert.throws(
    () => resolveQuoteCancellationPolicyIdentity(
      { ratePlan: { cancellationPolicyCode: 'normal-stay-standard', cancellationPolicyVersion: 1 } },
      { cancellationPolicyCode: 'normal-stay-standard', cancellationPolicyVersion: 2 }
    ),
    (err) => err.code === 'CANCELLATION_POLICY_IDENTITY_CONFLICT'
  );
});

test('invalid and draft policies fail closed', async () => {
  await assert.rejects(
    applyCancellationPolicyToQuote({ totalPrice: 100 }, {
      cancellationPolicyCode: 'normal-stay-standard',
      cancellationPolicyVersion: 99
    }),
    (err) => err.code === 'CANCELLATION_POLICY_NOT_FOUND'
  );
  await assert.rejects(
    applyCancellationPolicyToQuote({ totalPrice: 100 }, {
      cancellationPolicyCode: 'normal-stay-standard',
      cancellationPolicyVersion: 3
    }),
    (err) => err.code === 'CANCELLATION_POLICY_INACTIVE'
  );
});

test('public normal-stay quote carries the server default v2 snapshot and ignores client policy', async () => {
  const checkIn = daysFromNow(10);
  const checkOut = daysFromNow(12);
  const quote = await buildPublicBookingQuote({
    cabinId: String(cabin._id),
    checkIn: checkIn.toISOString(),
    checkOut: checkOut.toISOString(),
    adults: 2,
    children: 0,
    cancellationPolicyCode: 'normal-stay-standard',
    cancellationPolicyVersion: 1,
    refundPercent: 100
  });
  assert.equal(quote.ok, true);
  assert.equal(quote.cancellationPolicySnapshot.code, 'normal-stay-standard');
  assert.equal(quote.cancellationPolicySnapshot.version, 2);
  assert.equal(quote.cancellationPolicySnapshot.refundTiers.length > 0, true);
});

test('checkout snapshot preserves the immutable policy', async () => {
  const quote = await buildPublicBookingQuote({
    cabinId: String(cabin._id),
    checkIn: daysFromNow(10).toISOString(),
    checkOut: daysFromNow(12).toISOString(),
    adults: 2,
    children: 0
  });
  const sanitized = sanitizeCancellationPolicySnapshotForCheckout(quote.cancellationPolicySnapshot);
  assert.equal(sanitized.code, 'normal-stay-standard');
  assert.equal(sanitized.version, 2);
  assert.deepEqual(sanitized.refundTiers, quote.cancellationPolicySnapshot.refundTiers);

  const bookingSnapshot = buildResourceFinalizationSnapshot({
    session: {
      quoteSnapshot: { cancellationPolicySnapshot: sanitized },
      quoteSnapshotHash: 'hash',
      resourceLease: {}
    },
    paymentAuthorityType: 'stripe'
  });
  assert.equal(bookingSnapshot.cancellationPolicy.code, 'normal-stay-standard');
  assert.equal(bookingSnapshot.cancellationPolicy.version, 2);
  assert.deepEqual(bookingSnapshot.cancellationPolicy.refundTiers, sanitized.refundTiers);
});

test('quote snapshot hash covers the cancellation policy snapshot', () => {
  const base = {
    schemaVersion: 1,
    entityType: 'cabin',
    cabinId: 'c1',
    checkInDateOnly: '2027-01-10',
    checkOutDateOnly: '2027-01-13',
    adults: 2,
    children: 0,
    experienceKeys: [],
    subtotalCents: 30000,
    discountAmountCents: 0,
    totalValueCents: 30000,
    voucherAppliedCents: 0,
    stripeAmountCents: 30000,
    fullVoucherCoverage: false
  };
  const policyA = { code: 'normal-stay-standard', version: 1, policyType: 'normal_stay', refundTiers: [] };
  const policyB = { code: 'normal-stay-standard', version: 2, policyType: 'normal_stay', refundTiers: [] };
  const hashA = hashQuoteSnapshot({ ...base, cancellationPolicySnapshot: policyA });
  const hashB = hashQuoteSnapshot({ ...base, cancellationPolicySnapshot: policyB });
  const hashLegacy = hashQuoteSnapshot(base);
  const hashWinterA = hashQuoteSnapshot({
    ...base,
    cancellationPolicySnapshot: policyA,
    winterEvidence: { destinationKey: 'cabin', disclosureVersion: 'a' }
  });
  const hashWinterB = hashQuoteSnapshot({
    ...base,
    cancellationPolicySnapshot: policyA,
    winterEvidence: { destinationKey: 'cabin', disclosureVersion: 'b' }
  });
  assert.notEqual(hashA, hashB);
  assert.notEqual(hashA, hashLegacy);
  assert.notEqual(hashWinterA, hashWinterB);
});

test('quote fails safely when authoritative policy lookup is unavailable', async () => {
  const result = await buildPublicBookingQuote(
    {
      cabinId: String(cabin._id),
      checkIn: daysFromNow(10).toISOString(),
      checkOut: daysFromNow(12).toISOString(),
      adults: 2,
      children: 0
    },
    {
      loadCancellationPolicyByCodeVersion: async () => {
        throw new Error('policy store unavailable');
      }
    }
  );
  assert.equal(result.ok, false);
  assert.equal(result.status, 500);
  assert.equal(result.code, 'CANCELLATION_POLICY_LOOKUP_FAILED');
});

test('fixed-package policy reference attaches the same snapshot', async () => {
  const quote = await applyCancellationPolicyToQuote({
    totalPrice: 500,
    packageSnapshot: {
      cancellationPolicyCode: 'normal-stay-standard',
      cancellationPolicyVersion: 2
    }
  });
  assert.equal(quote.cancellationPolicySnapshot.version, 2);
});

test('legal acceptance must match the quote policy; legacy quotes without snapshot remain readable', () => {
  const snapshot = { cancellationPolicySnapshot: { code: 'normal-stay-standard', version: 2 } };
  assert.doesNotThrow(() =>
    assertAcceptedPolicyMatchesQuote(snapshot, { code: 'normal-stay-standard', version: 2 })
  );
  assert.throws(
    () => assertAcceptedPolicyMatchesQuote(snapshot, { code: 'normal-stay-standard', version: 1 }),
    /does not match quote policy/
  );
  assert.doesNotThrow(() =>
    assertAcceptedPolicyMatchesQuote({}, { code: 'normal-stay-standard', version: 1 })
  );
});

test('existing checkout keeps its stored policy when a newer active policy exists', async () => {
  await seedCancellationPolicy({ version: 4, status: 'active' });
  const stored = { cancellationPolicySnapshot: { code: 'normal-stay-standard', version: 2 } };
  assert.doesNotThrow(() =>
    assertAcceptedPolicyMatchesQuote(stored, { code: 'normal-stay-standard', version: 2 })
  );
  assert.throws(
    () => assertAcceptedPolicyMatchesQuote(stored, { code: 'normal-stay-standard', version: 4 }),
    /does not match quote policy/
  );
});

test('historical booking uses explicit legal-acceptance evidence; missing evidence fails closed', async () => {
  const withEvidence = await resolveCancellationPolicyEvidence({
    legalAcceptance: { cancellationPolicyCode: 'normal-stay-standard', cancellationPolicyVersion: 2 }
  });
  assert.equal(withEvidence.snapshot.version, 2);
  assert.equal(withEvidence.source, 'legal_acceptance');

  await assert.rejects(
    resolveCancellationPolicyEvidence({}),
    (err) => err.code === 'LEGACY_POLICY_EVIDENCE_REQUIRED'
  );
});

test('operator can supply an exact legacy policy identity', async () => {
  const evidence = await resolveCancellationPolicyEvidence(
    {},
    { settlement: { legacyCancellationPolicyCode: 'normal-stay-standard', legacyCancellationPolicyVersion: 1 } }
  );
  assert.equal(evidence.snapshot.version, 1);
  assert.equal(evidence.source, 'ops_explicit');
});

test('recorded contractual evidence wins over operator identity; conflicts are rejected', async () => {
  const evidence = await resolveCancellationPolicyEvidence(
    { legalAcceptance: { cancellationPolicyCode: 'normal-stay-standard', cancellationPolicyVersion: 2 } },
    { settlement: { legacyCancellationPolicyCode: 'normal-stay-standard', legacyCancellationPolicyVersion: 2 } }
  );
  assert.equal(evidence.source, 'legal_acceptance');
  assert.equal(evidence.snapshot.version, 2);

  await assert.rejects(
    resolveCancellationPolicyEvidence(
      { legalAcceptance: { cancellationPolicyCode: 'normal-stay-standard', cancellationPolicyVersion: 2 } },
      { settlement: { legacyCancellationPolicyCode: 'normal-stay-standard', legacyCancellationPolicyVersion: 1 } }
    ),
    (err) => err.code === 'LEGACY_POLICY_EVIDENCE_CONFLICT'
  );
});
