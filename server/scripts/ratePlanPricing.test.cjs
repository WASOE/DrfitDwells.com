/**
 * B2 — RatePlan pricing engine tests (additive path on pricingService).
 *
 * Resolved snapshots come from ratePlanService (validate + select/resolve).
 * No Mongo, network, or production environment.
 */
'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  calculateBaseLodgingPrice,
  calculateCabinPriceBreakdown,
  calculateRatePlanPriceBreakdown,
  calculateAuthoritativePriceBreakdown,
  PricingError,
  roundEuro
} = require('../services/pricingService');

const {
  validateAndNormalizeRatePlan,
  selectSeasonalRatePlan,
  resolveFixedPackage
} = require('../services/ratePlanService');

function assertEuro(actual, expected, label) {
  assert.equal(typeof actual, 'number', `${label}: expected Number`);
  assert.equal(actual, expected, `${label}: expected ${expected}, got ${actual}`);
}

function baseSeasonalWinter(overrides = {}) {
  return {
    code: 'winter-seasonal-stay',
    internalName: 'Winter seasonal stay 2026-27',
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
      },
      {
        accommodationKey: 'lux-cabin',
        entityType: 'cabin',
        pricingMethod: 'nightly_per_unit',
        nightlyPerUnitAmount: 140
      },
      {
        accommodationKey: 'stone-house',
        entityType: 'cabin',
        pricingMethod: 'nightly_base_plus_extra_guest',
        nightlyPerUnitAmount: 90,
        includedGuests: 3,
        additionalGuestNightlyAmount: 30
      }
    ],
    ...overrides
  };
}

function baseParentChild(version, arrival, departure, overrides = {}) {
  return {
    code: 'parent-child',
    internalName: `Parent & Child ${arrival}`,
    version,
    status: 'active',
    type: 'fixed_package',
    currency: 'EUR',
    packageArrivalDate: arrival,
    packageDepartureDate: departure,
    minNights: 2,
    inventoryMode: 'exclusive',
    requiresFullPayment: true,
    cancellationPolicyCode: 'parent-child-package',
    cancellationPolicyVersion: 1,
    inclusions: [],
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
    ],
    ...overrides
  };
}

function baseChristmas(overrides = {}) {
  return {
    code: 'christmas',
    internalName: 'Christmas package 2026',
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
    inclusions: [],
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
    ],
    ...overrides
  };
}

const PLANS = [
  validateAndNormalizeRatePlan(baseSeasonalWinter()).value,
  validateAndNormalizeRatePlan(baseParentChild(1, '2027-01-15', '2027-01-17')).value,
  validateAndNormalizeRatePlan(baseChristmas()).value
];

assert.equal(validateAndNormalizeRatePlan(baseSeasonalWinter()).ok, true);
assert.equal(validateAndNormalizeRatePlan(baseParentChild(1, '2027-01-15', '2027-01-17')).ok, true);
assert.equal(validateAndNormalizeRatePlan(baseChristmas()).ok, true);

function resolveWinter(accommodationKey, checkIn, checkOut) {
  const result = selectSeasonalRatePlan({
    plans: PLANS,
    checkIn,
    checkOut,
    accommodationKey
  });
  assert.equal(result.ok, true, result.message || 'expected seasonal resolve');
  return result.resolved;
}

function resolveParentChild(accommodationKey) {
  const result = resolveFixedPackage({
    plans: PLANS,
    code: 'parent-child',
    version: 1,
    checkIn: '2027-01-15',
    checkOut: '2027-01-17',
    accommodationKey
  });
  assert.equal(result.ok, true);
  return result.resolved;
}

function resolveChristmas(accommodationKey) {
  const result = resolveFixedPackage({
    plans: PLANS,
    code: 'christmas',
    version: 1,
    checkIn: '2026-12-24',
    checkOut: '2026-12-27',
    accommodationKey
  });
  assert.equal(result.ok, true);
  return result.resolved;
}

const normalAFrame = {
  name: 'A-Frame',
  pricePerNight: 60,
  pricingModel: 'per_night'
};
const normalLux = {
  name: 'Luxury Cabin',
  pricePerNight: 85,
  pricingModel: 'per_night'
};
const normalStone = {
  name: 'Stone House',
  pricePerNight: 75,
  pricingModel: 'base_plus_extra',
  includedGuests: 3,
  extraGuestPricePerNight: 25
};

const CI_2N = '2026-06-10';
const CO_2N = '2026-06-12';

describe('B2 RatePlan pricing engine', () => {
  describe('existing normal pricing unchanged', () => {
    it('1. normal A-frame remains €120 for two nights', () => {
      assertEuro(calculateBaseLodgingPrice(normalAFrame, CI_2N, CO_2N, 2, 0), 120, 'A-frame');
    });

    it('2. normal Luxury Cabin remains €170 for two nights', () => {
      assertEuro(calculateBaseLodgingPrice(normalLux, CI_2N, CO_2N, 2, 0), 170, 'Lux');
    });

    it('3. normal Stone House pricing remains unchanged', () => {
      assertEuro(calculateBaseLodgingPrice(normalStone, CI_2N, CO_2N, 3, 0), 150, 'Stone 3g');
      assertEuro(calculateBaseLodgingPrice(normalStone, CI_2N, CO_2N, 4, 0), 200, 'Stone 4g');
      assertEuro(calculateBaseLodgingPrice(normalStone, CI_2N, CO_2N, 6, 0), 300, 'Stone 6g');
    });

    it('4. authoritative dispatcher uses normal pricing when no RatePlan exists', () => {
      const b = calculateAuthoritativePriceBreakdown({
        entity: normalAFrame,
        checkIn: CI_2N,
        checkOut: CO_2N,
        adults: 2,
        children: 0,
        resolvedRatePlan: null
      });
      assertEuro(b.baseLodgingPrice, 120, 'dispatcher normal lodging');
      assertEuro(b.totalPrice, 120, 'dispatcher normal total');
      assert.equal(b.ratePlanCode, undefined);
    });
  });

  describe('winter seasonal RatePlan pricing', () => {
    it('A-frame 2 nights = €190; 3 nights = €285', () => {
      const two = calculateRatePlanPriceBreakdown(
        resolveWinter('a-frame', '2026-12-10', '2026-12-12'),
        { adults: 2 }
      );
      assertEuro(two.totalPrice, 190, 'A-frame 2n');
      assertEuro(two.baseLodgingAmount, 190, 'A-frame 2n base');
      assertEuro(two.additionalGuestAmount, 0, 'A-frame extra');
      assert.equal(two.numberOfNights, 2);
      assert.equal(two.pricingMethod, 'nightly_per_unit');

      const three = calculateRatePlanPriceBreakdown(
        resolveWinter('a-frame', '2026-12-10', '2026-12-13'),
        { adults: 2 }
      );
      assertEuro(three.totalPrice, 285, 'A-frame 3n');
      assert.equal(three.numberOfNights, 3);
    });

    it('Luxury Cabin 2 nights = €280', () => {
      const b = calculateRatePlanPriceBreakdown(
        resolveWinter('lux-cabin', '2026-12-10', '2026-12-12'),
        { adults: 2 }
      );
      assertEuro(b.totalPrice, 280, 'Lux 2n');
      assertEuro(b.baseLodgingAmount, 280, 'Lux base');
    });

    it('Stone House 3/4/6 guests for 2 nights with base and extra portions', () => {
      const g3 = calculateRatePlanPriceBreakdown(
        resolveWinter('stone-house', '2026-12-10', '2026-12-12'),
        { adults: 3 }
      );
      assertEuro(g3.totalPrice, 180, 'Stone 3g total');
      assertEuro(g3.baseLodgingAmount, 180, 'Stone 3g base');
      assertEuro(g3.additionalGuestAmount, 0, 'Stone 3g extra');

      const g4 = calculateRatePlanPriceBreakdown(
        resolveWinter('stone-house', '2026-12-10', '2026-12-12'),
        { adults: 4 }
      );
      assertEuro(g4.totalPrice, 240, 'Stone 4g total');
      assertEuro(g4.baseLodgingAmount, 180, 'Stone 4g base');
      assertEuro(g4.additionalGuestAmount, 60, 'Stone 4g extra');

      const g6 = calculateRatePlanPriceBreakdown(
        resolveWinter('stone-house', '2026-12-10', '2026-12-12'),
        { adults: 6 }
      );
      assertEuro(g6.totalPrice, 360, 'Stone 6g total');
      assertEuro(g6.baseLodgingAmount, 180, 'Stone 6g base');
      assertEuro(g6.additionalGuestAmount, 180, 'Stone 6g extra');
    });

    it('5. dispatcher uses seasonal pricing when given a resolved seasonal plan', () => {
      const resolved = resolveWinter('a-frame', '2027-01-10', '2027-01-12');
      const b = calculateAuthoritativePriceBreakdown({
        entity: normalAFrame,
        checkIn: '2027-01-10',
        checkOut: '2027-01-12',
        adults: 2,
        resolvedRatePlan: resolved,
        // entity normal price must not win
        price: 1,
        totalPrice: 1
      });
      assert.equal(b.ratePlanCode, 'winter-seasonal-stay');
      assertEuro(b.totalPrice, 190, 'dispatcher seasonal');
    });
  });

  describe('Parent & Child fixed package pricing', () => {
    it('6. fixed per-unit prices are not multiplied by nights', () => {
      const aFrame = calculateRatePlanPriceBreakdown(resolveParentChild('a-frame'), {
        adults: 2
      });
      assertEuro(aFrame.totalPrice, 420, 'PC A-frame');
      assert.equal(aFrame.numberOfNights, 2);
      assert.equal(aFrame.pricingMethod, 'fixed_per_unit');
      assertEuro(aFrame.baseLodgingAmount, 420, 'not × nights');

      const lux = calculateRatePlanPriceBreakdown(resolveParentChild('lux-cabin'), {
        adults: 2
      });
      assertEuro(lux.totalPrice, 520, 'PC Lux');
    });

    it('7. fixed participant prices use explicit participant counts', () => {
      const oneEach = calculateRatePlanPriceBreakdown(resolveParentChild('stone-house'), {
        adults: 1,
        children: 1,
        infants: 0
      });
      assertEuro(oneEach.totalPrice, 310, '1a+1c');
      assertEuro(oneEach.adultAmount, 210, 'adult');
      assertEuro(oneEach.childAmount, 100, 'child');
      assertEuro(oneEach.infantAmount, 0, 'infant amount');

      const twoTwo = calculateRatePlanPriceBreakdown(resolveParentChild('stone-house'), {
        adults: 2,
        children: 2,
        infants: 0
      });
      assertEuro(twoTwo.totalPrice, 620, '2a+2c');
    });

    it('8. a free infant remains in the breakdown and total guest count', () => {
      const withInfant = calculateRatePlanPriceBreakdown(resolveParentChild('stone-house'), {
        adults: 1,
        children: 1,
        infants: 1
      });
      assertEuro(withInfant.totalPrice, 310, '1a+1c+1i');
      assertEuro(withInfant.infantAmount, 0, 'infant €0');
      assert.equal(withInfant.guests.infants, 1);
      assert.equal(withInfant.guests.totalParticipants, 3);
      assert.equal(withInfant.guests.lodgingGuests, 2);
    });
  });

  describe('Christmas fixed package pricing', () => {
    it('Christmas A-frame €790; Lux €950; Stone 2a+1c+1i €800', () => {
      assertEuro(
        calculateRatePlanPriceBreakdown(resolveChristmas('a-frame'), { adults: 2 }).totalPrice,
        790,
        'Xmas A-frame'
      );
      assertEuro(
        calculateRatePlanPriceBreakdown(resolveChristmas('lux-cabin'), { adults: 2 }).totalPrice,
        950,
        'Xmas Lux'
      );
      const stone = calculateRatePlanPriceBreakdown(resolveChristmas('stone-house'), {
        adults: 2,
        children: 1,
        infants: 1
      });
      assertEuro(stone.totalPrice, 800, 'Xmas Stone');
      assertEuro(stone.adultAmount, 640, '2×320');
      assertEuro(stone.childAmount, 160, '1×160');
      assertEuro(stone.infantAmount, 0, 'infant');
      assert.equal(stone.guests.totalParticipants, 4);
      assert.equal(stone.numberOfNights, 3);
    });
  });

  describe('validation, overrides, immutability, money', () => {
    it('9. missing participant counts fail for participant pricing', () => {
      const snap = resolveParentChild('stone-house');
      assert.throws(
        () => calculateRatePlanPriceBreakdown(snap, { children: 1, infants: 0 }),
        (err) => err instanceof PricingError && err.code === 'MISSING_PARTICIPANT_COUNT'
      );
      assert.throws(
        () => calculateRatePlanPriceBreakdown(snap, { adults: 1 }),
        (err) => err instanceof PricingError && err.code === 'MISSING_PARTICIPANT_COUNT'
      );
    });

    it('10. negative or fractional participant counts fail', () => {
      const snap = resolveParentChild('stone-house');
      assert.throws(
        () =>
          calculateRatePlanPriceBreakdown(snap, {
            adults: -1,
            children: 0,
            infants: 0
          }),
        (err) => err instanceof PricingError && err.code === 'INVALID_PARTICIPANT_COUNT'
      );
      assert.throws(
        () =>
          calculateRatePlanPriceBreakdown(snap, {
            adults: 1.5,
            children: 0,
            infants: 0
          }),
        (err) => err instanceof PricingError && err.code === 'INVALID_PARTICIPANT_COUNT'
      );
    });

    it('11. missing accommodation applicability fails', () => {
      const resolved = resolveWinter('a-frame', '2026-12-10', '2026-12-12');
      const broken = {
        ...resolved,
        accommodation: { entityType: 'cabinType' }
      };
      assert.throws(
        () => calculateRatePlanPriceBreakdown(broken, { adults: 2 }),
        (err) => err instanceof PricingError && err.code === 'ACCOMMODATION_NOT_APPLICABLE'
      );
    });

    it('12. unsupported pricing methods fail clearly', () => {
      const resolved = resolveWinter('a-frame', '2026-12-10', '2026-12-12');
      const bad = {
        ...resolved,
        pricing: { ...resolved.pricing, pricingMethod: 'not_a_real_method' }
      };
      assert.throws(
        () => calculateRatePlanPriceBreakdown(bad, { adults: 2 }),
        (err) => err instanceof PricingError && err.code === 'UNSUPPORTED_PRICING_METHOD'
      );
    });

    it('13. client price override fields do not affect the result', () => {
      const resolved = resolveWinter('a-frame', '2026-12-10', '2026-12-12');
      const b = calculateRatePlanPriceBreakdown(resolved, {
        adults: 2,
        price: 1,
        totalPrice: 2,
        nightlyRate: 3,
        clientPrice: 4,
        overridePricing: { nightlyPerUnitAmount: 1 },
        preDiscountTotal: 5
      });
      assertEuro(b.totalPrice, 190, 'ignores client overrides');
    });

    it('14. input snapshots are not mutated', () => {
      const resolved = resolveWinter('lux-cabin', '2026-12-10', '2026-12-12');
      const before = resolved.pricing.nightlyPerUnitAmount;
      calculateRatePlanPriceBreakdown(resolved, { adults: 2, totalPrice: 999 });
      assert.equal(resolved.pricing.nightlyPerUnitAmount, before);
      assert.throws(() => {
        resolved.pricing.nightlyPerUnitAmount = 1;
      }, TypeError);
    });

    it('15. monetary outputs are rounded to two decimals', () => {
      assert.equal(roundEuro(66.666), 66.67);
      const resolved = resolveWinter('a-frame', '2026-12-10', '2026-12-12');
      const fractional = {
        ...resolved,
        pricing: { ...resolved.pricing, nightlyPerUnitAmount: 33.333 }
      };
      const b = calculateRatePlanPriceBreakdown(fractional, { adults: 2 });
      // 33.333 × 2 = 66.666 → 66.67
      assertEuro(b.totalPrice, 66.67, 'rounded total');
      assert.equal(b.totalPrice, roundEuro(b.totalPrice));
    });

    it('16. new service path requires no Mongo, network or production environment', () => {
      assert.equal(typeof calculateRatePlanPriceBreakdown, 'function');
      assert.equal(typeof calculateAuthoritativePriceBreakdown, 'function');
      assert.equal(typeof calculateCabinPriceBreakdown, 'function');
    });
  });
});

// 17. B0, Stone House, and C3 tests remain passing — verified by B2 shell commands.
