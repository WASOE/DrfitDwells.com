/**
 * B0 — Characterization lock for website-wide normal accommodation pricing.
 *
 * Calls real exports from server/services/pricingService.js.
 * No Mongo, no network, no production env, no Winter Village modules.
 * Production money unit: euros (Number), rounded to 2 decimal places — not integer cents.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  calculateNightlyLodgingRate,
  calculateBaseLodgingPrice,
  calculateCabinPriceBreakdown,
  calculateCabinPrice,
  humanGuestCount
} = require('../services/pricingService');

/** CabinType-shaped fixture: multi-unit A-frames (€60 / night, flat). */
const aFrameCabinType = {
  name: 'A-Frame',
  pricePerNight: 60,
  pricingModel: 'per_night',
  capacity: 2,
  minGuests: 1
};

/** Cabin-shaped fixture: single-unit Luxury Cabin (€85 / night, flat). */
const luxuryCabin = {
  name: 'Luxury Cabin',
  pricePerNight: 85,
  pricingModel: 'per_night',
  capacity: 2,
  minGuests: 1
};

/** Cabin-shaped fixture: Stone House base_plus_extra (€75 incl. 3, +€25 / extra guest / night, max 6). */
const stoneHouseCabin = {
  name: 'Stone House',
  pricePerNight: 75,
  pricingModel: 'base_plus_extra',
  includedGuests: 3,
  extraGuestPricePerNight: 25,
  capacity: 6,
  minGuests: 1
};

const CI_2N = '2026-06-10';
const CO_2N = '2026-06-12'; // 2 nights
const CO_3N = '2026-06-13'; // 3 nights

/** Included lodging for a 2-night Stone House stay at ≤3 guests (€75 × 2). */
const STONE_2N_INCLUDED_TOTAL = 150;

function assertEuro(actual, expected, label) {
  assert.equal(typeof actual, 'number', `${label}: expected Number (euros), got ${typeof actual}`);
  assert.equal(actual, expected, `${label}: expected ${expected}, got ${actual}`);
}

describe('B0 normal pricing baseline characterization', () => {
  describe('money representation', () => {
    it('returns euros as Number (not integer cents)', () => {
      const b = calculateCabinPriceBreakdown(aFrameCabinType, CI_2N, CO_2N, 2, 0);
      assertEuro(b.baseLodgingPrice, 120, 'A-frame lodging');
      assert.notEqual(b.baseLodgingPrice, 12000, 'must not be integer cents');
    });

    it('rounds non-integer lodging to two decimal places via production Math.round', () => {
      // Input: per_night entity, pricePerNight 33.333, check-in 2026-06-10 → check-out 2026-06-12 (2 nights).
      // Raw product: 2 × 33.333 = 66.666. Production: Math.round(66.666 * 100) / 100 → 66.67.
      const fractionalEntity = { pricePerNight: 33.333, pricingModel: 'per_night' };
      assertEuro(
        calculateBaseLodgingPrice(fractionalEntity, CI_2N, CO_2N, 2, 0),
        66.67,
        '2 × €33.333 rounded lodging'
      );
    });
  });

  describe('Standard A-frame (CabinType, per_night €60, 2 guests, 2 nights)', () => {
    it('lodging total €120; extra guest charge €0; breakdown consistent', () => {
      assertEuro(calculateNightlyLodgingRate(aFrameCabinType, 2, 0), 60, 'nightly');
      assertEuro(calculateBaseLodgingPrice(aFrameCabinType, CI_2N, CO_2N, 2, 0), 120, 'base lodging');

      const b = calculateCabinPriceBreakdown(aFrameCabinType, CI_2N, CO_2N, 2, 0, [], {});
      assertEuro(b.baseLodgingPrice, 120, 'breakdown.baseLodgingPrice');
      assertEuro(b.extrasTotal, 0, 'breakdown.extrasTotal');
      assertEuro(b.totalPrice, 120, 'breakdown.totalPrice');
      assert.equal(b.totalNights, 2);
      assert.deepEqual(b.experienceKeysUsed, []);

      const c = calculateCabinPrice(aFrameCabinType, CI_2N, CO_2N, 2, 0);
      assertEuro(c.totalPrice, 120, 'calculateCabinPrice.totalPrice');
      assert.equal(c.totalNights, 2);
    });
  });

  describe('Standard Luxury Cabin (Cabin, per_night €85, 2 guests, 2 nights)', () => {
    it('lodging total €170; extra guest charge €0', () => {
      assertEuro(calculateNightlyLodgingRate(luxuryCabin, 2, 0), 85, 'nightly');
      assertEuro(calculateBaseLodgingPrice(luxuryCabin, CI_2N, CO_2N, 2, 0), 170, 'base lodging');

      const b = calculateCabinPriceBreakdown(luxuryCabin, CI_2N, CO_2N, 2, 0);
      assertEuro(b.baseLodgingPrice, 170, 'breakdown.baseLodgingPrice');
      assertEuro(b.extrasTotal, 0, 'breakdown.extrasTotal');
      assertEuro(b.totalPrice, 170, 'breakdown.totalPrice');
      assert.equal(b.totalNights, 2);
    });
  });

  describe('Standard Stone House (Cabin, base_plus_extra, 2 nights)', () => {
    it('guest matrix: nightly, 2-night total, and extra above €150', () => {
      const cases = [
        { guests: 3, nightly: 75, total: 150, extraAbove150: 0 },
        { guests: 4, nightly: 100, total: 200, extraAbove150: 50 },
        { guests: 5, nightly: 125, total: 250, extraAbove150: 100 },
        { guests: 6, nightly: 150, total: 300, extraAbove150: 150 }
      ];
      for (const { guests, nightly, total, extraAbove150 } of cases) {
        const actualNightly = calculateNightlyLodgingRate(stoneHouseCabin, guests, 0);
        const actualTotal = calculateBaseLodgingPrice(stoneHouseCabin, CI_2N, CO_2N, guests, 0);
        assertEuro(actualNightly, nightly, `Stone ${guests} guests nightly`);
        assertEuro(actualTotal, total, `Stone ${guests} guests 2-night total`);
        assertEuro(actualTotal - STONE_2N_INCLUDED_TOTAL, extraAbove150, `Stone ${guests} extra above €150`);

        const b = calculateCabinPriceBreakdown(stoneHouseCabin, CI_2N, CO_2N, guests, 0);
        assertEuro(b.baseLodgingPrice, total, `Stone ${guests} breakdown.baseLodgingPrice`);
        assertEuro(b.extrasTotal, 0, `Stone ${guests} extrasTotal`);
        assertEuro(b.totalPrice, total, `Stone ${guests} totalPrice`);
        assert.equal(b.totalNights, 2);
      }
    });

    it('humanGuestCount treats adults+children as lodging guests', () => {
      assert.equal(humanGuestCount(2, 1), 3);
      assertEuro(
        calculateBaseLodgingPrice(stoneHouseCabin, CI_2N, CO_2N, 2, 1),
        150,
        '2 adults + 1 child = 3 included'
      );
      assertEuro(
        calculateBaseLodgingPrice(stoneHouseCabin, CI_2N, CO_2N, 3, 1),
        200,
        '3 adults + 1 child = 4 guests'
      );
    });
  });

  describe('Stay duration scaling (2 vs 3 nights)', () => {
    it('A-frame per_night scales linearly', () => {
      assertEuro(calculateBaseLodgingPrice(aFrameCabinType, CI_2N, CO_2N, 2, 0), 120, 'A-frame 2n');
      assertEuro(calculateBaseLodgingPrice(aFrameCabinType, CI_2N, CO_3N, 2, 0), 180, 'A-frame 3n');
      assert.equal(calculateCabinPriceBreakdown(aFrameCabinType, CI_2N, CO_3N, 2, 0).totalNights, 3);
    });

    it('Luxury Cabin per_night scales linearly', () => {
      assertEuro(calculateBaseLodgingPrice(luxuryCabin, CI_2N, CO_2N, 2, 0), 170, 'Lux 2n');
      assertEuro(calculateBaseLodgingPrice(luxuryCabin, CI_2N, CO_3N, 2, 0), 255, 'Lux 3n');
    });

    it('Stone House base_plus_extra scales linearly (3 and 4 guests)', () => {
      assertEuro(calculateBaseLodgingPrice(stoneHouseCabin, CI_2N, CO_2N, 3, 0), 150, 'Stone 3g 2n');
      assertEuro(calculateBaseLodgingPrice(stoneHouseCabin, CI_2N, CO_3N, 3, 0), 225, 'Stone 3g 3n');
      assertEuro(calculateBaseLodgingPrice(stoneHouseCabin, CI_2N, CO_2N, 4, 0), 200, 'Stone 4g 2n');
      assertEuro(calculateBaseLodgingPrice(stoneHouseCabin, CI_2N, CO_3N, 4, 0), 300, 'Stone 4g 3n');
    });
  });

  describe('Multi-unit CabinType vs single-unit Cabin fixtures', () => {
    it('same generic service prices CabinType A-frame and Cabin Luxury/Stone', () => {
      assertEuro(calculateBaseLodgingPrice(aFrameCabinType, CI_2N, CO_2N, 2, 0), 120, 'CabinType A-frame 2n');
      assertEuro(calculateNightlyLodgingRate(aFrameCabinType, 2, 0), 60, 'CabinType A-frame nightly');
      assertEuro(calculateBaseLodgingPrice(luxuryCabin, CI_2N, CO_2N, 2, 0), 170, 'Cabin Luxury 2n');
      assertEuro(calculateNightlyLodgingRate(luxuryCabin, 2, 0), 85, 'Cabin Luxury nightly');
      assertEuro(calculateBaseLodgingPrice(stoneHouseCabin, CI_2N, CO_2N, 3, 0), 150, 'Cabin Stone 2n');
      assertEuro(calculateNightlyLodgingRate(stoneHouseCabin, 3, 0), 75, 'Cabin Stone nightly');
      assertEuro(calculateBaseLodgingPrice(stoneHouseCabin, CI_2N, CO_2N, 4, 0), 200, 'Cabin Stone 4g 2n');
    });
  });

  describe('Existing romanticSetup extra (€30)', () => {
    it('adds €30 to extrasTotal without changing lodging', () => {
      const plain = calculateCabinPriceBreakdown(aFrameCabinType, CI_2N, CO_2N, 2, 0, [], {});
      const withRomance = calculateCabinPriceBreakdown(aFrameCabinType, CI_2N, CO_2N, 2, 0, [], {
        romanticSetup: true
      });
      assertEuro(plain.baseLodgingPrice, 120, 'plain lodging');
      assertEuro(withRomance.baseLodgingPrice, 120, 'romantic lodging unchanged');
      assertEuro(withRomance.extrasTotal, 30, 'romantic extras');
      assertEuro(withRomance.totalPrice, 150, 'romantic total');
    });
  });

  describe('Normal-booking isolation (entity fields only)', () => {
    it('ignores winterVillage / ratePlanId / package-shaped opts; uses entity pricing fields only', () => {
      const baseline = calculateCabinPriceBreakdown(stoneHouseCabin, CI_2N, CO_2N, 4, 0, [], {});
      const polluted = calculateCabinPriceBreakdown(stoneHouseCabin, CI_2N, CO_2N, 4, 0, [], {
        winterVillage: { productId: 'stay', accommodationId: 'stone-house', totalCents: 99999 },
        ratePlanId: 'winter-stay-2026',
        packageData: { id: 'christmas', price: 999 },
        package: { id: 'parent-child' }
      });
      assertEuro(baseline.baseLodgingPrice, 200, 'baseline lodging');
      assertEuro(baseline.totalPrice, 200, 'baseline total');
      assertEuro(polluted.totalPrice, 200, 'polluted explicit total');
      assert.equal(polluted.baseLodgingPrice, baseline.baseLodgingPrice);
      assert.equal(polluted.extrasTotal, baseline.extrasTotal);
      assert.equal(polluted.totalPrice, baseline.totalPrice);
      assert.equal(polluted.totalNights, baseline.totalNights);
    });

    it('empty experienceKeys leave lodging-only total', () => {
      const b = calculateCabinPriceBreakdown(luxuryCabin, CI_2N, CO_2N, 2, 0, [], {});
      assertEuro(b.totalPrice, 170, 'no experiences');
      assert.deepEqual(b.experienceKeysUsed, []);
    });
  });
});
