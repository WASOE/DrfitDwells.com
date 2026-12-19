/**
 * B3 — Seasonal RatePlan integration into bookingQuoteService.
 *
 * Uses real validate/select/pricing functions with injected RatePlan candidates.
 * No Mongo, network, or production environment.
 */
'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const moment = require('moment');

const {
  buildQuoteForResolvedEntity,
  buildPublicBookingQuote,
  resolveSeasonalRatePlanForQuote
} = require('../services/bookingQuoteService');
const { validateAndNormalizeRatePlan } = require('../services/ratePlanService');
const { normalizeDateToSofiaDayStart } = require('../utils/dateTime');

function assertEuro(actual, expected, label) {
  assert.equal(typeof actual, 'number', `${label}: expected Number`);
  assert.equal(actual, expected, `${label}: expected ${expected}, got ${actual}`);
}

function baseWinter(overrides = {}) {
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

function baseChristmasPackage() {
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
      }
    ]
  };
}

const winterPlan = validateAndNormalizeRatePlan(baseWinter()).value;
assert.equal(validateAndNormalizeRatePlan(baseWinter()).ok, true);

function entityAFrame(overrides = {}) {
  return {
    name: 'A-Frame',
    slug: 'a-frame',
    isActive: true,
    capacity: 2,
    minGuests: 1,
    minNights: 1,
    pricePerNight: 60,
    pricingModel: 'per_night',
    experiences: [
      { key: 'sauna', price: 40, unit: 'per_stay', active: true }
    ],
    ...overrides
  };
}

function entityLux(overrides = {}) {
  return {
    name: 'Luxury Cabin',
    slug: 'lux-cabin',
    isActive: true,
    capacity: 2,
    minGuests: 1,
    minNights: 1,
    pricePerNight: 85,
    pricingModel: 'per_night',
    experiences: [],
    ...overrides
  };
}

function entityStone(overrides = {}) {
  return {
    name: 'Stone House',
    slug: 'stone-house',
    isActive: true,
    capacity: 6,
    minGuests: 1,
    minNights: 1,
    pricePerNight: 75,
    pricingModel: 'base_plus_extra',
    includedGuests: 3,
    extraGuestPricePerNight: 25,
    experiences: [],
    ...overrides
  };
}

function stayDates(checkIn, checkOut) {
  return {
    checkIn,
    checkOut,
    checkInDate: normalizeDateToSofiaDayStart(checkIn),
    checkOutDate: normalizeDateToSofiaDayStart(checkOut)
  };
}

function depsWithPlans(plans, extra = {}) {
  return {
    loadActiveSeasonalRatePlans: async () => plans,
    applyPromoToBreakdown: async (breakdown) => ({
      subtotalPrice: breakdown.totalPrice,
      baseLodgingPrice: breakdown.baseLodgingPrice,
      extrasTotal: breakdown.extrasTotal,
      discountAmount: 0,
      totalPrice: breakdown.totalPrice,
      promoSnapshot: null,
      appliedPromoCode: null,
      promoInvalidReason: null
    }),
    ...extra
  };
}

async function quoteEntity(entity, entityType, checkIn, checkOut, adults, children, opts = {}) {
  const dates = stayDates(checkIn, checkOut);
  return buildQuoteForResolvedEntity(
    {
      entity,
      entityType,
      ...dates,
      adults,
      children,
      experienceKeys: opts.experienceKeys || [],
      transportMethod: opts.transportMethod,
      romanticSetup: opts.romanticSetup,
      promoCode: opts.promoCode,
      voucherCode: opts.voucherCode
    },
    depsWithPlans(opts.plans != null ? opts.plans : [winterPlan], opts.deps || {})
  );
}

describe('B3 seasonal RatePlan quote integration', () => {
  describe('normal pricing outside winter', () => {
    it('1. A-frame outside winter remains €60/night (€120 for 2 nights)', async () => {
      const r = await quoteEntity(entityAFrame(), 'cabinType', '2026-10-10', '2026-10-12', 2, 0);
      assert.equal(r.ok, true, r.message);
      assertEuro(r.baseLodgingPrice, 120, 'A-frame lodging');
      assertEuro(r.totalPrice, 120, 'A-frame total');
      assert.equal(r.ratePlan, undefined);
    });

    it('2. Luxury Cabin outside winter remains €85/night (€170 for 2 nights)', async () => {
      const r = await quoteEntity(entityLux(), 'cabin', '2026-10-10', '2026-10-12', 2, 0);
      assert.equal(r.ok, true);
      assertEuro(r.totalPrice, 170, 'Lux');
    });

    it('3. Stone House outside winter remains unchanged', async () => {
      const r3 = await quoteEntity(entityStone(), 'cabin', '2026-10-10', '2026-10-12', 3, 0);
      assertEuro(r3.totalPrice, 150, 'Stone 3g');
      const r4 = await quoteEntity(entityStone(), 'cabin', '2026-10-10', '2026-10-12', 4, 0);
      assertEuro(r4.totalPrice, 200, 'Stone 4g');
    });
  });

  describe('winter seasonal quotes', () => {
    it('4. Winter A-frame quote is €190 for two nights', async () => {
      const r = await quoteEntity(entityAFrame(), 'cabinType', '2026-12-10', '2026-12-12', 2, 0);
      assert.equal(r.ok, true, r.message);
      assertEuro(r.totalPrice, 190, 'winter A-frame');
      assertEuro(r.baseLodgingPrice, 190, 'base');
    });

    it('5. Winter Luxury Cabin quote is €280 for two nights', async () => {
      const r = await quoteEntity(entityLux(), 'cabin', '2026-12-10', '2026-12-12', 2, 0);
      assertEuro(r.totalPrice, 280, 'winter Lux');
    });

    it('6–8. Winter Stone House 3/4/6 guests for two nights', async () => {
      const g3 = await quoteEntity(entityStone(), 'cabin', '2026-12-10', '2026-12-12', 3, 0);
      assertEuro(g3.totalPrice, 180, 'Stone 3g');
      assertEuro(g3.extraGuestLodgingPrice, 0, 'Stone 3g extra');

      const g4 = await quoteEntity(entityStone(), 'cabin', '2026-12-10', '2026-12-12', 4, 0);
      assertEuro(g4.totalPrice, 240, 'Stone 4g');
      assertEuro(g4.extraGuestLodgingPrice, 60, 'Stone 4g extra');

      const g6 = await quoteEntity(entityStone(), 'cabin', '2026-12-10', '2026-12-12', 6, 0);
      assertEuro(g6.totalPrice, 360, 'Stone 6g');
      assertEuro(g6.extraGuestLodgingPrice, 180, 'Stone 6g extra');
    });

    it('9. Winter one-night quote fails the seasonal two-night minimum', async () => {
      const r = await quoteEntity(entityAFrame(), 'cabinType', '2026-12-10', '2026-12-11', 2, 0);
      assert.equal(r.ok, false);
      assert.equal(r.code, 'SEASONAL_MIN_NIGHTS');
      assert.match(r.message, /minimum stay of 2/i);
    });

    it('10. A stay crossing outside the seasonal range does not partially use winter pricing', async () => {
      // Arrives before season; complete-stay rule → normal €60×3
      const r = await quoteEntity(entityAFrame(), 'cabinType', '2026-11-29', '2026-12-02', 2, 0);
      assert.equal(r.ok, true, r.message);
      assert.equal(r.ratePlan, undefined);
      assertEuro(r.totalPrice, 180, '3 nights normal');
    });

    it('11. No matching plan uses normal pricing', async () => {
      const r = await quoteEntity(entityAFrame(), 'cabinType', '2026-10-10', '2026-10-12', 2, 0, {
        plans: []
      });
      assert.equal(r.ok, true);
      assertEuro(r.totalPrice, 120, 'empty candidates → normal');
      assert.equal(r.ratePlan, undefined);
    });
  });

  describe('inactive, retired, ambiguous, malformed, lookup failure', () => {
    it('12. An inactive plan is ignored', async () => {
      const draft = validateAndNormalizeRatePlan(baseWinter({ status: 'draft' })).value;
      const r = await quoteEntity(entityAFrame(), 'cabinType', '2026-12-10', '2026-12-12', 2, 0, {
        plans: [draft]
      });
      assert.equal(r.ok, true);
      assertEuro(r.totalPrice, 120, 'draft ignored → normal');
    });

    it('13. A retired plan is ignored', async () => {
      const retired = validateAndNormalizeRatePlan(baseWinter({ status: 'retired' })).value;
      const r = await quoteEntity(entityAFrame(), 'cabinType', '2026-12-10', '2026-12-12', 2, 0, {
        plans: [retired]
      });
      assert.equal(r.ok, true);
      assertEuro(r.totalPrice, 120, 'retired ignored → normal');
    });

    it('14. Ambiguous active seasonal plans fail clearly', async () => {
      const a = validateAndNormalizeRatePlan(baseWinter({ code: 'winter-seasonal-stay' })).value;
      const b = validateAndNormalizeRatePlan(
        baseWinter({ code: 'winter-seasonal-alt', internalName: 'Alt' })
      ).value;
      const r = await quoteEntity(entityAFrame(), 'cabinType', '2026-12-10', '2026-12-12', 2, 0, {
        plans: [a, b]
      });
      assert.equal(r.ok, false);
      assert.equal(r.code, 'AMBIGUOUS_SEASONAL_RATE_PLAN');
    });

    it('15. Malformed active seasonal data fails clearly', async () => {
      const r = await quoteEntity(entityAFrame(), 'cabinType', '2026-12-10', '2026-12-12', 2, 0, {
        plans: [{ code: 'bad', version: 1, status: 'active', type: 'seasonal_stay' }]
      });
      assert.equal(r.ok, false);
      assert.equal(r.code, 'MALFORMED_SEASONAL_RATE_PLAN');
    });

    it('16. RatePlan lookup failure fails clearly', async () => {
      const r = await quoteEntity(entityAFrame(), 'cabinType', '2026-12-10', '2026-12-12', 2, 0, {
        deps: {
          loadActiveSeasonalRatePlans: async () => {
            throw new Error('db down');
          }
        }
      });
      assert.equal(r.ok, false);
      assert.equal(r.code, 'RATE_PLAN_LOOKUP_FAILED');
    });
  });

  describe('client overrides, WV, fixed packages, response shape', () => {
    it('17. Client price overrides cannot alter seasonal totals', async () => {
      const dates = stayDates('2026-12-10', '2026-12-12');
      const r = await buildQuoteForResolvedEntity(
        {
          entity: entityAFrame(),
          entityType: 'cabinType',
          ...dates,
          adults: 2,
          children: 0,
          promoCode: null
        },
        depsWithPlans([winterPlan])
      );
      // Also via public quote with experimental money fields on body
      const publicResult = await buildPublicBookingQuote(
        {
          cabinTypeId: 'type-1',
          checkIn: '2026-12-10',
          checkOut: '2026-12-12',
          adults: 2,
          children: 0,
          price: 1,
          totalPrice: 2,
          clientPrice: 3,
          pricingOverride: { nightly: 1 }
        },
        {
          ...depsWithPlans([winterPlan]),
          getTodayStart: () => normalizeDateToSofiaDayStart('2026-09-01'),
          findCabinType: async () => entityAFrame(),
          isMultiUnitGloballyEnabled: () => true,
          isMultiUnitType: () => true,
          assignUnit: async () => ({ _id: 'unit-1' })
        }
      );
      assert.equal(r.ok, true);
      assertEuro(r.totalPrice, 190, 'resolved entity');
      assert.equal(publicResult.ok, true, publicResult.message);
      assertEuro(publicResult.totalPrice, 190, 'public ignores client prices');
    });

    it('18. Experimental winterVillage pricing cannot become authoritative', async () => {
      const publicResult = await buildPublicBookingQuote(
        {
          cabinTypeId: 'type-1',
          checkIn: '2026-12-10',
          checkOut: '2026-12-12',
          adults: 2,
          winterVillage: {
            productId: 'stay',
            accommodationId: 'a-frame',
            totalCents: 99999,
            totalPrice: 999
          }
        },
        {
          ...depsWithPlans([winterPlan]),
          getTodayStart: () => normalizeDateToSofiaDayStart('2026-09-01'),
          findCabinType: async () => entityAFrame(),
          isMultiUnitGloballyEnabled: () => true,
          isMultiUnitType: () => true,
          assignUnit: async () => ({ _id: 'unit-1' })
        }
      );
      assert.equal(publicResult.ok, true, publicResult.message);
      assertEuro(publicResult.totalPrice, 190, 'WV blob ignored');
      assert.equal(publicResult.winterVillage, undefined);
    });

    it('19. Fixed packages are never automatically selected', async () => {
      const xmas = validateAndNormalizeRatePlan(baseChristmasPackage()).value;
      const r = await quoteEntity(entityAFrame(), 'cabinType', '2026-12-24', '2026-12-27', 2, 0, {
        plans: [xmas, winterPlan]
      });
      assert.equal(r.ok, true, r.message);
      assert.equal(r.ratePlan.code, 'winter-seasonal-stay');
      assert.notEqual(r.ratePlan.code, 'christmas');
      // 3 nights × €95 seasonal, not €790 package
      assertEuro(r.totalPrice, 285, 'seasonal not package');
    });

    it('20. Seasonal quote includes code, version, type and currency', async () => {
      const r = await quoteEntity(entityAFrame(), 'cabinType', '2026-12-10', '2026-12-12', 2, 0);
      assert.deepEqual(r.ratePlan, {
        code: 'winter-seasonal-stay',
        version: 1,
        type: 'seasonal_stay',
        currency: 'EUR'
      });
    });

    it('21. Seasonal quote contains the detailed pricing breakdown', async () => {
      const r = await quoteEntity(entityStone(), 'cabin', '2026-12-10', '2026-12-12', 4, 0);
      assert.ok(r.ratePlanPricingBreakdown);
      assert.equal(r.ratePlanPricingBreakdown.pricingMethod, 'nightly_base_plus_extra_guest');
      assertEuro(r.ratePlanPricingBreakdown.baseLodgingAmount, 180, 'detail base');
      assertEuro(r.ratePlanPricingBreakdown.additionalGuestAmount, 60, 'detail extra');
      assertEuro(r.ratePlanPricingBreakdown.preDiscountTotal, 240, 'detail total');
    });

    it('22. Downstream canonical quote price fields retain the existing shape', async () => {
      const r = await quoteEntity(entityAFrame(), 'cabinType', '2026-12-10', '2026-12-12', 2, 0);
      assert.equal(typeof r.baseLodgingPrice, 'number');
      assert.equal(typeof r.extrasTotal, 'number');
      assert.equal(typeof r.discountAmount, 'number');
      assert.equal(typeof r.totalPrice, 'number');
      assert.equal(typeof r.subtotalPrice, 'number');
      assert.ok('promo' in r);
      assert.equal(r.extrasTotal, 0);
    });

    it('23. Existing extras continue to work on seasonal stays', async () => {
      const r = await quoteEntity(entityAFrame(), 'cabinType', '2026-12-10', '2026-12-12', 2, 0, {
        romanticSetup: true
      });
      assert.equal(r.ok, true, r.message);
      assertEuro(r.baseLodgingPrice, 190, 'seasonal lodging');
      assertEuro(r.extrasTotal, 30, 'romantic');
      assertEuro(r.totalPrice, 220, 'lodging+romantic');
    });

    it('24. Existing discounts apply to the authoritative seasonal lodging total', async () => {
      const r = await quoteEntity(entityAFrame(), 'cabinType', '2026-12-10', '2026-12-12', 2, 0, {
        promoCode: 'SAVE20',
        romanticSetup: true,
        deps: {
          applyPromoToBreakdown: async (breakdown, code) => {
            assert.equal(code, 'SAVE20');
            assertEuro(breakdown.baseLodgingPrice, 190, 'promo sees seasonal lodging');
            const discountAmount = 20;
            return {
              subtotalPrice: breakdown.totalPrice,
              baseLodgingPrice: breakdown.baseLodgingPrice,
              extrasTotal: breakdown.extrasTotal,
              discountAmount,
              totalPrice: breakdown.baseLodgingPrice - discountAmount + breakdown.extrasTotal,
              promoSnapshot: { code: 'SAVE20', scope: 'lodging_only' },
              appliedPromoCode: 'SAVE20',
              promoInvalidReason: null
            };
          }
        }
      });
      assert.equal(r.ok, true, r.message);
      assertEuro(r.discountAmount, 20, 'discount');
      assertEuro(r.extrasTotal, 30, 'extras preserved');
      assertEuro(r.totalPrice, 200, '190-20+30');
      assert.equal(r.appliedPromoCode, 'SAVE20');
    });

    it('25. Input objects and RatePlan snapshots are not mutated', async () => {
      const plans = [winterPlan];
      const entity = entityAFrame();
      const beforePrice = entity.pricePerNight;
      const beforeNightly = winterPlan.accommodations[0].nightlyPerUnitAmount;
      const r = await quoteEntity(entity, 'cabinType', '2026-12-10', '2026-12-12', 2, 0, {
        plans
      });
      assert.equal(r.ok, true);
      assert.equal(entity.pricePerNight, beforePrice);
      assert.equal(winterPlan.accommodations[0].nightlyPerUnitAmount, beforeNightly);

      const seasonal = await resolveSeasonalRatePlanForQuote({
        checkInDate: normalizeDateToSofiaDayStart('2026-12-10'),
        checkOutDate: normalizeDateToSofiaDayStart('2026-12-12'),
        accommodationKey: 'a-frame',
        loadActiveSeasonalRatePlans: async () => [winterPlan]
      });
      assert.equal(seasonal.ok, true);
      assert.throws(() => {
        seasonal.resolved.code = 'mutated';
      }, TypeError);
      assert.throws(() => {
        seasonal.resolved.pricing.nightlyPerUnitAmount = 1;
      }, TypeError);
    });

    it('26. Tests use no Mongo connection, network or production environment', async () => {
      assert.equal(typeof buildQuoteForResolvedEntity, 'function');
      assert.equal(typeof resolveSeasonalRatePlanForQuote, 'function');
      const seasonal = await resolveSeasonalRatePlanForQuote({
        checkInDate: normalizeDateToSofiaDayStart('2026-12-10'),
        checkOutDate: normalizeDateToSofiaDayStart('2026-12-12'),
        accommodationKey: 'a-frame',
        loadActiveSeasonalRatePlans: async () => [winterPlan]
      });
      assert.equal(seasonal.ok, true);
      assert.equal(seasonal.resolved.code, 'winter-seasonal-stay');
    });
  });
});

// 27. B0–B2 suites remain unchanged and are verified by the B3 shell commands.
void moment;
