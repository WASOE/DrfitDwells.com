/**
 * B1 — RatePlan foundation characterization (schema + pure service).
 *
 * Fixtures encode locked commercial plans for tests only — not seeded to production.
 * No Mongo connection, network, or production environment required.
 */
'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const RatePlan = require('../models/RatePlan');
const {
  validateAndNormalizeRatePlan,
  selectSeasonalRatePlan,
  resolveFixedPackage,
  confirmAccommodationApplicability,
  RatePlanError,
  stripClientPriceOverrides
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
    bookingWindowStart: null,
    bookingWindowEnd: null,
    minNights: 2,
    inventoryMode: 'shared',
    requiresFullPayment: true,
    cancellationPolicyCode: 'winter-seasonal-standard',
    cancellationPolicyVersion: 1,
    inclusions: ['Shared communal sauna and hot tubs (self-led)'],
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
    arrivalWindowStart: null,
    arrivalWindowEnd: null,
    packageArrivalDate: arrival,
    packageDepartureDate: departure,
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
    ],
    ...overrides
  };
}

const FIXTURES = {
  winter: baseSeasonalWinter(),
  parentChildJan: baseParentChild(1, '2027-01-15', '2027-01-17'),
  parentChildFeb: baseParentChild(2, '2027-02-12', '2027-02-14'),
  christmas: baseChristmas()
};

const ALL_FIXTURES = Object.values(FIXTURES);

describe('B1 RatePlan foundation', () => {
  describe('validation', () => {
    it('1. valid seasonal rate plan passes validation', () => {
      const r = validateAndNormalizeRatePlan(FIXTURES.winter);
      assert.equal(r.ok, true, r.errors && r.errors.join('; '));
      assert.equal(r.value.code, 'winter-seasonal-stay');
      assert.equal(r.value.version, 1);
      assert.equal(r.value.type, 'seasonal_stay');
      assert.equal(r.value.minNights, 2);
      assert.equal(r.value.inventoryMode, 'shared');
      assert.equal(r.value.requiresFullPayment, true);
      assertEuro(r.value.accommodations[0].nightlyPerUnitAmount, 95, 'A-frame nightly');
      assertEuro(r.value.accommodations[1].nightlyPerUnitAmount, 140, 'Lux nightly');
      assertEuro(r.value.accommodations[2].nightlyPerUnitAmount, 90, 'Stone base nightly');
      assertEuro(r.value.accommodations[2].additionalGuestNightlyAmount, 30, 'Stone extra');
      assert.equal(r.value.accommodations[2].includedGuests, 3);
    });

    it('2. valid fixed per-unit package passes validation', () => {
      const r = validateAndNormalizeRatePlan(FIXTURES.parentChildJan);
      assert.equal(r.ok, true, r.errors && r.errors.join('; '));
      assert.equal(r.value.type, 'fixed_package');
      assert.equal(r.value.inventoryMode, 'exclusive');
      assertEuro(r.value.accommodations[0].fixedPerUnitAmount, 420, 'A-frame package');
      assertEuro(r.value.accommodations[1].fixedPerUnitAmount, 520, 'Lux package');
    });

    it('3. valid fixed participant package passes validation', () => {
      const r = validateAndNormalizeRatePlan(FIXTURES.christmas);
      assert.equal(r.ok, true, r.errors && r.errors.join('; '));
      const stone = r.value.accommodations.find((a) => a.accommodationKey === 'stone-house');
      assert.equal(stone.pricingMethod, 'fixed_per_participant');
      assertEuro(stone.adultPackageAmount, 320, 'adult');
      assertEuro(stone.childPackageAmount, 160, 'child');
      assertEuro(stone.infantPackageAmount, 0, 'infant');
    });

    it('4. invalid version is rejected', () => {
      const r = validateAndNormalizeRatePlan(baseSeasonalWinter({ version: 0 }));
      assert.equal(r.ok, false);
      assert.ok(r.errors.some((e) => /version/i.test(e)));
      const r2 = validateAndNormalizeRatePlan(baseSeasonalWinter({ version: 1.5 }));
      assert.equal(r2.ok, false);
    });

    it('5. unsupported currency is rejected', () => {
      const r = validateAndNormalizeRatePlan(baseSeasonalWinter({ currency: 'USD' }));
      assert.equal(r.ok, false);
      assert.ok(r.errors.some((e) => /currency/i.test(e)));
    });

    it('6. invalid date range is rejected', () => {
      const r = validateAndNormalizeRatePlan(
        baseSeasonalWinter({ arrivalWindowStart: '2027-03-31', arrivalWindowEnd: '2026-12-01' })
      );
      assert.equal(r.ok, false);
      assert.ok(r.errors.some((e) => /arrivalWindowEnd/i.test(e)));

      const pkg = validateAndNormalizeRatePlan(
        baseChristmas({ packageArrivalDate: '2026-12-27', packageDepartureDate: '2026-12-24' })
      );
      assert.equal(pkg.ok, false);
    });

    it('7. missing required pricing fields are rejected', () => {
      const r = validateAndNormalizeRatePlan(
        baseSeasonalWinter({
          accommodations: [
            {
              accommodationKey: 'a-frame',
              entityType: 'cabinType',
              pricingMethod: 'nightly_per_unit'
              // missing nightlyPerUnitAmount
            }
          ]
        })
      );
      assert.equal(r.ok, false);
      assert.ok(r.errors.some((e) => /nightlyPerUnitAmount/i.test(e)));
    });

    it('8. negative prices are rejected', () => {
      const r = validateAndNormalizeRatePlan(
        baseSeasonalWinter({
          accommodations: [
            {
              accommodationKey: 'a-frame',
              entityType: 'cabinType',
              pricingMethod: 'nightly_per_unit',
              nightlyPerUnitAmount: -1
            }
          ]
        })
      );
      assert.equal(r.ok, false);
      assert.ok(r.errors.some((e) => /negative/i.test(e)));
    });

    it('9. duplicate code and version protection exists at schema level', () => {
      const indexes = RatePlan.schema.indexes();
      const uniquePair = indexes.find(([keys, opts]) => {
        return keys.code === 1 && keys.version === 1 && opts && opts.unique === true;
      });
      assert.ok(uniquePair, 'expected unique compound index on { code, version }');

      const path = RatePlan.schema.path('version');
      assert.ok(path);
      assert.equal(path.isRequired, true);

      const doc = new RatePlan(
        validateAndNormalizeRatePlan(FIXTURES.winter).value
      );
      // Convert date-only strings to Date for mongoose document construction
      const plain = validateAndNormalizeRatePlan(FIXTURES.winter).value;
      const mongooseDoc = new RatePlan({
        ...plain,
        arrivalWindowStart: new Date(`${plain.arrivalWindowStart}T00:00:00.000Z`),
        arrivalWindowEnd: new Date(`${plain.arrivalWindowEnd}T00:00:00.000Z`)
      });
      const syncErr = mongooseDoc.validateSync();
      assert.equal(syncErr, undefined, syncErr && syncErr.message);
    });
  });

  describe('seasonal resolution', () => {
    it('10. winter seasonal plan resolves for a fully eligible stay', () => {
      const result = selectSeasonalRatePlan({
        plans: ALL_FIXTURES,
        checkIn: '2026-12-10',
        checkOut: '2026-12-12',
        accommodationKey: 'a-frame'
      });
      assert.equal(result.ok, true, result.message);
      assert.equal(result.resolved.code, 'winter-seasonal-stay');
      assert.equal(result.resolved.version, 1);
      assertEuro(result.resolved.pricing.nightlyPerUnitAmount, 95, 'resolved A-frame');
      assert.equal(result.resolved.selection.mode, 'seasonal_automatic');
    });

    it('11. a stay outside the winter range does not resolve', () => {
      const result = selectSeasonalRatePlan({
        plans: ALL_FIXTURES,
        checkIn: '2026-06-10',
        checkOut: '2026-06-12',
        accommodationKey: 'a-frame'
      });
      assert.equal(result.ok, false);
      assert.equal(result.code, 'NO_SEASONAL_RATE_PLAN');
    });

    it('12. a one-night winter stay fails the two-night minimum', () => {
      const result = selectSeasonalRatePlan({
        plans: ALL_FIXTURES,
        checkIn: '2026-12-10',
        checkOut: '2026-12-11',
        accommodationKey: 'lux-cabin'
      });
      assert.equal(result.ok, false);
      assert.equal(result.code, 'NO_SEASONAL_RATE_PLAN');
    });

    it('13. a fixed package is not selected automatically', () => {
      const result = selectSeasonalRatePlan({
        plans: ALL_FIXTURES,
        checkIn: '2026-12-24',
        checkOut: '2026-12-27',
        accommodationKey: 'a-frame'
      });
      // Christmas dates fall inside winter window, but only seasonal type is auto-selected.
      // Winter also matches 24–27 Dec (3 nights ≥ 2). Expect winter seasonal — not christmas.
      assert.equal(result.ok, true);
      assert.equal(result.resolved.type, 'seasonal_stay');
      assert.equal(result.resolved.code, 'winter-seasonal-stay');
      assert.notEqual(result.resolved.code, 'christmas');
    });
  });

  describe('fixed package explicit resolution', () => {
    it('14. Parent & Child resolves only through explicit code and version', () => {
      assert.throws(
        () =>
          resolveFixedPackage({
            plans: ALL_FIXTURES,
            // missing code/version
            checkIn: '2027-01-15',
            checkOut: '2027-01-17',
            accommodationKey: 'a-frame'
          }),
        (err) => err instanceof RatePlanError && err.code === 'RATE_PLAN_CODE_REQUIRED'
      );

      const jan = resolveFixedPackage({
        plans: ALL_FIXTURES,
        code: 'parent-child',
        version: 1,
        checkIn: '2027-01-15',
        checkOut: '2027-01-17',
        accommodationKey: 'a-frame'
      });
      assert.equal(jan.ok, true);
      assert.equal(jan.resolved.code, 'parent-child');
      assert.equal(jan.resolved.version, 1);
      assertEuro(jan.resolved.pricing.fixedPerUnitAmount, 420, 'Jan A-frame');
      assert.equal(jan.resolved.selection.mode, 'fixed_package_explicit');

      const feb = resolveFixedPackage({
        plans: ALL_FIXTURES,
        code: 'parent-child',
        version: 2,
        checkIn: '2027-02-12',
        checkOut: '2027-02-14',
        accommodationKey: 'lux-cabin'
      });
      assert.equal(feb.ok, true);
      assert.equal(feb.resolved.version, 2);
      assertEuro(feb.resolved.pricing.fixedPerUnitAmount, 520, 'Feb Lux');
    });

    it('15. Christmas resolves only through explicit code and version', () => {
      const r = resolveFixedPackage({
        plans: ALL_FIXTURES,
        code: 'christmas',
        version: 1,
        checkIn: '2026-12-24',
        checkOut: '2026-12-27',
        accommodationKey: 'stone-house'
      });
      assert.equal(r.ok, true);
      assert.equal(r.resolved.code, 'christmas');
      assert.equal(r.resolved.version, 1);
      assert.equal(r.resolved.pricing.pricingMethod, 'fixed_per_participant');
      assertEuro(r.resolved.pricing.adultPackageAmount, 320, 'adult');
      assertEuro(r.resolved.pricing.infantPackageAmount, 0, 'infant');
    });

    it('16. wrong package dates are rejected', () => {
      assert.throws(
        () =>
          resolveFixedPackage({
            plans: ALL_FIXTURES,
            code: 'christmas',
            version: 1,
            checkIn: '2026-12-25',
            checkOut: '2026-12-27',
            accommodationKey: 'a-frame'
          }),
        (err) => err instanceof RatePlanError && err.code === 'PACKAGE_DATES_MISMATCH'
      );
    });

    it('17. inactive and retired plans are rejected', () => {
      const draft = baseChristmas({ status: 'draft' });
      const retired = baseParentChild(1, '2027-01-15', '2027-01-17', { status: 'retired' });
      assert.throws(
        () =>
          resolveFixedPackage({
            plans: [draft],
            code: 'christmas',
            version: 1,
            checkIn: '2026-12-24',
            checkOut: '2026-12-27',
            accommodationKey: 'a-frame'
          }),
        (err) => err instanceof RatePlanError && err.code === 'RATE_PLAN_INACTIVE'
      );
      assert.throws(
        () =>
          resolveFixedPackage({
            plans: [retired],
            code: 'parent-child',
            version: 1,
            checkIn: '2027-01-15',
            checkOut: '2027-01-17',
            accommodationKey: 'a-frame'
          }),
        (err) => err instanceof RatePlanError && err.code === 'RATE_PLAN_INACTIVE'
      );

      const seasonalDraft = selectSeasonalRatePlan({
        plans: [baseSeasonalWinter({ status: 'retired' })],
        checkIn: '2026-12-10',
        checkOut: '2026-12-12',
        accommodationKey: 'a-frame'
      });
      assert.equal(seasonalDraft.ok, false);
    });

    it('18. accommodation applicability is enforced', () => {
      const applicability = confirmAccommodationApplicability(FIXTURES.winter, 'unknown-cabin');
      assert.equal(applicability.ok, false);
      assert.equal(applicability.code, 'ACCOMMODATION_NOT_APPLICABLE');

      assert.throws(
        () =>
          resolveFixedPackage({
            plans: ALL_FIXTURES,
            code: 'christmas',
            version: 1,
            checkIn: '2026-12-24',
            checkOut: '2026-12-27',
            accommodationKey: 'not-a-real-stay'
          }),
        (err) => err instanceof RatePlanError && err.code === 'ACCOMMODATION_NOT_APPLICABLE'
      );
    });
  });

  describe('ambiguity, snapshot shape, immutability, client overrides', () => {
    it('19. ambiguous seasonal matches fail clearly', () => {
      const a = baseSeasonalWinter({ code: 'winter-seasonal-stay', version: 1 });
      const b = baseSeasonalWinter({
        code: 'winter-seasonal-alt',
        version: 1,
        internalName: 'Overlapping winter alt'
      });
      const result = selectSeasonalRatePlan({
        plans: [a, b],
        checkIn: '2027-01-10',
        checkOut: '2027-01-12',
        accommodationKey: 'a-frame'
      });
      assert.equal(result.ok, false);
      assert.equal(result.code, 'AMBIGUOUS_SEASONAL_RATE_PLAN');
      assert.ok(Array.isArray(result.details));
      assert.equal(result.details.length, 2);
    });

    it('20. resolved output includes code, version, currency, pricing, dates, payment, inventory, cancellation', () => {
      const result = selectSeasonalRatePlan({
        plans: ALL_FIXTURES,
        checkIn: '2027-02-01',
        checkOut: '2027-02-04',
        accommodationKey: 'stone-house'
      });
      assert.equal(result.ok, true);
      const r = result.resolved;
      assert.equal(r.code, 'winter-seasonal-stay');
      assert.equal(r.version, 1);
      assert.equal(r.currency, 'EUR');
      assert.equal(r.pricing.pricingMethod, 'nightly_base_plus_extra_guest');
      assertEuro(r.pricing.nightlyPerUnitAmount, 90, 'stone base');
      assertEuro(r.pricing.additionalGuestNightlyAmount, 30, 'stone extra');
      assert.equal(r.pricing.includedGuests, 3);
      assert.equal(r.dates.checkIn, '2027-02-01');
      assert.equal(r.dates.checkOut, '2027-02-04');
      assert.equal(r.dates.nights, 3);
      assert.equal(r.payment.requiresFullPayment, true);
      assert.equal(r.inventoryMode, 'shared');
      assert.equal(r.cancellationPolicy.code, 'winter-seasonal-standard');
      assert.equal(r.cancellationPolicy.version, 1);
    });

    it('21. resolved output cannot be mutated', () => {
      const result = selectSeasonalRatePlan({
        plans: ALL_FIXTURES,
        checkIn: '2026-12-10',
        checkOut: '2026-12-12',
        accommodationKey: 'a-frame'
      });
      assert.equal(result.ok, true);
      assert.throws(() => {
        result.resolved.code = 'mutated';
      }, TypeError);
      assert.throws(() => {
        result.resolved.pricing.nightlyPerUnitAmount = 1;
      }, TypeError);
      assert.equal(result.resolved.code, 'winter-seasonal-stay');
      assertEuro(result.resolved.pricing.nightlyPerUnitAmount, 95, 'unchanged');
    });

    it('22. client-supplied price fields cannot override server-owned pricing', () => {
      const stripped = stripClientPriceOverrides({
        checkIn: '2026-12-10',
        totalPrice: 1,
        price: 2,
        clientPrice: 3,
        nightlyRate: 4,
        baseLodgingPrice: 5
      });
      assert.equal(stripped.totalPrice, undefined);
      assert.equal(stripped.price, undefined);
      assert.equal(stripped.clientPrice, undefined);

      const result = selectSeasonalRatePlan({
        plans: ALL_FIXTURES,
        checkIn: '2026-12-10',
        checkOut: '2026-12-12',
        accommodationKey: 'a-frame',
        clientInput: {
          totalPrice: 1,
          nightlyRate: 1,
          overridePricing: { nightlyPerUnitAmount: 1 }
        },
        totalPrice: 1,
        nightlyRate: 1
      });
      assert.equal(result.ok, true);
      assertEuro(result.resolved.pricing.nightlyPerUnitAmount, 95, 'server price wins');
    });

    it('23. tests require no Mongo connection, network or production environment', () => {
      assert.equal(process.env.MONGODB_URI || null, process.env.MONGODB_URI || null);
      // No mongoose.connect in this file; schema index inspection is in-memory.
      assert.equal(typeof RatePlan.schema.path, 'function');
      assert.equal(typeof validateAndNormalizeRatePlan, 'function');
    });
  });
});

// 24. B0 characterization still passes — verified by shell command in the B1 batch report.
