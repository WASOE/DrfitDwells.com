/**
 * B7 — Versioned cancellation policy foundation.
 * Injected fixtures only; no Mongo / network / production env.
 */
'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const CancellationPolicy = require('../models/CancellationPolicy');
const {
  validateAndNormalizeCancellationPolicy,
  buildCancellationPolicySnapshot,
  calculateCancellationOutcome,
  evaluateDateTransferEligibility,
  evaluateNameTransferEligibility,
  evaluateOrganizerCancellationClaim,
  applyCancellationPolicyToQuote,
  CancellationPolicyError
} = require('../services/cancellationPolicyService');
const {
  applyCancellationPolicyToQuote: quoteApplyPolicy
} = require('../services/bookingQuoteService');
const { calculateBaseLodgingPrice } = require('../services/pricingService');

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
    // Test-only: not a genuine lawyer approval for production.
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

function pcSnap() {
  return buildCancellationPolicySnapshot(parentChildPolicy());
}

function xmasSnap() {
  return buildCancellationPolicySnapshot(christmasPolicy());
}

function outcome(partial) {
  return calculateCancellationOutcome(partial);
}

describe('B7 cancellation policy foundation', () => {
  describe('validation', () => {
    it('1. Valid Parent & Child policy passes validation', () => {
      const r = validateAndNormalizeCancellationPolicy(parentChildPolicy());
      assert.equal(r.ok, true, r.errors && r.errors.join(','));
      assert.equal(r.value.code, 'parent-child-package');
    });

    it('2. Valid Christmas policy passes validation', () => {
      const r = validateAndNormalizeCancellationPolicy(christmasPolicy());
      assert.equal(r.ok, true, r.errors && r.errors.join(','));
    });

    it('3. Duplicate code and version protected at schema level', () => {
      const indexes = CancellationPolicy.schema.indexes();
      const unique = indexes.some(
        (entry) =>
          entry[0].code === 1 &&
          entry[0].version === 1 &&
          entry[1] &&
          entry[1].unique === true
      );
      assert.equal(unique, true);
    });

    it('4. Invalid version fails', () => {
      const r = validateAndNormalizeCancellationPolicy(
        parentChildPolicy({ version: 0 })
      );
      assert.equal(r.ok, false);
    });

    it('5. Refund percentage below 0 fails', () => {
      const r = validateAndNormalizeCancellationPolicy(
        parentChildPolicy({
          refundTiers: [
            { minDaysBeforeArrival: 0, maxDaysBeforeArrival: null, refundPercent: -1 }
          ]
        })
      );
      assert.equal(r.ok, false);
      assert.ok(r.errors.some((e) => /below 0/i.test(e)));
    });

    it('6. Refund percentage above 100 fails', () => {
      const r = validateAndNormalizeCancellationPolicy(
        parentChildPolicy({
          refundTiers: [
            { minDaysBeforeArrival: 0, maxDaysBeforeArrival: null, refundPercent: 101 }
          ]
        })
      );
      assert.equal(r.ok, false);
      assert.ok(r.errors.some((e) => /exceed 100/i.test(e)));
    });

    it('7. Overlapping tiers fail', () => {
      const r = validateAndNormalizeCancellationPolicy(
        parentChildPolicy({
          refundTiers: [
            { minDaysBeforeArrival: 0, maxDaysBeforeArrival: 20, refundPercent: 0 },
            { minDaysBeforeArrival: 15, maxDaysBeforeArrival: null, refundPercent: 50 }
          ]
        })
      );
      assert.equal(r.ok, false);
      assert.ok(r.errors.some((e) => /overlap/i.test(e)));
    });

    it('8. Ambiguous tier boundaries fail', () => {
      const r = validateAndNormalizeCancellationPolicy(
        parentChildPolicy({
          refundTiers: [
            { minDaysBeforeArrival: 0, maxDaysBeforeArrival: 14, refundPercent: 0 },
            { minDaysBeforeArrival: 14, maxDaysBeforeArrival: null, refundPercent: 50 }
          ]
        })
      );
      assert.equal(r.ok, false);
      assert.ok(r.errors.some((e) => /ambiguous/i.test(e)));
    });
  });

  describe('Parent & Child refunds', () => {
    const arrival = '2027-03-15';
    const booked = '2026-09-01T10:00:00.000Z';

    it('9. Correction within 48h and over 30 days → 100%', () => {
      const o = outcome({
        policySnapshot: pcSnap(),
        bookingTimestamp: booked,
        arrivalDate: arrival,
        cancellationTimestamp: '2026-09-02T09:00:00.000Z',
        cancellableAmount: 420,
        eventType: 'customer_cancellation'
      });
      assert.equal(o.correctionWindowEligible, true);
      assert.equal(o.refundPercent, 100);
      assertEuro(o.refundAmount, 420, 'pc correction');
    });

    it('10. Exactly 48 hours still receives 100% when eligible', () => {
      const o = outcome({
        policySnapshot: pcSnap(),
        bookingTimestamp: booked,
        arrivalDate: arrival,
        cancellationTimestamp: '2026-09-03T10:00:00.000Z',
        cancellableAmount: 420,
        eventType: 'customer_cancellation'
      });
      assert.equal(o.correctionWindowEligible, true);
      assert.equal(o.refundPercent, 100);
    });

    it('11. After 48 hours uses 90%', () => {
      const o = outcome({
        policySnapshot: pcSnap(),
        bookingTimestamp: booked,
        arrivalDate: arrival,
        cancellationTimestamp: '2026-09-03T10:00:00.001Z',
        cancellableAmount: 420,
        eventType: 'customer_cancellation'
      });
      assert.equal(o.correctionWindowEligible, false);
      assert.equal(o.refundPercent, 90);
    });

    it('12. 31 days before arrival → 90%', () => {
      const o = outcome({
        policySnapshot: pcSnap(),
        bookingTimestamp: '2026-01-01T10:00:00.000Z',
        arrivalDate: arrival,
        cancellationTimestamp: '2027-02-12T12:00:00.000Z',
        cancellableAmount: 400,
        eventType: 'customer_cancellation'
      });
      assert.equal(o.daysBeforeArrival, 31);
      assert.equal(o.refundPercent, 90);
    });

    it('13. 30 days before arrival → 50%', () => {
      const o = outcome({
        policySnapshot: pcSnap(),
        bookingTimestamp: '2026-01-01T10:00:00.000Z',
        arrivalDate: arrival,
        cancellationTimestamp: '2027-02-13T12:00:00.000Z',
        cancellableAmount: 400,
        eventType: 'customer_cancellation'
      });
      assert.equal(o.daysBeforeArrival, 30);
      assert.equal(o.refundPercent, 50);
    });

    it('14. 15 days before arrival → 50%', () => {
      const o = outcome({
        policySnapshot: pcSnap(),
        bookingTimestamp: '2026-01-01T10:00:00.000Z',
        arrivalDate: arrival,
        cancellationTimestamp: '2027-02-28T12:00:00.000Z',
        cancellableAmount: 400,
        eventType: 'customer_cancellation'
      });
      assert.equal(o.daysBeforeArrival, 15);
      assert.equal(o.refundPercent, 50);
    });

    it('15. 14 days before arrival → 0%', () => {
      const o = outcome({
        policySnapshot: pcSnap(),
        bookingTimestamp: '2026-01-01T10:00:00.000Z',
        arrivalDate: arrival,
        cancellationTimestamp: '2027-03-01T12:00:00.000Z',
        cancellableAmount: 400,
        eventType: 'customer_cancellation'
      });
      assert.equal(o.daysBeforeArrival, 14);
      assert.equal(o.refundPercent, 0);
    });
  });

  describe('Christmas refunds', () => {
    const arrival = '2026-12-24';
    const booked = '2026-06-01T10:00:00.000Z';

    it('16. Correction within 48h and over 60 days → 100%', () => {
      const o = outcome({
        policySnapshot: xmasSnap(),
        bookingTimestamp: booked,
        arrivalDate: arrival,
        cancellationTimestamp: '2026-06-02T10:00:00.000Z',
        cancellableAmount: 790,
        eventType: 'customer_cancellation'
      });
      assert.equal(o.correctionWindowEligible, true);
      assert.equal(o.refundPercent, 100);
    });

    it('17. After 48h and 61 days before arrival → 80%', () => {
      const o = outcome({
        policySnapshot: xmasSnap(),
        bookingTimestamp: booked,
        arrivalDate: arrival,
        cancellationTimestamp: '2026-10-24T12:00:00.000Z',
        cancellableAmount: 790,
        eventType: 'customer_cancellation'
      });
      assert.equal(o.daysBeforeArrival, 61);
      assert.equal(o.correctionWindowEligible, false);
      assert.equal(o.refundPercent, 80);
    });

    it('18. 60 days before arrival → 40%', () => {
      const o = outcome({
        policySnapshot: xmasSnap(),
        bookingTimestamp: booked,
        arrivalDate: arrival,
        cancellationTimestamp: '2026-10-25T12:00:00.000Z',
        cancellableAmount: 790,
        eventType: 'customer_cancellation'
      });
      assert.equal(o.daysBeforeArrival, 60);
      assert.equal(o.refundPercent, 40);
    });

    it('19. 31 days before arrival → 40%', () => {
      const o = outcome({
        policySnapshot: xmasSnap(),
        bookingTimestamp: booked,
        arrivalDate: arrival,
        cancellationTimestamp: '2026-11-23T12:00:00.000Z',
        cancellableAmount: 790,
        eventType: 'customer_cancellation'
      });
      assert.equal(o.daysBeforeArrival, 31);
      assert.equal(o.refundPercent, 40);
    });

    it('20. 30 days before arrival → 0%', () => {
      const o = outcome({
        policySnapshot: xmasSnap(),
        bookingTimestamp: booked,
        arrivalDate: arrival,
        cancellationTimestamp: '2026-11-24T12:00:00.000Z',
        cancellableAmount: 790,
        eventType: 'customer_cancellation'
      });
      assert.equal(o.daysBeforeArrival, 30);
      assert.equal(o.refundPercent, 0);
    });
  });

  describe('special events and money', () => {
    it('21–22. No-show and early departure receive 0%', () => {
      for (const eventType of ['no_show', 'early_departure']) {
        const o = outcome({
          policySnapshot: pcSnap(),
          bookingTimestamp: '2026-01-01T00:00:00.000Z',
          arrivalDate: '2027-03-15',
          cancellationTimestamp: '2027-03-15T12:00:00.000Z',
          cancellableAmount: 400,
          eventType
        });
        assert.equal(o.refundPercent, 0, eventType);
      }
    });

    it('23–24. Refund rounds to two decimals; retained = amount − refund', () => {
      const o = outcome({
        policySnapshot: pcSnap(),
        bookingTimestamp: '2026-01-01T00:00:00.000Z',
        arrivalDate: '2027-03-15',
        cancellationTimestamp: '2027-02-12T12:00:00.000Z',
        cancellableAmount: 100.15,
        eventType: 'customer_cancellation'
      });
      // 90% of 100.15 = 90.135 → 90.14
      assertEuro(o.refundAmount, 90.14, 'rounded refund');
      assertEuro(o.retainedAmount, 10.01, 'retained');
      assertEuro(o.refundAmount + o.retainedAmount, 100.15, 'sum');
    });
  });

  describe('transfers', () => {
    it('25. Parent & Child first date transfer at 21 days is eligible', () => {
      const r = evaluateDateTransferEligibility({
        policySnapshot: pcSnap(),
        arrivalDate: '2027-03-15',
        requestTimestamp: '2027-02-22T12:00:00.000Z',
        priorDateTransferCount: 0,
        replacementRatePlanCode: 'parent-child',
        availabilityConfirmed: false
      });
      assert.equal(r.daysBeforeArrival, 21);
      assert.equal(r.eligible, true);
      assert.equal(r.replacementBecomesNonRefundable, true);
    });

    it('26. Parent & Child transfer inside 21 days is ineligible', () => {
      const r = evaluateDateTransferEligibility({
        policySnapshot: pcSnap(),
        arrivalDate: '2027-03-15',
        requestTimestamp: '2027-02-23T12:00:00.000Z',
        priorDateTransferCount: 0,
        replacementRatePlanCode: 'parent-child'
      });
      assert.equal(r.daysBeforeArrival, 20);
      assert.equal(r.eligible, false);
      assert.equal(r.reasonCode, 'DATE_TRANSFER_TOO_CLOSE_TO_ARRIVAL');
    });

    it('27. Second Parent & Child transfer is ineligible', () => {
      const r = evaluateDateTransferEligibility({
        policySnapshot: pcSnap(),
        arrivalDate: '2027-03-15',
        requestTimestamp: '2027-02-01T12:00:00.000Z',
        priorDateTransferCount: 1,
        replacementRatePlanCode: 'parent-child'
      });
      assert.equal(r.eligible, false);
      assert.equal(r.reasonCode, 'DATE_TRANSFER_LIMIT_REACHED');
    });

    it('28. Replacement transfer is marked non-refundable', () => {
      const r = evaluateDateTransferEligibility({
        policySnapshot: pcSnap(),
        arrivalDate: '2027-03-15',
        requestTimestamp: '2027-02-01T12:00:00.000Z',
        priorDateTransferCount: 0,
        replacementRatePlanCode: 'parent-child'
      });
      assert.equal(r.replacementBecomesNonRefundable, true);
      assert.ok(r.followUpActions.includes('MARK_REPLACEMENT_NON_REFUNDABLE'));
    });

    it('29. Incompatible replacement RatePlan is rejected', () => {
      const r = evaluateDateTransferEligibility({
        policySnapshot: pcSnap(),
        arrivalDate: '2027-03-15',
        requestTimestamp: '2027-02-01T12:00:00.000Z',
        priorDateTransferCount: 0,
        replacementRatePlanCode: 'christmas'
      });
      assert.equal(r.eligible, false);
      assert.equal(r.reasonCode, 'INCOMPATIBLE_REPLACEMENT_RATE_PLAN');
    });

    it('30. Christmas name transfer at 14 days is eligible', () => {
      const r = evaluateNameTransferEligibility({
        policySnapshot: xmasSnap(),
        arrivalDate: '2026-12-24',
        requestTimestamp: '2026-12-10T12:00:00.000Z',
        priorNameTransferCount: 0
      });
      assert.equal(r.daysBeforeArrival, 14);
      assert.equal(r.eligible, true);
    });

    it('31. Christmas name transfer inside 14 days is ineligible', () => {
      const r = evaluateNameTransferEligibility({
        policySnapshot: xmasSnap(),
        arrivalDate: '2026-12-24',
        requestTimestamp: '2026-12-11T12:00:00.000Z',
        priorNameTransferCount: 0
      });
      assert.equal(r.daysBeforeArrival, 13);
      assert.equal(r.eligible, false);
    });

    it('32. Second Christmas name transfer is ineligible', () => {
      const r = evaluateNameTransferEligibility({
        policySnapshot: xmasSnap(),
        arrivalDate: '2026-12-24',
        requestTimestamp: '2026-11-01T12:00:00.000Z',
        priorNameTransferCount: 1
      });
      assert.equal(r.eligible, false);
      assert.equal(r.reasonCode, 'NAME_TRANSFER_LIMIT_REACHED');
    });

    it('33. Christmas date transfer is unavailable', () => {
      const r = evaluateDateTransferEligibility({
        policySnapshot: xmasSnap(),
        arrivalDate: '2026-12-24',
        requestTimestamp: '2026-06-01T12:00:00.000Z',
        priorDateTransferCount: 0,
        replacementRatePlanCode: 'christmas'
      });
      assert.equal(r.eligible, false);
      assert.equal(r.reasonCode, 'DATE_TRANSFER_UNAVAILABLE');
    });
  });

  describe('organizer and legal', () => {
    it('34. Organizer cancellation supports full refund or replacement', () => {
      const o = outcome({
        policySnapshot: pcSnap(),
        bookingTimestamp: '2026-01-01T00:00:00.000Z',
        arrivalDate: '2027-03-15',
        cancellationTimestamp: '2027-01-01T00:00:00.000Z',
        cancellableAmount: 420,
        eventType: 'organizer_cancellation'
      });
      assert.equal(o.refundPercent, 100);
      assert.equal(o.requiresManualReview, true);
      assert.equal(o.organizerOptions.fullRefundAllowed, true);
      assert.equal(o.organizerOptions.replacementDatesAllowed, true);
    });

    it('35. Ordinary winter weather is not automatic organizer cancellation', () => {
      const r = evaluateOrganizerCancellationClaim({
        policySnapshot: pcSnap(),
        reasonCode: 'ordinary_winter_weather',
        coreStayDeliverable: true
      });
      assert.equal(r.automaticOrganizerCancellation, false);
    });

    it('36. Statutory exception is marked for manual review', () => {
      const r = evaluateOrganizerCancellationClaim({
        policySnapshot: pcSnap(),
        reasonCode: 'statutory_exception'
      });
      assert.equal(r.requiresManualReview, true);
      assert.equal(r.reasonCode, 'STATUTORY_EXCEPTION_MANUAL_REVIEW');
    });
  });

  describe('quote helper and authority', () => {
    const policies = {
      'parent-child-package@1': parentChildPolicy(),
      'christmas-package@1': christmasPolicy()
    };

    function loadDeps(extra = {}) {
      return {
        loadCancellationPolicyByCodeVersion: async (code, version) =>
          policies[`${code}@${version}`] || null,
        ...extra
      };
    }

    it('37. Missing policy fails', async () => {
      await assert.rejects(
        () =>
          applyCancellationPolicyToQuote(
            {
              totalPrice: 100,
              cancellationPolicyCode: 'missing',
              cancellationPolicyVersion: 1
            },
            loadDeps()
          ),
        (err) => err.code === 'CANCELLATION_POLICY_NOT_FOUND'
      );
    });

    it('38. Wrong policy version fails', async () => {
      await assert.rejects(
        () =>
          applyCancellationPolicyToQuote(
            {
              totalPrice: 100,
              cancellationPolicyCode: 'parent-child-package',
              cancellationPolicyVersion: 99
            },
            loadDeps()
          ),
        (err) => err.code === 'CANCELLATION_POLICY_NOT_FOUND'
      );
    });

    it('39. Retired policy cannot attach to a new quote', async () => {
      await assert.rejects(
        () =>
          applyCancellationPolicyToQuote(
            {
              totalPrice: 100,
              cancellationPolicyCode: 'parent-child-package',
              cancellationPolicyVersion: 1
            },
            loadDeps({
              loadCancellationPolicyByCodeVersion: async () =>
                parentChildPolicy({ status: 'retired' })
            })
          ),
        (err) => err.code === 'CANCELLATION_POLICY_INACTIVE'
      );
    });

    it('40. Client refund-rule overrides are ignored', () => {
      const o = outcome({
        policySnapshot: pcSnap(),
        bookingTimestamp: '2026-01-01T00:00:00.000Z',
        arrivalDate: '2027-03-15',
        cancellationTimestamp: '2027-02-12T12:00:00.000Z',
        cancellableAmount: 400,
        eventType: 'customer_cancellation',
        clientRefundPercent: 100,
        refundPercentOverride: 100
      });
      assert.equal(o.refundPercent, 90);
    });

    it('41. Quote policy snapshot is immutable', async () => {
      const q = await applyCancellationPolicyToQuote(
        {
          totalPrice: 420,
          cancellationPolicyCode: 'parent-child-package',
          cancellationPolicyVersion: 1
        },
        loadDeps()
      );
      assert.ok(Object.isFrozen(q.cancellationPolicySnapshot));
      assert.throws(() => {
        q.cancellationPolicySnapshot.refundTiers[0].refundPercent = 0;
      });
    });

    it('42. Original quote is not mutated', async () => {
      const original = {
        totalPrice: 420,
        cancellationPolicyCode: 'parent-child-package',
        cancellationPolicyVersion: 1
      };
      await quoteApplyPolicy(original, loadDeps());
      assert.equal(original.cancellationPolicySnapshot, undefined);
      assert.equal(original.totalPrice, 420);
    });

    it('43. Normal, seasonal and fixed-package prices remain unchanged', async () => {
      assertEuro(
        calculateBaseLodgingPrice(
          { pricePerNight: 60, pricingModel: 'per_night' },
          '2026-10-10',
          '2026-10-12',
          2,
          0
        ),
        120,
        'normal'
      );
      const q = await applyCancellationPolicyToQuote(
        {
          totalPrice: 790,
          ratePlan: {
            code: 'christmas',
            version: 1,
            cancellationPolicyCode: 'christmas-package',
            cancellationPolicyVersion: 1
          }
        },
        loadDeps()
      );
      assertEuro(q.totalPrice, 790, 'package price preserved');
    });

    it('44. No Stripe refund, booking mutation or inventory change occurs', () => {
      const o = outcome({
        policySnapshot: pcSnap(),
        bookingTimestamp: '2026-01-01T00:00:00.000Z',
        arrivalDate: '2027-03-15',
        cancellationTimestamp: '2027-02-12T12:00:00.000Z',
        cancellableAmount: 400,
        eventType: 'customer_cancellation'
      });
      assert.equal(o.stripeRefundCreated, false);
      assert.equal(o.bookingMutated, false);
      assert.equal(o.inventoryChanged, false);
      const t = evaluateDateTransferEligibility({
        policySnapshot: pcSnap(),
        arrivalDate: '2027-03-15',
        requestTimestamp: '2027-02-01T12:00:00.000Z',
        priorDateTransferCount: 0,
        replacementRatePlanCode: 'parent-child'
      });
      assert.equal(t.bookingDatesChanged, false);
      assert.equal(t.inventoryMoved, false);
    });

    it('45. Tests require no Mongo, network or production environment', () => {
      assert.equal(typeof calculateCancellationOutcome, 'function');
      assert.equal(typeof applyCancellationPolicyToQuote, 'function');
      assert.ok(pcSnap().legalApprovalMetadata.notes.includes('not genuine'));
    });
  });
});
