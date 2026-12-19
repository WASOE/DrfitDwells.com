/**
 * B8C — Fixed-package cancellation snapshot + legal gate.
 * Real B4 / B7 / B8A / B8B helpers with injected fixtures.
 * No Mongo / Stripe / network / production env.
 */
'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  buildQuoteSnapshot,
  hashQuoteSnapshot,
  sanitizeCancellationPolicySnapshotForCheckout
} = require('../services/checkout/checkoutSessionSnapshot');
const {
  prepareFixedPackageQuoteForCheckout,
  FixedPackageCheckoutPreparationError
} = require('../services/checkout/fixedPackageCheckoutPreparationService');
const {
  buildFixedPackageQuote,
  buildPublicBookingQuote,
  buildQuoteForResolvedEntity
} = require('../services/bookingQuoteService');
const {
  applyCancellationPolicyToQuote,
  buildCancellationPolicySnapshot,
  validateAndNormalizeCancellationPolicy,
  CancellationPolicyError,
  freezeDeep
} = require('../services/cancellationPolicyService');
const { validateAndNormalizeRatePlan } = require('../services/ratePlanService');
const { formatSofiaDateOnly, normalizeDateToSofiaDayStart } = require('../utils/dateTime');

const NORMAL_AFRAME_BASELINE_HASH =
  '2fe795aa69cb5447bba61a236ccc83f34396f820e06b4248777f59a5925f1571';

function assertEuro(actual, expected, label) {
  assert.equal(actual, expected, `${label}: expected ${expected}, got ${actual}`);
}

function parentChildPolicy(overrides = {}) {
  return {
    code: 'parent-child-package',
    internalName: 'Parent & Child package cancellation v1',
    version: 1,
    status: 'active',
    policyType: 'hosted_package',
    correctionWindowHours: 48,
    correctionWindowMinDaysBeforeArrival: 30,
    refundTiers: [
      { minDaysBeforeArrival: 0, maxDaysBeforeArrival: 14, refundPercent: 0 },
      { minDaysBeforeArrival: 15, maxDaysBeforeArrival: 30, refundPercent: 50 },
      { minDaysBeforeArrival: 31, maxDaysBeforeArrival: null, refundPercent: 90 }
    ],
    noShowRefundPercent: 0,
    earlyDepartureRefundPercent: 0,
    dateTransferRules: {
      enabled: true,
      maxTransfers: 1,
      minDaysBeforeArrival: 21,
      compatibleRatePlanCodes: ['parent-child'],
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
    nonQualifyingCancellationReasons: [
      'ordinary_winter_weather',
      'limited_snow',
      'non_essential_programme_adjustment'
    ],
    travelInsuranceRecommendation:
      'Guests are encouraged to arrange travel insurance for non-refundable periods.',
    // Test-only fixture — not genuine lawyer approval for production.
    legalReviewStatus: 'approved',
    legalApprovalMetadata: {
      reviewedAt: null,
      reviewedBy: 'test-fixture',
      notes: 'Fixture only — not genuine legal approval'
    },
    ...overrides
  };
}

function christmasPolicy(overrides = {}) {
  return {
    code: 'christmas-package',
    internalName: 'Christmas package cancellation v1',
    version: 1,
    status: 'active',
    policyType: 'hosted_package',
    correctionWindowHours: 48,
    correctionWindowMinDaysBeforeArrival: 60,
    refundTiers: [
      { minDaysBeforeArrival: 0, maxDaysBeforeArrival: 30, refundPercent: 0 },
      { minDaysBeforeArrival: 31, maxDaysBeforeArrival: 60, refundPercent: 40 },
      { minDaysBeforeArrival: 61, maxDaysBeforeArrival: null, refundPercent: 80 }
    ],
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
      enabled: true,
      maxTransfers: 1,
      minDaysBeforeArrival: 14,
      free: true,
      identityOnly: true
    },
    organizerCancellationRule: {
      allowFullRefundOrReplacement: true,
      requiresManualExecution: true,
      ordinaryWeatherNotAutomatic: true,
      statutoryExceptionManualReview: true
    },
    nonQualifyingCancellationReasons: [
      'ordinary_winter_weather',
      'limited_snow',
      'non_essential_programme_adjustment'
    ],
    travelInsuranceRecommendation:
      'Guests are encouraged to arrange travel insurance for non-refundable periods.',
    legalReviewStatus: 'approved',
    legalApprovalMetadata: {
      reviewedAt: null,
      reviewedBy: 'test-fixture',
      notes: 'Fixture only — not genuine legal approval'
    },
    ...overrides
  };
}

function parentChildPlan(version = 1) {
  return validateAndNormalizeRatePlan({
    code: 'parent-child',
    internalName: 'Parent & Child',
    version,
    status: 'active',
    type: 'fixed_package',
    currency: 'EUR',
    packageArrivalDate: '2027-01-15',
    packageDepartureDate: '2027-01-17',
    minNights: 2,
    inventoryMode: 'exclusive',
    requiresFullPayment: true,
    cancellationPolicyCode: 'parent-child-package',
    cancellationPolicyVersion: 1,
    inclusions: ['Hosted parent & child programme'],
    accommodations: [
      {
        accommodationKey: 'a-frame',
        entityType: 'cabinType',
        pricingMethod: 'fixed_per_unit',
        fixedPerUnitAmount: 420
      },
      {
        accommodationKey: 'lux-cabin',
        entityType: 'cabin',
        pricingMethod: 'fixed_per_unit',
        fixedPerUnitAmount: 520
      },
      {
        accommodationKey: 'stone-house',
        entityType: 'cabin',
        pricingMethod: 'fixed_per_participant',
        adultPackageAmount: 210,
        childPackageAmount: 100,
        infantPackageAmount: 0
      }
    ]
  }).value;
}

function christmasPlan(version = 1) {
  return validateAndNormalizeRatePlan({
    code: 'christmas',
    internalName: 'Christmas 2026',
    version,
    status: 'active',
    type: 'fixed_package',
    currency: 'EUR',
    packageArrivalDate: '2026-12-24',
    packageDepartureDate: '2026-12-27',
    minNights: 3,
    inventoryMode: 'exclusive',
    requiresFullPayment: true,
    cancellationPolicyCode: 'christmas-package',
    cancellationPolicyVersion: 1,
    inclusions: ['Hosted Christmas programme'],
    accommodations: [
      {
        accommodationKey: 'a-frame',
        entityType: 'cabinType',
        pricingMethod: 'fixed_per_unit',
        fixedPerUnitAmount: 790
      },
      {
        accommodationKey: 'lux-cabin',
        entityType: 'cabin',
        pricingMethod: 'fixed_per_unit',
        fixedPerUnitAmount: 950
      },
      {
        accommodationKey: 'stone-house',
        entityType: 'cabin',
        pricingMethod: 'fixed_per_participant',
        adultPackageAmount: 320,
        childPackageAmount: 160,
        infantPackageAmount: 0
      }
    ]
  }).value;
}

const ENTITY_AFRAME = {
  _id: 'ct-af',
  slug: 'a-frame',
  capacity: 2,
  pricePerNight: 60,
  pricingModel: 'per_night',
  isActive: true,
  inventoryType: 'multi'
};

const ENTITY_LUX = {
  _id: 'cabin-lux',
  slug: 'lux-cabin',
  capacity: 2,
  pricePerNight: 85,
  pricingModel: 'per_night',
  isActive: true
};

const ENTITY_STONE = {
  _id: 'cabin-stone',
  slug: 'stone-house',
  capacity: 6,
  pricePerNight: 75,
  pricingModel: 'base_plus_extra',
  includedGuests: 3,
  extraGuestPricePerNight: 25,
  isActive: true
};

function unitResources() {
  return [{ _id: 'af-1', isActive: true, salesStatus: 'ready', unitNumber: 'AF-01' }];
}

function policyStore(map) {
  return async (code, version) => map[`${code}@${version}`] || null;
}

function packageDeps(plan, policies) {
  return {
    todayDateOnly: '2026-09-06',
    loadRatePlanByCodeVersion: async () => plan,
    loadExclusiveFixedPackages: async () => [plan],
    listInventoryResources: async ({ accommodationKey }) => {
      if (accommodationKey === 'a-frame') return unitResources();
      if (accommodationKey === 'lux-cabin') return [ENTITY_LUX];
      if (accommodationKey === 'stone-house') return [ENTITY_STONE];
      return [];
    },
    isResourceConflicted: async () => false,
    loadCancellationPolicyByCodeVersion: policyStore(policies)
  };
}

const DEFAULT_POLICIES = {
  'parent-child-package@1': parentChildPolicy(),
  'christmas-package@1': christmasPolicy()
};

async function preparePackage({
  plan,
  code,
  version,
  checkIn,
  checkOut,
  accommodationKey,
  entity,
  participants,
  policies = DEFAULT_POLICIES,
  extraInput = {},
  extraDeps = {}
}) {
  return prepareFixedPackageQuoteForCheckout(
    {
      code,
      version,
      checkIn,
      checkOut,
      accommodationKey,
      entity,
      participants,
      ...extraInput
    },
    { ...packageDeps(plan, policies), ...extraDeps }
  );
}

function snapshotPrepared(quote, adults = 2, children = 0) {
  return buildQuoteSnapshot({
    normalizedInput: {
      adults,
      children,
      experienceKeys: [],
      checkInDateOnly: formatSofiaDateOnly(quote.checkInDate),
      checkOutDateOnly: formatSofiaDateOnly(quote.checkOutDate)
    },
    quote
  });
}

const ADULT_AND_CHILD = [
  { fullName: 'Adult A', dateOfBirth: '1985-01-01' },
  { fullName: 'Child B', dateOfBirth: '2018-01-01' }
];

const TWO_ADULTS = [
  { fullName: 'Adult A', dateOfBirth: '1985-01-01' },
  { fullName: 'Adult B', dateOfBirth: '1986-01-01' }
];

const XMAS_STONE_PARTY = [
  { fullName: 'Adult A', dateOfBirth: '1985-01-01' },
  { fullName: 'Adult B', dateOfBirth: '1986-01-01' },
  { fullName: 'Child C', dateOfBirth: '2018-01-01' },
  { fullName: 'Infant D', dateOfBirth: '2025-06-01' }
];

describe('B8C fixed-package cancellation snapshot + legal gate', () => {
  describe('approved attachment', () => {
    it('1. Approved Parent & Child policy attaches successfully', async () => {
      const prepared = await preparePackage({
        plan: parentChildPlan(),
        code: 'parent-child',
        version: 1,
        checkIn: '2027-01-15',
        checkOut: '2027-01-17',
        accommodationKey: 'a-frame',
        entity: ENTITY_AFRAME,
        participants: ADULT_AND_CHILD
      });
      assert.equal(prepared.ok, true);
      assert.equal(prepared.cancellationPolicySnapshot.code, 'parent-child-package');
      assert.equal(prepared.cancellationPolicySnapshot.legalReviewStatus, 'approved');
      assert.equal(prepared.preparedForCheckout, true);
    });

    it('2. Approved Christmas policy attaches successfully', async () => {
      const prepared = await preparePackage({
        plan: christmasPlan(),
        code: 'christmas',
        version: 1,
        checkIn: '2026-12-24',
        checkOut: '2026-12-27',
        accommodationKey: 'a-frame',
        entity: ENTITY_AFRAME,
        participants: TWO_ADULTS
      });
      assert.equal(prepared.cancellationPolicySnapshot.code, 'christmas-package');
      assert.equal(prepared.cancellationPolicySnapshot.version, 1);
    });

    it('3. Exact RatePlan policy code and version are used', async () => {
      let requested = null;
      const prepared = await preparePackage({
        plan: parentChildPlan(),
        code: 'parent-child',
        version: 1,
        checkIn: '2027-01-15',
        checkOut: '2027-01-17',
        accommodationKey: 'a-frame',
        entity: ENTITY_AFRAME,
        participants: ADULT_AND_CHILD,
        extraInput: {
          cancellationPolicyCode: 'christmas-package',
          cancellationPolicyVersion: 99
        },
        extraDeps: {
          loadCancellationPolicyByCodeVersion: async (code, version) => {
            requested = { code, version };
            return DEFAULT_POLICIES[`${code}@${version}`] || null;
          }
        }
      });
      assert.deepEqual(requested, { code: 'parent-child-package', version: 1 });
      assert.equal(prepared.packageSnapshot.cancellationPolicyCode, 'parent-child-package');
      assert.equal(prepared.packageSnapshot.cancellationPolicyVersion, 1);
    });
  });

  describe('legal gate failures', () => {
    it('4. Missing policy fails', async () => {
      await assert.rejects(
        () =>
          preparePackage({
            plan: parentChildPlan(),
            code: 'parent-child',
            version: 1,
            checkIn: '2027-01-15',
            checkOut: '2027-01-17',
            accommodationKey: 'a-frame',
            entity: ENTITY_AFRAME,
            participants: ADULT_AND_CHILD,
            policies: {}
          }),
        (err) =>
          err instanceof CancellationPolicyError &&
          err.code === 'CANCELLATION_POLICY_NOT_FOUND'
      );
    });

    it('5. Wrong code fails', async () => {
      await assert.rejects(
        () =>
          preparePackage({
            plan: parentChildPlan(),
            code: 'parent-child',
            version: 1,
            checkIn: '2027-01-15',
            checkOut: '2027-01-17',
            accommodationKey: 'a-frame',
            entity: ENTITY_AFRAME,
            participants: ADULT_AND_CHILD,
            extraDeps: {
              loadCancellationPolicyByCodeVersion: async () =>
                christmasPolicy({ code: 'christmas-package' })
            }
          }),
        (err) =>
          err instanceof CancellationPolicyError &&
          err.code === 'CANCELLATION_POLICY_MISMATCH'
      );
    });

    it('6. Wrong version fails', async () => {
      await assert.rejects(
        () =>
          preparePackage({
            plan: parentChildPlan(),
            code: 'parent-child',
            version: 1,
            checkIn: '2027-01-15',
            checkOut: '2027-01-17',
            accommodationKey: 'a-frame',
            entity: ENTITY_AFRAME,
            participants: ADULT_AND_CHILD,
            extraDeps: {
              loadCancellationPolicyByCodeVersion: async () =>
                parentChildPolicy({ version: 2 })
            }
          }),
        (err) =>
          err instanceof CancellationPolicyError &&
          err.code === 'CANCELLATION_POLICY_VERSION_MISMATCH'
      );
    });

    it('7. Draft policy fails', async () => {
      await assert.rejects(
        () =>
          preparePackage({
            plan: parentChildPlan(),
            code: 'parent-child',
            version: 1,
            checkIn: '2027-01-15',
            checkOut: '2027-01-17',
            accommodationKey: 'a-frame',
            entity: ENTITY_AFRAME,
            participants: ADULT_AND_CHILD,
            policies: {
              'parent-child-package@1': parentChildPolicy({ status: 'draft' })
            }
          }),
        (err) =>
          err instanceof CancellationPolicyError &&
          err.code === 'CANCELLATION_POLICY_INACTIVE'
      );
    });

    it('8. Retired policy fails', async () => {
      await assert.rejects(
        () =>
          preparePackage({
            plan: parentChildPlan(),
            code: 'parent-child',
            version: 1,
            checkIn: '2027-01-15',
            checkOut: '2027-01-17',
            accommodationKey: 'a-frame',
            entity: ENTITY_AFRAME,
            participants: ADULT_AND_CHILD,
            policies: {
              'parent-child-package@1': parentChildPolicy({ status: 'retired' })
            }
          }),
        (err) =>
          err instanceof CancellationPolicyError &&
          err.code === 'CANCELLATION_POLICY_INACTIVE'
      );
    });

    it('9. Normal-stay policy fails for hosted package', async () => {
      await assert.rejects(
        () =>
          preparePackage({
            plan: parentChildPlan(),
            code: 'parent-child',
            version: 1,
            checkIn: '2027-01-15',
            checkOut: '2027-01-17',
            accommodationKey: 'a-frame',
            entity: ENTITY_AFRAME,
            participants: ADULT_AND_CHILD,
            policies: {
              'parent-child-package@1': parentChildPolicy({ policyType: 'normal_stay' })
            }
          }),
        (err) =>
          err instanceof FixedPackageCheckoutPreparationError &&
          err.code === 'CANCELLATION_POLICY_TYPE_MISMATCH'
      );
    });

    it('10. Pending legal review fails', async () => {
      await assert.rejects(
        () =>
          preparePackage({
            plan: parentChildPlan(),
            code: 'parent-child',
            version: 1,
            checkIn: '2027-01-15',
            checkOut: '2027-01-17',
            accommodationKey: 'a-frame',
            entity: ENTITY_AFRAME,
            participants: ADULT_AND_CHILD,
            policies: {
              'parent-child-package@1': parentChildPolicy({ legalReviewStatus: 'pending' })
            }
          }),
        (err) =>
          err instanceof FixedPackageCheckoutPreparationError &&
          err.code === 'CANCELLATION_POLICY_LEGAL_REVIEW_PENDING'
      );
    });

    it('11. Rejected legal review fails', async () => {
      await assert.rejects(
        () =>
          preparePackage({
            plan: parentChildPlan(),
            code: 'parent-child',
            version: 1,
            checkIn: '2027-01-15',
            checkOut: '2027-01-17',
            accommodationKey: 'a-frame',
            entity: ENTITY_AFRAME,
            participants: ADULT_AND_CHILD,
            policies: {
              'parent-child-package@1': parentChildPolicy({ legalReviewStatus: 'rejected' })
            }
          }),
        (err) =>
          err instanceof FixedPackageCheckoutPreparationError &&
          err.code === 'CANCELLATION_POLICY_LEGAL_REVIEW_REJECTED'
      );
    });

    it('12. Approved fixture passes', async () => {
      const snap = buildCancellationPolicySnapshot(parentChildPolicy());
      assert.equal(snap.legalReviewStatus, 'approved');
      assert.ok(snap.legalApprovalMetadata.notes.includes('not genuine'));
    });

    it('13. Missing required approval metadata fails if required by B7 validation', async () => {
      // B7 always supplies legalApprovalMetadata; it does not require non-null
      // reviewedBy/reviewedAt/notes. Confirm MALFORMED still propagates.
      const bad = parentChildPolicy();
      delete bad.refundTiers;
      await assert.rejects(
        () =>
          preparePackage({
            plan: parentChildPlan(),
            code: 'parent-child',
            version: 1,
            checkIn: '2027-01-15',
            checkOut: '2027-01-17',
            accommodationKey: 'a-frame',
            entity: ENTITY_AFRAME,
            participants: ADULT_AND_CHILD,
            policies: { 'parent-child-package@1': bad }
          }),
        (err) =>
          err instanceof CancellationPolicyError &&
          err.code === 'MALFORMED_CANCELLATION_POLICY'
      );
      const ok = validateAndNormalizeCancellationPolicy(
        parentChildPolicy({
          legalApprovalMetadata: { reviewedAt: null, reviewedBy: null, notes: null }
        })
      );
      assert.equal(ok.ok, true);
    });
  });

  describe('client authority ignored', () => {
    it('14–17. Client refund/transfer/legal overrides cannot replace server policy', async () => {
      const prepared = await preparePackage({
        plan: parentChildPlan(),
        code: 'parent-child',
        version: 1,
        checkIn: '2027-01-15',
        checkOut: '2027-01-17',
        accommodationKey: 'a-frame',
        entity: ENTITY_AFRAME,
        participants: ADULT_AND_CHILD,
        extraInput: {
          clientRefundTiers: [
            { minDaysBeforeArrival: 0, maxDaysBeforeArrival: null, refundPercent: 100 }
          ],
          clientRefundPercent: 100,
          refundPercentOverride: 100,
          dateTransferRules: { enabled: false },
          nameTransferRules: { enabled: true, maxTransfers: 99 },
          legalReviewStatus: 'rejected',
          legalApprovalMetadata: { reviewedBy: 'attacker' },
          cancellationPolicySnapshot: {
            code: 'christmas-package',
            version: 1,
            refundTiers: [
              { minDaysBeforeArrival: 0, maxDaysBeforeArrival: null, refundPercent: 100 }
            ]
          }
        }
      });
      const snap = prepared.cancellationPolicySnapshot;
      assert.equal(snap.code, 'parent-child-package');
      assert.equal(snap.refundTiers[2].refundPercent, 90);
      assert.equal(snap.dateTransferRules.enabled, true);
      assert.equal(snap.nameTransferRules.enabled, false);
      assert.equal(snap.legalReviewStatus, 'approved');
      assert.equal(snap.legalApprovalMetadata.reviewedBy, 'test-fixture');
    });
  });

  describe('snapshot shape + immutability', () => {
    it('18–21. Cancellation snapshot contains financial, transfer, and legal fields', async () => {
      const prepared = await preparePackage({
        plan: parentChildPlan(),
        code: 'parent-child',
        version: 1,
        checkIn: '2027-01-15',
        checkOut: '2027-01-17',
        accommodationKey: 'a-frame',
        entity: ENTITY_AFRAME,
        participants: ADULT_AND_CHILD
      });
      const checkout = snapshotPrepared(prepared, 1, 1);
      const cps = checkout.cancellationPolicySnapshot;
      assert.ok(cps);
      assert.equal(cps.code, 'parent-child-package');
      assert.equal(cps.version, 1);
      assert.equal(cps.policyType, 'hosted_package');
      assert.equal(cps.correctionWindowHours, 48);
      assert.equal(cps.correctionWindowMinDaysBeforeArrival, 30);
      assert.equal(cps.refundTiers.length, 3);
      assert.equal(cps.noShowRefundPercent, 0);
      assert.equal(cps.earlyDepartureRefundPercent, 0);
      assert.equal(cps.dateTransferRules.enabled, true);
      assert.equal(cps.dateTransferRules.maxTransfers, 1);
      assert.deepEqual(cps.dateTransferRules.compatibleRatePlanCodes, ['parent-child']);
      assert.equal(cps.nameTransferRules.enabled, false);
      assert.equal(cps.organizerCancellationRule.requiresManualExecution, true);
      assert.ok(Array.isArray(cps.nonQualifyingCancellationReasons));
      assert.ok(cps.travelInsuranceRecommendation.length > 0);
      assert.equal(cps.legalReviewStatus, 'approved');
      assert.equal(cps.legalApprovalMetadata.reviewedBy, 'test-fixture');
      assert.equal('status' in cps, false);
      assert.equal('internalName' in cps, false);
      assert.equal('_id' in cps, false);
    });

    it('22–23. Snapshot is deeply immutable; original policy and quote are not mutated', async () => {
      const rawPolicy = parentChildPolicy();
      const plan = parentChildPlan();
      const baseQuote = await buildFixedPackageQuote(
        {
          code: 'parent-child',
          version: 1,
          checkIn: '2027-01-15',
          checkOut: '2027-01-17',
          accommodationKey: 'a-frame',
          entity: ENTITY_AFRAME,
          participants: ADULT_AND_CHILD
        },
        packageDeps(plan, { 'parent-child-package@1': rawPolicy })
      );
      assert.equal(baseQuote.cancellationPolicySnapshot, undefined);

      const prepared = await preparePackage({
        plan,
        code: 'parent-child',
        version: 1,
        checkIn: '2027-01-15',
        checkOut: '2027-01-17',
        accommodationKey: 'a-frame',
        entity: ENTITY_AFRAME,
        participants: ADULT_AND_CHILD,
        policies: { 'parent-child-package@1': rawPolicy }
      });

      const checkout = snapshotPrepared(prepared, 1, 1);
      assert.ok(Object.isFrozen(checkout.cancellationPolicySnapshot));
      assert.throws(() => {
        checkout.cancellationPolicySnapshot.refundTiers[0].refundPercent = 11;
      });
      assert.ok(Object.isFrozen(prepared.cancellationPolicySnapshot));
      assert.throws(() => {
        prepared.cancellationPolicySnapshot.dateTransferRules.enabled = false;
      });

      rawPolicy.refundTiers[2].refundPercent = 1;
      rawPolicy.legalApprovalMetadata.reviewedBy = 'mutated';
      assert.equal(prepared.cancellationPolicySnapshot.refundTiers[2].refundPercent, 90);
      assert.equal(
        prepared.cancellationPolicySnapshot.legalApprovalMetadata.reviewedBy,
        'test-fixture'
      );
      assert.equal(checkout.cancellationPolicySnapshot.refundTiers[2].refundPercent, 90);
      assert.throws(() => {
        prepared.totalPrice = 1;
      });
    });
  });

  describe('hash behavior', () => {
    it('24. Identical prepared quote produces identical hash', async () => {
      const a = await preparePackage({
        plan: parentChildPlan(),
        code: 'parent-child',
        version: 1,
        checkIn: '2027-01-15',
        checkOut: '2027-01-17',
        accommodationKey: 'a-frame',
        entity: ENTITY_AFRAME,
        participants: ADULT_AND_CHILD
      });
      const b = await preparePackage({
        plan: parentChildPlan(),
        code: 'parent-child',
        version: 1,
        checkIn: '2027-01-15',
        checkOut: '2027-01-17',
        accommodationKey: 'a-frame',
        entity: ENTITY_AFRAME,
        participants: ADULT_AND_CHILD
      });
      assert.equal(
        hashQuoteSnapshot(snapshotPrepared(a, 1, 1)),
        hashQuoteSnapshot(snapshotPrepared(b, 1, 1))
      );
    });

    it('25. Policy version change changes hash', async () => {
      const v1 = await preparePackage({
        plan: parentChildPlan(),
        code: 'parent-child',
        version: 1,
        checkIn: '2027-01-15',
        checkOut: '2027-01-17',
        accommodationKey: 'a-frame',
        entity: ENTITY_AFRAME,
        participants: ADULT_AND_CHILD
      });
      const planV2 = validateAndNormalizeRatePlan({
        ...parentChildPlan(),
        version: 2,
        cancellationPolicyVersion: 2
      }).value;
      const v2 = await preparePackage({
        plan: planV2,
        code: 'parent-child',
        version: 2,
        checkIn: '2027-01-15',
        checkOut: '2027-01-17',
        accommodationKey: 'a-frame',
        entity: ENTITY_AFRAME,
        participants: ADULT_AND_CHILD,
        policies: {
          'parent-child-package@2': parentChildPolicy({ version: 2 })
        }
      });
      assert.notEqual(
        hashQuoteSnapshot(snapshotPrepared(v1, 1, 1)),
        hashQuoteSnapshot(snapshotPrepared(v2, 1, 1))
      );
    });

    it('26. Refund-tier change changes hash', async () => {
      const a = await preparePackage({
        plan: parentChildPlan(),
        code: 'parent-child',
        version: 1,
        checkIn: '2027-01-15',
        checkOut: '2027-01-17',
        accommodationKey: 'a-frame',
        entity: ENTITY_AFRAME,
        participants: ADULT_AND_CHILD
      });
      const b = await preparePackage({
        plan: parentChildPlan(),
        code: 'parent-child',
        version: 1,
        checkIn: '2027-01-15',
        checkOut: '2027-01-17',
        accommodationKey: 'a-frame',
        entity: ENTITY_AFRAME,
        participants: ADULT_AND_CHILD,
        policies: {
          'parent-child-package@1': parentChildPolicy({
            refundTiers: [
              { minDaysBeforeArrival: 0, maxDaysBeforeArrival: 14, refundPercent: 0 },
              { minDaysBeforeArrival: 15, maxDaysBeforeArrival: 30, refundPercent: 50 },
              { minDaysBeforeArrival: 31, maxDaysBeforeArrival: null, refundPercent: 80 }
            ]
          })
        }
      });
      assert.notEqual(
        hashQuoteSnapshot(snapshotPrepared(a, 1, 1)),
        hashQuoteSnapshot(snapshotPrepared(b, 1, 1))
      );
    });

    it('27. Transfer-rule change changes hash', async () => {
      const a = await preparePackage({
        plan: parentChildPlan(),
        code: 'parent-child',
        version: 1,
        checkIn: '2027-01-15',
        checkOut: '2027-01-17',
        accommodationKey: 'a-frame',
        entity: ENTITY_AFRAME,
        participants: ADULT_AND_CHILD
      });
      const b = await preparePackage({
        plan: parentChildPlan(),
        code: 'parent-child',
        version: 1,
        checkIn: '2027-01-15',
        checkOut: '2027-01-17',
        accommodationKey: 'a-frame',
        entity: ENTITY_AFRAME,
        participants: ADULT_AND_CHILD,
        policies: {
          'parent-child-package@1': parentChildPolicy({
            dateTransferRules: {
              enabled: true,
              maxTransfers: 2,
              minDaysBeforeArrival: 21,
              compatibleRatePlanCodes: ['parent-child'],
              subjectToAvailability: true,
              higherPriceDifferencePayable: true,
              replacementBecomesNonRefundable: true
            }
          })
        }
      });
      assert.notEqual(
        hashQuoteSnapshot(snapshotPrepared(a, 1, 1)),
        hashQuoteSnapshot(snapshotPrepared(b, 1, 1))
      );
    });

    it('28. Legal approval metadata change changes hash', async () => {
      const a = await preparePackage({
        plan: parentChildPlan(),
        code: 'parent-child',
        version: 1,
        checkIn: '2027-01-15',
        checkOut: '2027-01-17',
        accommodationKey: 'a-frame',
        entity: ENTITY_AFRAME,
        participants: ADULT_AND_CHILD
      });
      const b = await preparePackage({
        plan: parentChildPlan(),
        code: 'parent-child',
        version: 1,
        checkIn: '2027-01-15',
        checkOut: '2027-01-17',
        accommodationKey: 'a-frame',
        entity: ENTITY_AFRAME,
        participants: ADULT_AND_CHILD,
        policies: {
          'parent-child-package@1': parentChildPolicy({
            legalApprovalMetadata: {
              reviewedAt: '2026-01-01T00:00:00.000Z',
              reviewedBy: 'test-fixture-alt',
              notes: 'Fixture only — alternate metadata'
            }
          })
        }
      });
      assert.notEqual(
        hashQuoteSnapshot(snapshotPrepared(a, 1, 1)),
        hashQuoteSnapshot(snapshotPrepared(b, 1, 1))
      );
    });
  });

  describe('pricing + compatibility', () => {
    it('29. Package Stripe cents remain unchanged', async () => {
      const cases = [
        {
          plan: parentChildPlan(),
          code: 'parent-child',
          checkIn: '2027-01-15',
          checkOut: '2027-01-17',
          accommodationKey: 'a-frame',
          entity: ENTITY_AFRAME,
          participants: ADULT_AND_CHILD,
          cents: 42000,
          adults: 1,
          children: 1
        },
        {
          plan: parentChildPlan(),
          code: 'parent-child',
          checkIn: '2027-01-15',
          checkOut: '2027-01-17',
          accommodationKey: 'lux-cabin',
          entity: ENTITY_LUX,
          participants: ADULT_AND_CHILD,
          cents: 52000,
          adults: 1,
          children: 1
        },
        {
          plan: parentChildPlan(),
          code: 'parent-child',
          checkIn: '2027-01-15',
          checkOut: '2027-01-17',
          accommodationKey: 'stone-house',
          entity: ENTITY_STONE,
          participants: ADULT_AND_CHILD,
          cents: 31000,
          adults: 1,
          children: 1
        },
        {
          plan: christmasPlan(),
          code: 'christmas',
          checkIn: '2026-12-24',
          checkOut: '2026-12-27',
          accommodationKey: 'a-frame',
          entity: ENTITY_AFRAME,
          participants: TWO_ADULTS,
          cents: 79000,
          adults: 2,
          children: 0
        },
        {
          plan: christmasPlan(),
          code: 'christmas',
          checkIn: '2026-12-24',
          checkOut: '2026-12-27',
          accommodationKey: 'lux-cabin',
          entity: ENTITY_LUX,
          participants: TWO_ADULTS,
          cents: 95000,
          adults: 2,
          children: 0
        },
        {
          plan: christmasPlan(),
          code: 'christmas',
          checkIn: '2026-12-24',
          checkOut: '2026-12-27',
          accommodationKey: 'stone-house',
          entity: ENTITY_STONE,
          participants: XMAS_STONE_PARTY,
          cents: 80000,
          adults: 2,
          children: 1
        }
      ];

      for (const c of cases) {
        const prepared = await preparePackage({
          plan: c.plan,
          code: c.code,
          version: 1,
          checkIn: c.checkIn,
          checkOut: c.checkOut,
          accommodationKey: c.accommodationKey,
          entity: c.entity,
          participants: c.participants
        });
        const snap = snapshotPrepared(prepared, c.adults, c.children);
        assert.equal(snap.stripeAmountCents, c.cents, `${c.accommodationKey} cents`);
        assertEuro(prepared.totalPrice, c.cents / 100, `${c.accommodationKey} euros`);
      }
    });

    it('30. Normal snapshot remains unchanged', async () => {
      const quote = await buildQuoteForResolvedEntity(
        {
          entity: {
            _id: 'ct-af',
            slug: 'a-frame',
            pricePerNight: 60,
            pricingModel: 'per_night',
            capacity: 2,
            minNights: 1
          },
          entityType: 'cabinType',
          checkIn: '2026-10-10',
          checkOut: '2026-10-12',
          checkInDate: normalizeDateToSofiaDayStart('2026-10-10'),
          checkOutDate: normalizeDateToSofiaDayStart('2026-10-12'),
          adults: 2,
          children: 0
        },
        {
          loadActiveSeasonalRatePlans: async () => [],
          applyPromoToBreakdown: async (b) => ({
            subtotalPrice: b.totalPrice,
            baseLodgingPrice: b.baseLodgingPrice,
            extrasTotal: b.extrasTotal,
            discountAmount: 0,
            totalPrice: b.totalPrice,
            promoSnapshot: null,
            appliedPromoCode: null,
            promoInvalidReason: null
          })
        }
      );
      const snap = buildQuoteSnapshot({
        normalizedInput: {
          adults: 2,
          children: 0,
          experienceKeys: [],
          checkInDateOnly: '2026-10-10',
          checkOutDateOnly: '2026-10-12',
          cabinTypeId: 'ct-af'
        },
        quote: { ...quote, entityType: 'cabinType' }
      });
      assert.equal(hashQuoteSnapshot(snap), NORMAL_AFRAME_BASELINE_HASH);
      assert.equal('cancellationPolicySnapshot' in snap, false);
      assert.equal('ratePlan' in snap, false);
    });

    it('31. Seasonal snapshot remains unchanged', async () => {
      const winter = validateAndNormalizeRatePlan({
        code: 'winter-seasonal-stay',
        internalName: 'Winter',
        version: 1,
        status: 'active',
        type: 'seasonal_stay',
        currency: 'EUR',
        arrivalWindowStart: '2026-12-01',
        arrivalWindowEnd: '2027-03-31',
        minNights: 2,
        inventoryMode: 'shared',
        requiresFullPayment: true,
        cancellationPolicyCode: 'winter-seasonal-standard',
        cancellationPolicyVersion: 1,
        inclusions: [],
        accommodations: [
          {
            accommodationKey: 'a-frame',
            entityType: 'cabinType',
            pricingMethod: 'nightly_per_unit',
            nightlyPerUnitAmount: 95
          }
        ]
      }).value;
      const quote = await buildQuoteForResolvedEntity(
        {
          entity: {
            _id: 'ct-af',
            slug: 'a-frame',
            pricePerNight: 60,
            pricingModel: 'per_night',
            capacity: 2,
            minNights: 1
          },
          entityType: 'cabinType',
          checkIn: '2026-12-10',
          checkOut: '2026-12-12',
          checkInDate: normalizeDateToSofiaDayStart('2026-12-10'),
          checkOutDate: normalizeDateToSofiaDayStart('2026-12-12'),
          adults: 2,
          children: 0
        },
        {
          loadActiveSeasonalRatePlans: async () => [winter],
          applyPromoToBreakdown: async (b) => ({
            subtotalPrice: b.totalPrice,
            baseLodgingPrice: b.baseLodgingPrice,
            extrasTotal: b.extrasTotal,
            discountAmount: 0,
            totalPrice: b.totalPrice,
            promoSnapshot: null,
            appliedPromoCode: null,
            promoInvalidReason: null
          })
        }
      );
      const snap = buildQuoteSnapshot({
        normalizedInput: {
          adults: 2,
          children: 0,
          experienceKeys: [],
          checkInDateOnly: '2026-12-10',
          checkOutDateOnly: '2026-12-12',
          cabinTypeId: 'ct-af'
        },
        quote: { ...quote, entityType: 'cabinType' }
      });
      assert.equal(snap.stripeAmountCents, 19000);
      assert.equal('cancellationPolicySnapshot' in snap, false);
      assert.equal(snap.ratePlan.code, 'winter-seasonal-stay');
      assert.equal(hashQuoteSnapshot(snap), hashQuoteSnapshot({ ...snap }));
    });

    it('32. B8B snapshot without a cancellation policy remains compatible', async () => {
      const quote = await buildFixedPackageQuote(
        {
          code: 'christmas',
          version: 1,
          checkIn: '2026-12-24',
          checkOut: '2026-12-27',
          accommodationKey: 'a-frame',
          entity: ENTITY_AFRAME,
          participants: TWO_ADULTS
        },
        packageDeps(christmasPlan(), DEFAULT_POLICIES)
      );
      assert.equal(quote.cancellationPolicySnapshot, undefined);
      const snap = snapshotPrepared(quote);
      assert.equal(snap.bookingType, 'fixed_package');
      assert.ok(snap.packageSnapshot);
      assert.equal(snap.cancellationPolicySnapshot, undefined);
      assert.equal(snap.stripeAmountCents, 79000);
    });

    it('33. Public fixed-package quote remains disabled', async () => {
      const r = await buildPublicBookingQuote({
        bookingType: 'fixed_package',
        packageCode: 'christmas',
        participants: [{ fullName: 'A', dateOfBirth: '1990-01-01' }]
      });
      assert.equal(r.code, 'FIXED_PACKAGE_NOT_PUBLICLY_ENABLED');
    });

    it('34–35. No session/hold/PI/Booking/refund/transfer; offline tests', async () => {
      const prepared = await preparePackage({
        plan: christmasPlan(),
        code: 'christmas',
        version: 1,
        checkIn: '2026-12-24',
        checkOut: '2026-12-27',
        accommodationKey: 'a-frame',
        entity: ENTITY_AFRAME,
        participants: TWO_ADULTS
      });
      assert.equal(prepared.checkoutSessionCreated, false);
      assert.equal(prepared.holdCreated, false);
      assert.equal(prepared.paymentIntentCreated, false);
      assert.equal(prepared.bookingCreated, false);
      assert.equal(prepared.refundCreated, false);
      assert.equal(prepared.transferCreated, false);
      assert.equal(prepared.stripeRefundCreated, false);
      assert.equal(typeof applyCancellationPolicyToQuote, 'function');
      assert.equal(typeof sanitizeCancellationPolicySnapshotForCheckout, 'function');
      assert.equal(typeof freezeDeep, 'function');
      assert.ok(Object.isFrozen(prepared.cancellationPolicySnapshot));
    });
  });
});
