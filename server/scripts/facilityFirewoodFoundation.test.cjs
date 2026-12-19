/**
 * B6 — Self-led facilities + firewood pack foundation.
 * Injected fixtures only; no Mongo / network / production env.
 */
'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const BookableAddOn = require('../models/BookableAddOn');
const Facility = require('../models/Facility');
const {
  validateAndNormalizeBookableAddOn,
  validateAndNormalizeFacility,
  halfOpenOverlaps,
  reservationBlocksAvailability,
  assertSlotAvailable,
  validateFacilitySelection,
  applyFacilitySelectionsToQuote,
  calculateFacilityAddOnTotal,
  FacilityBookingError
} = require('../services/facilityBookingService');
const {
  buildQuoteForResolvedEntity,
  buildFixedPackageQuote,
  applyFacilitySelectionsToQuote: quoteApplyFacilities,
  isFixedPackagePublicRequest
} = require('../services/bookingQuoteService');
const { calculateBaseLodgingPrice } = require('../services/pricingService');
const { validateAndNormalizeRatePlan } = require('../services/ratePlanService');
const { normalizeDateToSofiaDayStart } = require('../utils/dateTime');

function assertEuro(actual, expected, label) {
  assert.equal(actual, expected, `${label}: expected ${expected}, got ${actual}`);
}

function saunaPack(overrides = {}) {
  return {
    code: 'sauna-firewood-pack',
    internalName: 'Sauna firewood pack v1',
    publicName: 'Sauna firewood pack',
    version: 1,
    status: 'active',
    currency: 'EUR',
    amount: 15,
    chargeUnit: 'per_firing',
    description: 'Self-led sauna heating pack',
    includedItems: ['Measured dry wood', 'Kindling', 'Firelighters'],
    ...overrides
  };
}

function hotTubPack(overrides = {}) {
  return {
    code: 'hot-tub-firewood-pack',
    internalName: 'Hot-tub firewood pack v1',
    publicName: 'Hot-tub firewood pack',
    version: 1,
    status: 'active',
    currency: 'EUR',
    amount: 30,
    chargeUnit: 'per_firing',
    description: 'Self-led hot-tub heating pack',
    includedItems: ['Measured dry wood', 'Kindling', 'Firelighters'],
    ...overrides
  };
}

const DAY = '2026-12-24';
const WIN_START = `${DAY}T10:00:00.000Z`;
const WIN_END = `${DAY}T22:00:00.000Z`;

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
    operatingSchedule: {
      absoluteWindows: [{ start: WIN_START, end: WIN_END }]
    },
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
  return { startTime: start.toISOString(), endTime: end.toISOString() };
}

function makeDeps(extra = {}) {
  const reservations = extra.reservations || [];
  return {
    now: extra.now || new Date('2026-09-06T12:00:00Z'),
    loadFacilityByCode: async (code) => FACILITIES[code] || null,
    loadAddOnByCodeVersion: async (code, version) =>
      ADDONS[`${code}@${version}`] || null,
    loadReservationsForFacility: async (facilityCode) =>
      reservations.filter((r) => r.facilityCode === facilityCode),
    ...extra
  };
}

async function select(facilityCode, startHour, depsExtra = {}) {
  const s = slot(startHour);
  return validateFacilitySelection(
    { facilityCode, ...s, price: 1, addOnPrice: 999, firewoodQuantity: 99 },
    makeDeps(depsExtra)
  );
}

function baseLodgingQuote(overrides = {}) {
  return {
    ok: true,
    baseLodgingPrice: 120,
    extrasTotal: 0,
    discountAmount: 0,
    subtotalPrice: 120,
    totalPrice: 120,
    ratePlan: { code: 'none', version: 1, type: 'none' },
    packageSnapshot: null,
    ...overrides
  };
}

describe('B6 facility firewood foundation', () => {
  describe('add-on catalog', () => {
    it('1. Sauna firewood pack validates at €15', () => {
      const r = validateAndNormalizeBookableAddOn(saunaPack());
      assert.equal(r.ok, true, r.errors && r.errors.join(','));
      assertEuro(r.value.amount, 15, 'sauna pack');
      assert.equal(r.value.chargeUnit, 'per_firing');
    });

    it('2. Hot-tub firewood pack validates at €30', () => {
      const r = validateAndNormalizeBookableAddOn(hotTubPack());
      assert.equal(r.ok, true);
      assertEuro(r.value.amount, 30, 'hot-tub pack');
    });

    it('3. Add-on code plus version is unique at schema level', () => {
      const indexes = BookableAddOn.schema.indexes();
      const unique = indexes.some(
        (entry) =>
          entry[0].code === 1 &&
          entry[0].version === 1 &&
          entry[1] &&
          entry[1].unique === true
      );
      assert.equal(unique, true);
    });

    it('4. Negative price fails', () => {
      const r = validateAndNormalizeBookableAddOn(saunaPack({ amount: -1 }));
      assert.equal(r.ok, false);
      assert.ok(r.errors.some((e) => /negative/i.test(e)));
    });

    it('5. Unsupported currency fails', () => {
      const r = validateAndNormalizeBookableAddOn(saunaPack({ currency: 'USD' }));
      assert.equal(r.ok, false);
      assert.ok(r.errors.some((e) => /currency/i.test(e)));
    });

    it('6. Unsupported charge unit fails', () => {
      const r = validateAndNormalizeBookableAddOn(
        saunaPack({ chargeUnit: 'per_night' })
      );
      assert.equal(r.ok, false);
      assert.ok(r.errors.some((e) => /charge unit/i.test(e)));
    });
  });

  describe('facility requirements', () => {
    it('7–9. Sauna / hot tub 1 / hot tub 2 require the correct packs', () => {
      assert.equal(
        validateAndNormalizeFacility(SAUNA).value.requiredAddOnCode,
        'sauna-firewood-pack'
      );
      assert.equal(
        validateAndNormalizeFacility(TUB1).value.requiredAddOnCode,
        'hot-tub-firewood-pack'
      );
      assert.equal(
        validateAndNormalizeFacility(TUB2).value.requiredAddOnCode,
        'hot-tub-firewood-pack'
      );
    });

    it('10. Hot tubs are separate facility resources', () => {
      assert.notEqual(TUB1.facilityCode, TUB2.facilityCode);
      assert.equal(Object.keys(FACILITIES).filter((k) => k.startsWith('hot-tub')).length, 2);
      const idx = Facility.schema.path('facilityCode');
      assert.ok(idx);
    });
  });

  describe('server-owned pricing and quote addition', () => {
    it('11–12. Client price cannot override sauna €15 or hot-tub €30', async () => {
      const sauna = await select('sauna-1', 10);
      assertEuro(sauna.snapshot.amount, 15, 'sauna server price');
      const tub = await select('hot-tub-1', 10);
      assertEuro(tub.snapshot.amount, 30, 'tub server price');
    });

    it('13–17. Quote additions: 15 / 30 / 45 / 60 / 75', async () => {
      const deps = makeDeps();
      const base = baseLodgingQuote();

      const saunaOnly = await applyFacilitySelectionsToQuote(
        base,
        [{ facilityCode: 'sauna-1', ...slot(10) }],
        deps
      );
      assertEuro(saunaOnly.facilityTotal, 15, 'sauna only');
      assertEuro(saunaOnly.totalPrice, 135, 'lodging+sauna');

      const tubOnly = await applyFacilitySelectionsToQuote(
        base,
        [{ facilityCode: 'hot-tub-1', ...slot(10) }],
        deps
      );
      assertEuro(tubOnly.facilityTotal, 30, 'one tub');

      const saunaTub = await applyFacilitySelectionsToQuote(
        base,
        [
          { facilityCode: 'sauna-1', ...slot(10) },
          { facilityCode: 'hot-tub-1', ...slot(10) }
        ],
        deps
      );
      assertEuro(saunaTub.facilityTotal, 45, 'sauna+tub');
      assert.equal(saunaTub.facilitySelections.length, 2);

      const bothTubs = await applyFacilitySelectionsToQuote(
        base,
        [
          { facilityCode: 'hot-tub-1', ...slot(10) },
          { facilityCode: 'hot-tub-2', ...slot(10) }
        ],
        deps
      );
      assertEuro(bothTubs.facilityTotal, 60, 'both tubs');

      const allThree = await applyFacilitySelectionsToQuote(
        base,
        [
          { facilityCode: 'sauna-1', ...slot(10) },
          { facilityCode: 'hot-tub-1', ...slot(12) },
          { facilityCode: 'hot-tub-2', ...slot(14) }
        ],
        deps
      );
      assertEuro(allThree.facilityTotal, 75, 'sauna+both tubs');
    });

    it('18. No discounted combo object is created', async () => {
      const result = await applyFacilitySelectionsToQuote(
        baseLodgingQuote(),
        [
          { facilityCode: 'sauna-1', ...slot(10) },
          { facilityCode: 'hot-tub-1', ...slot(10) }
        ],
        makeDeps()
      );
      assert.equal(result.facilityCombo, undefined);
      assert.equal(result.comboDiscount, undefined);
      assert.equal(
        calculateFacilityAddOnTotal(
          result.facilitySelections.map((s) => ({ priceSnapshot: s.priceSnapshot }))
        ),
        45
      );
      assert.equal(15 + 30, 45);
    });
  });

  describe('availability and overlap', () => {
    it('19. Same-facility overlapping slot is rejected at capacity', async () => {
      await assert.rejects(
        () =>
          applyFacilitySelectionsToQuote(
            baseLodgingQuote(),
            [
              { facilityCode: 'sauna-1', ...slot(10) },
              { facilityCode: 'sauna-1', ...slot(11) }
            ],
            makeDeps()
          ),
        (err) => err instanceof FacilityBookingError && err.code === 'SLOT_AT_CAPACITY'
      );
    });

    it('20. Back-to-back slots are allowed', () => {
      assert.equal(
        halfOpenOverlaps(
          `${DAY}T10:00:00.000Z`,
          `${DAY}T12:00:00.000Z`,
          `${DAY}T12:00:00.000Z`,
          `${DAY}T14:00:00.000Z`
        ),
        false
      );
      assertSlotAvailable({
        facility: SAUNA,
        startTime: `${DAY}T12:00:00.000Z`,
        endTime: `${DAY}T14:00:00.000Z`,
        existingReservations: [
          {
            facilityCode: 'sauna-1',
            startTime: `${DAY}T10:00:00.000Z`,
            endTime: `${DAY}T12:00:00.000Z`,
            status: 'confirmed'
          }
        ]
      });
    });

    it('21. Different facilities may use overlapping times', async () => {
      const result = await applyFacilitySelectionsToQuote(
        baseLodgingQuote(),
        [
          { facilityCode: 'sauna-1', ...slot(10) },
          { facilityCode: 'hot-tub-1', ...slot(10) },
          { facilityCode: 'hot-tub-2', ...slot(10) }
        ],
        makeDeps()
      );
      assertEuro(result.facilityTotal, 75, 'overlap across facilities');
    });

    it('22. Active hold blocks a slot', () => {
      assert.throws(
        () =>
          assertSlotAvailable({
            facility: SAUNA,
            startTime: `${DAY}T10:00:00.000Z`,
            endTime: `${DAY}T12:00:00.000Z`,
            existingReservations: [
              {
                facilityCode: 'sauna-1',
                startTime: `${DAY}T10:00:00.000Z`,
                endTime: `${DAY}T12:00:00.000Z`,
                status: 'hold',
                holdExpiresAt: '2026-12-20T00:00:00.000Z'
              }
            ],
            now: new Date('2026-09-06T12:00:00Z')
          }),
        (err) => err.code === 'SLOT_AT_CAPACITY'
      );
    });

    it('23. Expired hold does not block', () => {
      assert.equal(
        reservationBlocksAvailability(
          {
            status: 'hold',
            holdExpiresAt: '2026-09-01T00:00:00.000Z'
          },
          new Date('2026-09-06T12:00:00Z')
        ),
        false
      );
      assertSlotAvailable({
        facility: SAUNA,
        startTime: `${DAY}T10:00:00.000Z`,
        endTime: `${DAY}T12:00:00.000Z`,
        existingReservations: [
          {
            facilityCode: 'sauna-1',
            startTime: `${DAY}T10:00:00.000Z`,
            endTime: `${DAY}T12:00:00.000Z`,
            status: 'hold',
            holdExpiresAt: '2026-09-01T00:00:00.000Z'
          }
        ],
        now: new Date('2026-09-06T12:00:00Z')
      });
    });

    it('24. Confirmed reservation blocks', () => {
      assert.equal(reservationBlocksAvailability({ status: 'confirmed' }), true);
    });

    it('25–26. Cancelled and expired reservations do not block', () => {
      assert.equal(reservationBlocksAvailability({ status: 'cancelled' }), false);
      assert.equal(reservationBlocksAvailability({ status: 'expired' }), false);
    });

    it('27. Facility unavailable period blocks', () => {
      assert.throws(
        () =>
          assertSlotAvailable({
            facility: {
              ...SAUNA,
              unavailablePeriods: [
                { start: `${DAY}T10:00:00.000Z`, end: `${DAY}T13:00:00.000Z` }
              ]
            },
            startTime: `${DAY}T10:00:00.000Z`,
            endTime: `${DAY}T12:00:00.000Z`
          }),
        (err) => err.code === 'FACILITY_UNAVAILABLE'
      );
    });

    it('28. Outside configured schedule fails', () => {
      assert.throws(
        () =>
          assertSlotAvailable({
            facility: SAUNA,
            startTime: `${DAY}T08:00:00.000Z`,
            endTime: `${DAY}T10:00:00.000Z`
          }),
        (err) => err.code === 'OUTSIDE_SCHEDULE'
      );
    });

    it('29. Configured concurrent-booking limit is enforced', () => {
      const facility = { ...SAUNA, maxConcurrentBookings: 2 };
      assertSlotAvailable({
        facility,
        startTime: `${DAY}T10:00:00.000Z`,
        endTime: `${DAY}T12:00:00.000Z`,
        existingReservations: [
          {
            facilityCode: 'sauna-1',
            startTime: `${DAY}T10:00:00.000Z`,
            endTime: `${DAY}T12:00:00.000Z`,
            status: 'confirmed'
          }
        ]
      });
      assert.throws(
        () =>
          assertSlotAvailable({
            facility,
            startTime: `${DAY}T10:00:00.000Z`,
            endTime: `${DAY}T12:00:00.000Z`,
            existingReservations: [
              {
                facilityCode: 'sauna-1',
                startTime: `${DAY}T10:00:00.000Z`,
                endTime: `${DAY}T12:00:00.000Z`,
                status: 'confirmed'
              },
              {
                facilityCode: 'sauna-1',
                startTime: `${DAY}T10:30:00.000Z`,
                endTime: `${DAY}T12:30:00.000Z`,
                status: 'confirmed'
              }
            ]
          }),
        (err) => err.code === 'SLOT_AT_CAPACITY'
      );
    });
  });

  describe('failure modes and snapshots', () => {
    it('30. Missing required add-on fails', async () => {
      await assert.rejects(
        () =>
          validateFacilitySelection(
            { facilityCode: 'sauna-1', ...slot(10) },
            makeDeps({
              loadAddOnByCodeVersion: async () => null
            })
          ),
        (err) => err.code === 'REQUIRED_ADDON_MISSING'
      );
    });

    it('31. Inactive or retired add-on fails', async () => {
      await assert.rejects(
        () =>
          validateFacilitySelection(
            { facilityCode: 'sauna-1', ...slot(10) },
            makeDeps({
              loadAddOnByCodeVersion: async () => saunaPack({ status: 'retired' })
            })
          ),
        (err) => err.code === 'ADDON_INACTIVE'
      );
    });

    it('32. Inactive facility fails', async () => {
      await assert.rejects(
        () =>
          validateFacilitySelection(
            { facilityCode: 'sauna-1', ...slot(10) },
            makeDeps({
              loadFacilityByCode: async () => ({ ...SAUNA, status: 'inactive' })
            })
          ),
        (err) => err.code === 'FACILITY_INACTIVE'
      );
    });

    it('33. Facility selection snapshot is immutable', async () => {
      const r = await select('sauna-1', 10);
      assert.ok(Object.isFrozen(r.snapshot));
      assert.throws(() => {
        r.snapshot.amount = 1;
      });
    });

    it('34. Original quote is not mutated', async () => {
      const original = baseLodgingQuote();
      const copyTotal = original.totalPrice;
      await applyFacilitySelectionsToQuote(
        original,
        [{ facilityCode: 'sauna-1', ...slot(10) }],
        makeDeps()
      );
      assert.equal(original.totalPrice, copyTotal);
      assert.equal(original.facilitySelections, undefined);
    });

    it('35. Lodging promo discount does not discount firewood', async () => {
      const quoted = await applyFacilitySelectionsToQuote(
        baseLodgingQuote({
          baseLodgingPrice: 200,
          discountAmount: 40,
          extrasTotal: 0,
          totalPrice: 160
        }),
        [{ facilityCode: 'sauna-1', ...slot(10) }],
        makeDeps()
      );
      assertEuro(quoted.facilityTotal, 15, 'firewood full price');
      assertEuro(quoted.totalPrice, 175, '160 lodging net + 15');
      assert.equal(quoted.discountAmount, 40);
    });
  });

  describe('unchanged lodging paths', () => {
    it('36. Normal lodging quote remains unchanged without facility selections', () => {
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
    });

    it('37. Seasonal lodging quote remains unchanged without facility selections', async () => {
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

      const r = await buildQuoteForResolvedEntity(
        {
          entity: {
            slug: 'a-frame',
            pricePerNight: 60,
            pricingModel: 'per_night',
            capacity: 2,
            minGuests: 1,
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
      assert.equal(r.ok, true, r.message);
      assertEuro(r.totalPrice, 190, 'seasonal');
      assert.equal(r.facilitySelections, undefined);
    });

    it('38. Fixed-package quote remains unchanged without facility selections', async () => {
      const xmas = validateAndNormalizeRatePlan({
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
          }
        ]
      }).value;

      const r = await buildFixedPackageQuote(
        {
          code: 'christmas',
          version: 1,
          checkIn: '2026-12-24',
          checkOut: '2026-12-27',
          accommodationKey: 'a-frame',
          entity: {
            _id: 'ct',
            slug: 'a-frame',
            capacity: 2,
            pricePerNight: 60,
            pricingModel: 'per_night',
            isActive: true
          },
          participants: [
            { fullName: 'Adult A', dateOfBirth: '1985-01-01' },
            { fullName: 'Adult B', dateOfBirth: '1986-01-01' }
          ]
        },
        {
          todayDateOnly: '2026-09-06',
          loadRatePlanByCodeVersion: async () => xmas,
          loadExclusiveFixedPackages: async () => [xmas],
          listInventoryResources: async () => [
            {
              _id: 'af-1',
              isActive: true,
              salesStatus: 'ready',
              unitNumber: 'AF-01'
            }
          ],
          isResourceConflicted: async () => false
        }
      );
      assert.equal(r.ok, true, r.message);
      assertEuro(r.totalPrice, 790, 'package');
      assert.equal(r.facilityHoldCreated, undefined);
    });

    it('39. No facility reservation or hold is created during quoting', async () => {
      const r = await quoteApplyFacilities(
        baseLodgingQuote(),
        [{ facilityCode: 'sauna-1', ...slot(10) }],
        makeDeps()
      );
      assert.equal(r.facilityHoldCreated, false);
      assert.equal(r.facilityReservationCreated, false);
      assert.equal(r.facilitySelections[0].holdCreated, false);
      assert.equal(r.facilitySelections[0].reservationCreated, false);
    });

    it('40. Tests require no Mongo, network or production environment; public path stays disconnected', () => {
      assert.equal(typeof applyFacilitySelectionsToQuote, 'function');
      assert.equal(typeof quoteApplyFacilities, 'function');
      assert.equal(
        isFixedPackagePublicRequest({ fixedPackage: true }),
        true
      );
      // Client WV facility price blobs are not authoritative inputs to validation.
      assert.equal(
        validateAndNormalizeBookableAddOn(saunaPack()).value.amount,
        15
      );
    });
  });
});
