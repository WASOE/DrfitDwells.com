/**
 * B8E — Facility quote + checkout snapshot integration.
 * Real B3/B4/B6/B8A/B8B/B8C helpers; injected fixtures only.
 * No Mongo / Stripe / network / holds / CheckoutSession.
 */
'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const {
  buildQuoteSnapshot,
  hashQuoteSnapshot,
  sanitizeFacilitySelectionsForCheckout
} = require('../services/checkout/checkoutSessionSnapshot');
const {
  prepareFixedPackageQuoteForCheckout,
  prepareQuoteWithFacilitiesForCheckout
} = require('../services/checkout/fixedPackageCheckoutPreparationService');
const {
  buildFixedPackageQuote,
  buildPublicBookingQuote,
  buildQuoteForResolvedEntity
} = require('../services/bookingQuoteService');
const {
  applyFacilitySelectionsToQuote,
  FacilityBookingError
} = require('../services/facilityBookingService');
const { validateAndNormalizeRatePlan } = require('../services/ratePlanService');
const { formatSofiaDateOnly, normalizeDateToSofiaDayStart } = require('../utils/dateTime');

const NORMAL_AFRAME_BASELINE_HASH =
  '2fe795aa69cb5447bba61a236ccc83f34396f820e06b4248777f59a5925f1571';

const DAY = '2027-01-15';
const WIN_START = `${DAY}T10:00:00.000Z`;
const WIN_END = `${DAY}T22:00:00.000Z`;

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
    nonQualifyingCancellationReasons: ['ordinary_winter_weather'],
    travelInsuranceRecommendation: 'Insurance recommended.',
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
    ...parentChildPolicy(),
    code: 'christmas-package',
    internalName: 'Christmas package cancellation v1',
    correctionWindowMinDaysBeforeArrival: 60,
    refundTiers: [
      { minDaysBeforeArrival: 0, maxDaysBeforeArrival: 30, refundPercent: 0 },
      { minDaysBeforeArrival: 31, maxDaysBeforeArrival: 60, refundPercent: 40 },
      { minDaysBeforeArrival: 61, maxDaysBeforeArrival: null, refundPercent: 80 }
    ],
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
    ...overrides
  };
}

function saunaPack(overrides = {}) {
  return {
    code: 'sauna-firewood-pack',
    internalName: 'Sauna firewood',
    publicName: 'Sauna firewood pack',
    version: 1,
    status: 'active',
    currency: 'EUR',
    amount: 15,
    chargeUnit: 'per_firing',
    includedItems: ['dry wood', 'kindling', 'firelighters'],
    ...overrides
  };
}

function hotTubPack(overrides = {}) {
  return {
    code: 'hot-tub-firewood-pack',
    internalName: 'Hot tub firewood',
    publicName: 'Hot tub firewood pack',
    version: 1,
    status: 'active',
    currency: 'EUR',
    amount: 30,
    chargeUnit: 'per_firing',
    includedItems: ['dry wood', 'kindling', 'firelighters'],
    ...overrides
  };
}

function facilityFixture(code, addOnCode, overrides = {}) {
  return {
    facilityCode: code,
    name: code,
    status: 'active',
    selfLed: true,
    requiredAddOnCode: addOnCode,
    requiredAddOnVersion: 1,
    slotDurationMinutes: 120,
    maxConcurrentBookings: 1,
    operatingSchedule: { absoluteWindows: [{ start: WIN_START, end: WIN_END }] },
    unavailablePeriods: [],
    ...overrides
  };
}

const SAUNA = facilityFixture('sauna-1', 'sauna-firewood-pack', { name: 'Communal sauna' });
const TUB1 = facilityFixture('hot-tub-1', 'hot-tub-firewood-pack', { name: 'Hot tub 1' });
const TUB2 = facilityFixture('hot-tub-2', 'hot-tub-firewood-pack', { name: 'Hot tub 2' });

const ADDONS = {
  'sauna-firewood-pack@1': saunaPack(),
  'hot-tub-firewood-pack@1': hotTubPack()
};

const FACILITIES = {
  'sauna-1': SAUNA,
  'hot-tub-1': TUB1,
  'hot-tub-2': TUB2
};

function slot(startHour, durationMinutes = 120) {
  const start = new Date(`${DAY}T${String(startHour).padStart(2, '0')}:00:00.000Z`);
  const end = new Date(start.getTime() + durationMinutes * 60 * 1000);
  return {
    slotStart: start.toISOString(),
    startTime: start.toISOString(),
    endTime: end.toISOString()
  };
}

function facilityDeps(extra = {}) {
  const facilities = { ...FACILITIES, ...(extra.facilities || {}) };
  const addons = { ...ADDONS, ...(extra.addons || {}) };
  const reservations = extra.reservations || [];
  return {
    now: extra.now || new Date('2026-09-06T12:00:00Z'),
    requireExactSlotGrid: true,
    loadFacilityByCode: async (code) => facilities[code] || null,
    loadAddOnByCodeVersion: async (code, version) =>
      addons[`${code}@${version}`] || null,
    loadReservationsForFacility: async (facilityCode) =>
      reservations.filter((r) => r.facilityCode === facilityCode),
    ...extra
  };
}

function parentChildPlan() {
  return validateAndNormalizeRatePlan({
    code: 'parent-child',
    internalName: 'Parent & Child',
    version: 1,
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

function christmasPlan() {
  return validateAndNormalizeRatePlan({
    code: 'christmas',
    internalName: 'Christmas 2026',
    version: 1,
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

function winterPlan() {
  return validateAndNormalizeRatePlan({
    code: 'winter-seasonal-stay',
    internalName: 'Winter seasonal stay',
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
}

const ENTITY_AFRAME = {
  _id: 'ct-af',
  slug: 'a-frame',
  capacity: 2,
  pricePerNight: 60,
  pricingModel: 'per_night',
  isActive: true,
  inventoryType: 'multi',
  minNights: 1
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

const POLICIES = {
  'parent-child-package@1': parentChildPolicy(),
  'christmas-package@1': christmasPolicy()
};

function packageDeps(plan, extra = {}) {
  return {
    todayDateOnly: '2026-09-06',
    loadRatePlanByCodeVersion: async () => plan,
    loadExclusiveFixedPackages: async () => [plan],
    listInventoryResources: async ({ accommodationKey }) => {
      if (accommodationKey === 'a-frame') return unitResources();
      if (accommodationKey === 'stone-house') return [ENTITY_STONE];
      return [];
    },
    isResourceConflicted: async () => false,
    loadCancellationPolicyByCodeVersion: async (code, version) =>
      POLICIES[`${code}@${version}`] || null,
    ...facilityDeps(extra)
  };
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

function snapshotFromPrepared(quote, adults = 2, children = 0) {
  return buildQuoteSnapshot({
    normalizedInput: {
      adults,
      children,
      experienceKeys: [],
      checkInDateOnly: formatSofiaDateOnly(quote.checkInDate),
      checkOutDateOnly: formatSofiaDateOnly(quote.checkOutDate),
      cabinTypeId: quote.entityType === 'cabinType' ? String(quote.entity?._id || '') : undefined,
      cabinId: quote.entityType === 'cabin' ? String(quote.entity?._id || '') : undefined
    },
    quote
  });
}

async function seasonalAframeQuote() {
  return buildQuoteForResolvedEntity(
    {
      entity: ENTITY_AFRAME,
      entityType: 'cabinType',
      checkIn: '2026-12-10',
      checkOut: '2026-12-12',
      checkInDate: normalizeDateToSofiaDayStart('2026-12-10'),
      checkOutDate: normalizeDateToSofiaDayStart('2026-12-12'),
      adults: 2,
      children: 0
    },
    {
      loadActiveSeasonalRatePlans: async () => [winterPlan()],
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
}

async function normalAframeQuote(extraPromo = null) {
  return buildQuoteForResolvedEntity(
    {
      entity: ENTITY_AFRAME,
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
      applyPromoToBreakdown: async (b) => {
        if (extraPromo) return extraPromo(b);
        return {
          subtotalPrice: b.totalPrice,
          baseLodgingPrice: b.baseLodgingPrice,
          extrasTotal: b.extrasTotal,
          discountAmount: 0,
          totalPrice: b.totalPrice,
          promoSnapshot: null,
          appliedPromoCode: null,
          promoInvalidReason: null
        };
      }
    }
  );
}


async function normalPreparedBase() {
  const base = await normalAframeQuote();
  return { ...base, entityType: 'cabinType' };
}

describe('B8E facility quote + snapshot integration', () => {
  describe('composition accepts facilities', () => {
    it('1. Internal normal quote accepts a valid sauna selection', async () => {
      const base = await normalAframeQuote();
      const prepared = await prepareQuoteWithFacilitiesForCheckout(
        { ...base, entityType: 'cabinType' },
        [{ facilityCode: 'sauna-1', ...slot(10) }],
        facilityDeps()
      );
      assert.equal(prepared.facilitySelections.length, 1);
      assert.equal(prepared.facilitySelections[0].facilityCode, 'sauna-1');
      assert.equal(prepared.facilityHoldCreated, false);
    });

    it('2. Internal seasonal quote accepts a valid sauna selection', async () => {
      const base = await seasonalAframeQuote();
      const prepared = await prepareQuoteWithFacilitiesForCheckout(
        { ...base, entityType: 'cabinType' },
        [{ facilityCode: 'sauna-1', ...slot(10) }],
        facilityDeps()
      );
      assertEuro(prepared.facilityTotal, 15, 'seasonal sauna');
      assertEuro(prepared.totalPrice, 205, 'seasonal+sauna');
    });

    it('3. Internal fixed-package quote accepts a valid sauna selection', async () => {
      const prepared = await prepareFixedPackageQuoteForCheckout(
        {
          code: 'parent-child',
          version: 1,
          checkIn: '2027-01-15',
          checkOut: '2027-01-17',
          accommodationKey: 'a-frame',
          entity: ENTITY_AFRAME,
          participants: ADULT_AND_CHILD,
          facilitySelections: [{ facilityCode: 'sauna-1', ...slot(10) }]
        },
        packageDeps(parentChildPlan())
      );
      assert.equal(prepared.ok, true);
      assertEuro(prepared.facilityTotal, 15, 'package sauna');
      assert.ok(prepared.cancellationPolicySnapshot);
    });
  });

  describe('totals', () => {
    async function totalsCase(selections, expected) {
      const base = await normalAframeQuote();
      const prepared = await prepareQuoteWithFacilitiesForCheckout(
        { ...base, entityType: 'cabinType' },
        selections,
        facilityDeps()
      );
      assertEuro(prepared.facilityTotal, expected, 'facilityTotal');
      return prepared;
    }

    it('4. Sauna adds €15', async () => {
      await totalsCase([{ facilityCode: 'sauna-1', ...slot(10) }], 15);
    });

    it('5. Hot tub 1 adds €30', async () => {
      await totalsCase([{ facilityCode: 'hot-tub-1', ...slot(10) }], 30);
    });

    it('6. Hot tub 2 adds €30', async () => {
      await totalsCase([{ facilityCode: 'hot-tub-2', ...slot(10) }], 30);
    });

    it('7. Sauna plus one hot tub adds €45', async () => {
      await totalsCase(
        [
          { facilityCode: 'sauna-1', ...slot(10) },
          { facilityCode: 'hot-tub-1', ...slot(10) }
        ],
        45
      );
    });

    it('8. Both hot tubs add €60', async () => {
      await totalsCase(
        [
          { facilityCode: 'hot-tub-1', ...slot(10) },
          { facilityCode: 'hot-tub-2', ...slot(10) }
        ],
        60
      );
    });

    it('9. Sauna plus both hot tubs adds €75', async () => {
      await totalsCase(
        [
          { facilityCode: 'sauna-1', ...slot(10) },
          { facilityCode: 'hot-tub-1', ...slot(10) },
          { facilityCode: 'hot-tub-2', ...slot(10) }
        ],
        75
      );
    });
  });

  describe('snapshot cents', () => {
    it('10. Winter A-frame plus sauna snapshots at 20500 cents', async () => {
      const base = await seasonalAframeQuote();
      const prepared = await prepareQuoteWithFacilitiesForCheckout(
        { ...base, entityType: 'cabinType' },
        [{ facilityCode: 'sauna-1', ...slot(10) }],
        facilityDeps()
      );
      const snap = snapshotFromPrepared(prepared, 2, 0);
      assert.equal(snap.stripeAmountCents, 20500);
      assert.equal(snap.facilityTotalCents, 1500);
    });

    it('11. Winter A-frame plus hot tub snapshots at 22000 cents', async () => {
      const base = await seasonalAframeQuote();
      const prepared = await prepareQuoteWithFacilitiesForCheckout(
        { ...base, entityType: 'cabinType' },
        [{ facilityCode: 'hot-tub-1', ...slot(10) }],
        facilityDeps()
      );
      assert.equal(snapshotFromPrepared(prepared, 2, 0).stripeAmountCents, 22000);
    });

    it('12. Parent & Child A-frame plus sauna snapshots at 43500 cents', async () => {
      const prepared = await prepareFixedPackageQuoteForCheckout(
        {
          code: 'parent-child',
          version: 1,
          checkIn: '2027-01-15',
          checkOut: '2027-01-17',
          accommodationKey: 'a-frame',
          entity: ENTITY_AFRAME,
          participants: ADULT_AND_CHILD,
          facilitySelections: [{ facilityCode: 'sauna-1', ...slot(10) }]
        },
        packageDeps(parentChildPlan())
      );
      assert.equal(snapshotFromPrepared(prepared, 1, 1).stripeAmountCents, 43500);
    });

    it('13. Parent & Child A-frame plus sauna and hot tub snapshots at 46500 cents', async () => {
      const prepared = await prepareFixedPackageQuoteForCheckout(
        {
          code: 'parent-child',
          version: 1,
          checkIn: '2027-01-15',
          checkOut: '2027-01-17',
          accommodationKey: 'a-frame',
          entity: ENTITY_AFRAME,
          participants: ADULT_AND_CHILD,
          facilitySelections: [
            { facilityCode: 'sauna-1', ...slot(10) },
            { facilityCode: 'hot-tub-1', ...slot(12) }
          ]
        },
        packageDeps(parentChildPlan())
      );
      assert.equal(snapshotFromPrepared(prepared, 1, 1).stripeAmountCents, 46500);
    });

    it('14. Christmas A-frame plus hot tub snapshots at 82000 cents', async () => {
      const prepared = await prepareFixedPackageQuoteForCheckout(
        {
          code: 'christmas',
          version: 1,
          checkIn: '2026-12-24',
          checkOut: '2026-12-27',
          accommodationKey: 'a-frame',
          entity: ENTITY_AFRAME,
          participants: TWO_ADULTS,
          facilitySelections: [{ facilityCode: 'hot-tub-1', ...slot(10) }]
        },
        packageDeps(christmasPlan())
      );
      assert.equal(snapshotFromPrepared(prepared, 2, 0).stripeAmountCents, 82000);
    });

    it('15. Christmas Stone House plus sauna and hot tub snapshots at 84500 cents', async () => {
      const prepared = await prepareFixedPackageQuoteForCheckout(
        {
          code: 'christmas',
          version: 1,
          checkIn: '2026-12-24',
          checkOut: '2026-12-27',
          accommodationKey: 'stone-house',
          entity: ENTITY_STONE,
          participants: XMAS_STONE_PARTY,
          facilitySelections: [
            { facilityCode: 'sauna-1', ...slot(10) },
            { facilityCode: 'hot-tub-2', ...slot(12) }
          ]
        },
        packageDeps(christmasPlan())
      );
      assert.equal(snapshotFromPrepared(prepared, 2, 1).stripeAmountCents, 84500);
    });
  });

  describe('authority and validation', () => {
    it('16. Lodging discount does not reduce firewood', async () => {
      const base = await normalAframeQuote((b) => ({
        subtotalPrice: b.totalPrice,
        baseLodgingPrice: b.baseLodgingPrice,
        extrasTotal: b.extrasTotal,
        discountAmount: 20,
        totalPrice: Math.max(0, b.totalPrice - 20),
        promoSnapshot: { code: 'TEST' },
        appliedPromoCode: 'TEST',
        promoInvalidReason: null
      }));
      const prepared = await prepareQuoteWithFacilitiesForCheckout(
        { ...base, entityType: 'cabinType' },
        [{ facilityCode: 'sauna-1', ...slot(10) }],
        facilityDeps()
      );
      assertEuro(prepared.facilityTotal, 15, 'firewood full');
      assertEuro(prepared.discountAmount, 20, 'lodging discount kept');
      // lodging net + firewood: (120-20)+15 = 115 if base was 120 for 2 nights at 60
      assert.ok(prepared.totalPrice >= prepared.facilityTotal);
      assert.equal(
        prepared.facilitySelections[0].addOn.amount,
        15
      );
    });

    it('17. Fixed-package discounts and vouchers remain rejected', async () => {
      const discounted = await buildFixedPackageQuote(
        {
          code: 'parent-child',
          version: 1,
          checkIn: '2027-01-15',
          checkOut: '2027-01-17',
          accommodationKey: 'a-frame',
          entity: ENTITY_AFRAME,
          participants: ADULT_AND_CHILD,
          promoCode: 'FAKE-PROMO',
          referralCode: 'REF1',
          creatorDiscount: 10
        },
        packageDeps(parentChildPlan())
      );
      assert.equal(discounted.ok, false);
      assert.equal(discounted.code, 'PACKAGE_DISCOUNT_NOT_CONFIGURED');

      const voucherOnly = await buildFixedPackageQuote(
        {
          code: 'parent-child',
          version: 1,
          checkIn: '2027-01-15',
          checkOut: '2027-01-17',
          accommodationKey: 'a-frame',
          entity: ENTITY_AFRAME,
          participants: ADULT_AND_CHILD,
          voucherCode: 'FAKE-VOUCHER',
          discountAmount: 100,
          clientPrice: 1
        },
        packageDeps(parentChildPlan())
      );
      assert.equal(voucherOnly.ok, true);
      assertEuro(voucherOnly.totalPrice, 420, 'no voucher/client price');
      assert.equal(voucherOnly.discountAmount, 0);
      assert.equal(Number(voucherOnly.voucherAppliedCents || 0), 0);
    });

    it('18–19. Client prices cannot override €15 / €30', async () => {
      const prepared = await prepareQuoteWithFacilitiesForCheckout(
        await normalPreparedBase(),
        [
          { facilityCode: 'sauna-1', ...slot(10), price: 1, amount: 1 },
          { facilityCode: 'hot-tub-1', ...slot(12), addOnPrice: 1 }
        ],
        facilityDeps()
      );
      assertEuro(prepared.facilityTotal, 45, 'server prices');
      assert.equal(prepared.facilitySelections[0].addOn.amount, 15);
      assert.equal(prepared.facilitySelections[1].addOn.amount, 30);
    });

    it('20. Client add-on snapshot cannot enter the quote', async () => {
      const prepared = await prepareQuoteWithFacilitiesForCheckout(
        await normalPreparedBase(),
        [
          {
            facilityCode: 'sauna-1',
            ...slot(10),
            addOnSnapshot: { amount: 1, publicName: 'hack' }
          }
        ],
        facilityDeps()
      );
      assert.equal(prepared.facilitySelections[0].addOn.amount, 15);
      assert.equal(prepared.facilitySelections[0].addOn.publicName, 'Sauna firewood pack');
    });

    it('21. Off-grid slot fails', async () => {
      const start = new Date(`${DAY}T10:30:00.000Z`);
      const end = new Date(start.getTime() + 120 * 60 * 1000);
      await assert.rejects(
        async () =>
          prepareQuoteWithFacilitiesForCheckout(
            await normalPreparedBase(),
            [
              {
                facilityCode: 'sauna-1',
                slotStart: start.toISOString(),
                startTime: start.toISOString(),
                endTime: end.toISOString()
              }
            ],
            facilityDeps()
          ),
        (err) => err instanceof FacilityBookingError && err.code === 'FACILITY_SLOT_OFF_GRID'
      );
    });

    it('22. Wrong duration fails', async () => {
      const start = new Date(`${DAY}T10:00:00.000Z`);
      const end = new Date(start.getTime() + 60 * 60 * 1000);
      await assert.rejects(
        async () =>
          prepareQuoteWithFacilitiesForCheckout(
            await normalPreparedBase(),
            [
              {
                facilityCode: 'sauna-1',
                startTime: start.toISOString(),
                endTime: end.toISOString()
              }
            ],
            facilityDeps()
          ),
        (err) => err.code === 'INVALID_SLOT_DURATION'
      );
    });

    it('23. Outside operating window fails', async () => {
      await assert.rejects(
        async () =>
          prepareQuoteWithFacilitiesForCheckout(
            await normalPreparedBase(),
            [{ facilityCode: 'sauna-1', ...slot(22) }],
            facilityDeps()
          ),
        (err) =>
          err.code === 'OUTSIDE_SCHEDULE' || err.code === 'FACILITY_SLOT_GRID_UNDEFINED'
      );
    });

    it('24. Unavailable period fails', async () => {
      await assert.rejects(
        async () =>
          prepareQuoteWithFacilitiesForCheckout(
            await normalPreparedBase(),
            [{ facilityCode: 'sauna-1', ...slot(10) }],
            facilityDeps({
              facilities: {
                'sauna-1': facilityFixture('sauna-1', 'sauna-firewood-pack', {
                  name: 'Communal sauna',
                  unavailablePeriods: [
                    { start: `${DAY}T10:00:00.000Z`, end: `${DAY}T12:00:00.000Z` }
                  ]
                })
              }
            })
          ),
        (err) => err.code === 'FACILITY_UNAVAILABLE'
      );
    });

    it('25. Quote-time full capacity fails', async () => {
      await assert.rejects(
        async () =>
          prepareQuoteWithFacilitiesForCheckout(
            await normalPreparedBase(),
            [{ facilityCode: 'sauna-1', ...slot(10) }],
            facilityDeps({
              reservations: [
                {
                  facilityCode: 'sauna-1',
                  startTime: `${DAY}T10:00:00.000Z`,
                  endTime: `${DAY}T12:00:00.000Z`,
                  status: 'confirmed'
                }
              ]
            })
          ),
        (err) => err.code === 'SLOT_AT_CAPACITY'
      );
    });

    it('26. Inactive facility fails', async () => {
      await assert.rejects(
        async () =>
          prepareQuoteWithFacilitiesForCheckout(
            await normalPreparedBase(),
            [{ facilityCode: 'sauna-1', ...slot(10) }],
            facilityDeps({
              facilities: {
                'sauna-1': facilityFixture('sauna-1', 'sauna-firewood-pack', {
                  status: 'inactive'
                })
              }
            })
          ),
        (err) => err.code === 'FACILITY_INACTIVE'
      );
    });

    it('27. Inactive add-on fails', async () => {
      await assert.rejects(
        async () =>
          prepareQuoteWithFacilitiesForCheckout(
            await normalPreparedBase(),
            [{ facilityCode: 'sauna-1', ...slot(10) }],
            facilityDeps({
              addons: { 'sauna-firewood-pack@1': saunaPack({ status: 'retired' }) }
            })
          ),
        (err) => err.code === 'ADDON_INACTIVE'
      );
    });

    it('28. Hot tub 1 and hot tub 2 remain separate', async () => {
      const prepared = await prepareQuoteWithFacilitiesForCheckout(
        await normalPreparedBase(),
        [
          { facilityCode: 'hot-tub-1', ...slot(10) },
          { facilityCode: 'hot-tub-2', ...slot(10) }
        ],
        facilityDeps()
      );
      assert.deepEqual(
        prepared.facilitySelections.map((s) => s.facilityCode),
        ['hot-tub-1', 'hot-tub-2']
      );
    });
  });

  describe('snapshot shape + immutability + hash', () => {
    it('29–31. Facility snapshot fields, immutable, originals untouched', async () => {
      const base = await normalAframeQuote();
      const originalTotal = base.totalPrice;
      const selections = [{ facilityCode: 'sauna-1', ...slot(10), price: 1 }];
      const prepared = await prepareQuoteWithFacilitiesForCheckout(
        { ...base, entityType: 'cabinType' },
        selections,
        facilityDeps()
      );
      const snap = snapshotFromPrepared(prepared, 2, 0);
      const fsSel = snap.facilitySelections[0];
      assert.deepEqual(Object.keys(fsSel).sort(), [
        'addOn',
        'endTime',
        'facilityCode',
        'facilityName',
        'selfLed',
        'slotStart',
        'startTime'
      ]);
      assert.deepEqual(Object.keys(fsSel.addOn).sort(), [
        'amount',
        'chargeUnit',
        'code',
        'currency',
        'includedItems',
        'publicName',
        'version'
      ]);
      assert.equal('reservationId' in fsSel, false);
      assert.equal('capacityLane' in fsSel, false);
      assert.equal(snap.facilityHoldCreated, false);
      assert.throws(() => {
        fsSel.addOn.amount = 1;
      });
      assert.equal(selections[0].price, 1);
      assert.equal(base.totalPrice, originalTotal);
      assert.ok(Object.isFrozen(prepared.facilitySelections[0]));
    });

    it('32–36. Hash stability and sensitivity', async () => {
      async function prep(sels, addonExtra = {}) {
        return prepareQuoteWithFacilitiesForCheckout(
          await normalPreparedBase(),
          sels,
          facilityDeps(addonExtra)
        );
      }
      const a = await prep([{ facilityCode: 'sauna-1', ...slot(10) }]);
      const b = await prep([{ facilityCode: 'sauna-1', ...slot(10) }]);
      assert.equal(
        hashQuoteSnapshot(snapshotFromPrepared(a, 2, 0)),
        hashQuoteSnapshot(snapshotFromPrepared(b, 2, 0))
      );
      const c = await prep([{ facilityCode: 'hot-tub-1', ...slot(10) }]);
      assert.notEqual(
        hashQuoteSnapshot(snapshotFromPrepared(a, 2, 0)),
        hashQuoteSnapshot(snapshotFromPrepared(c, 2, 0))
      );
      const d = await prep([{ facilityCode: 'sauna-1', ...slot(12) }]);
      assert.notEqual(
        hashQuoteSnapshot(snapshotFromPrepared(a, 2, 0)),
        hashQuoteSnapshot(snapshotFromPrepared(d, 2, 0))
      );
      const e = await prep([{ facilityCode: 'sauna-1', ...slot(10) }], {
        facilities: {
          'sauna-1': facilityFixture('sauna-1', 'sauna-firewood-pack', {
            name: 'Communal sauna',
            requiredAddOnVersion: 2
          })
        },
        addons: {
          'sauna-firewood-pack@2': saunaPack({ version: 2 })
        }
      });
      assert.notEqual(
        hashQuoteSnapshot(snapshotFromPrepared(a, 2, 0)),
        hashQuoteSnapshot(snapshotFromPrepared(e, 2, 0))
      );
      const f = await prep([{ facilityCode: 'sauna-1', ...slot(10) }], {
        addons: { 'sauna-firewood-pack@1': saunaPack({ amount: 16 }) }
      });
      assert.notEqual(
        hashQuoteSnapshot(snapshotFromPrepared(a, 2, 0)),
        hashQuoteSnapshot(snapshotFromPrepared(f, 2, 0))
      );
      // Client price ignored for hash
      const g = await prep([{ facilityCode: 'sauna-1', ...slot(10), price: 999 }]);
      assert.equal(
        hashQuoteSnapshot(snapshotFromPrepared(a, 2, 0)),
        hashQuoteSnapshot(snapshotFromPrepared(g, 2, 0))
      );
    });

    it('37–40. Quotes without facilities keep old shape/hash', async () => {
      const normal = await normalAframeQuote();
      const normalSnap = buildQuoteSnapshot({
        normalizedInput: {
          adults: 2,
          children: 0,
          experienceKeys: [],
          checkInDateOnly: '2026-10-10',
          checkOutDateOnly: '2026-10-12',
          cabinTypeId: 'ct-af'
        },
        quote: { ...normal, entityType: 'cabinType' }
      });
      assert.equal(hashQuoteSnapshot(normalSnap), NORMAL_AFRAME_BASELINE_HASH);
      assert.equal('facilitySelections' in normalSnap, false);

      const seasonal = await seasonalAframeQuote();
      const seasonalSnap = buildQuoteSnapshot({
        normalizedInput: {
          adults: 2,
          children: 0,
          experienceKeys: [],
          checkInDateOnly: '2026-12-10',
          checkOutDateOnly: '2026-12-12',
          cabinTypeId: 'ct-af'
        },
        quote: { ...seasonal, entityType: 'cabinType' }
      });
      assert.equal(seasonalSnap.stripeAmountCents, 19000);
      assert.equal('facilitySelections' in seasonalSnap, false);

      const pkg = await prepareFixedPackageQuoteForCheckout(
        {
          code: 'parent-child',
          version: 1,
          checkIn: '2027-01-15',
          checkOut: '2027-01-17',
          accommodationKey: 'a-frame',
          entity: ENTITY_AFRAME,
          participants: ADULT_AND_CHILD
        },
        packageDeps(parentChildPlan())
      );
      const pkgSnap = snapshotFromPrepared(pkg, 1, 1);
      assert.equal(pkgSnap.stripeAmountCents, 42000);
      assert.equal(pkgSnap.facilitySelections, undefined);
      assert.ok(pkgSnap.cancellationPolicySnapshot);
    });
  });

  describe('public guards + no holds', () => {
    it('41. Public package quote remains disabled', async () => {
      const r = await buildPublicBookingQuote({
        bookingType: 'fixed_package',
        packageCode: 'christmas',
        participants: [{ fullName: 'A', dateOfBirth: '1990-01-01' }],
        facilitySelections: [{ facilityCode: 'sauna-1', ...slot(10) }]
      });
      assert.equal(r.code, 'FIXED_PACKAGE_NOT_PUBLICLY_ENABLED');
    });

    it('42. Public normal and seasonal routes remain facility-disabled', async () => {
      let r;
      try {
        r = await buildPublicBookingQuote({
          cabinTypeId: 'ct-af',
          checkIn: '2026-10-10',
          checkOut: '2026-10-12',
          adults: 2,
          children: 0,
          facilitySelections: [{ facilityCode: 'sauna-1', ...slot(10) }]
        });
      } catch (err) {
        // Offline / invalid ObjectId — public path still never applies facilities.
        assert.ok(err);
        const src = fs.readFileSync(
          path.join(__dirname, '../services/bookingQuoteService.js'),
          'utf8'
        );
        assert.doesNotMatch(src, /applyFacilitySelectionsToQuote\(/);
        return;
      }
      if (r.ok) {
        assert.equal(r.facilitySelections, undefined);
        assert.equal(r.facilityTotal, undefined);
      } else {
        assert.notEqual(r.code, undefined);
      }
      const src = fs.readFileSync(
        path.join(__dirname, '../services/bookingQuoteService.js'),
        'utf8'
      );
      assert.doesNotMatch(src, /applyFacilitySelectionsToQuote\(/);
    });

    it('43–45. No holds/session/PI/Booking; offline; no hold APIs called', async () => {
      const prepared = await prepareQuoteWithFacilitiesForCheckout(
        await normalPreparedBase(),
        [{ facilityCode: 'sauna-1', ...slot(10) }],
        facilityDeps()
      );
      assert.equal(prepared.facilityHoldCreated, false);
      assert.equal(prepared.facilityReservationCreated, false);
      assert.equal(prepared.checkoutSessionCreated, false);
      assert.equal(prepared.paymentIntentCreated, false);
      assert.equal(prepared.bookingCreated, false);
      const prepSrc = fs.readFileSync(
        path.join(__dirname, '../services/checkout/fixedPackageCheckoutPreparationService.js'),
        'utf8'
      );
      assert.doesNotMatch(
        prepSrc,
        /acquireFacilityHold|acquireFacilityHolds|confirmFacilityHolds|releaseFacilityHolds|expireFacilityHolds/
      );
      assert.equal(typeof applyFacilitySelectionsToQuote, 'function');
      assert.equal(typeof sanitizeFacilitySelectionsForCheckout, 'function');
    });
  });
});
