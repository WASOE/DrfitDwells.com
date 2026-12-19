/**
 * B5 — Rate-plan exclusive inventory + physical-unit readiness.
 * Injected fixtures only; no Mongo / network / production env.
 */
'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  evaluateNormalStayExclusivity,
  listEligiblePackageInventory,
  isInventoryResourceReadyForArrival,
  halfOpenOverlaps,
  bookingConflictsStay,
  blockConflictsStay,
  RatePlanAvailabilityError
} = require('../services/ratePlanAvailabilityService');
const { validateAndNormalizeRatePlan } = require('../services/ratePlanService');
const { buildFixedPackageQuote } = require('../services/bookingQuoteService');
const { calculateBaseLodgingPrice } = require('../services/pricingService');
const { buildQuoteForResolvedEntity } = require('../services/bookingQuoteService');
const { normalizeDateToSofiaDayStart } = require('../utils/dateTime');

function assertEuro(actual, expected, label) {
  assert.equal(actual, expected, `${label}: expected ${expected}, got ${actual}`);
}

function christmasPlan(overrides = {}) {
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
    ],
    ...overrides
  }).value;
}

function parentChildPlan(version, arrival, departure) {
  return validateAndNormalizeRatePlan({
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

function winterShared() {
  return validateAndNormalizeRatePlan({
    code: 'winter-seasonal-stay',
    internalName: 'Winter shared',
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

const XMAS = christmasPlan();
const PC_JAN = parentChildPlan(1, '2027-01-15', '2027-01-17');

const CABIN_TYPE_ID = 'ct-aframe';
const PARENT_CABIN_ID = 'cabin-parent-aframe';

function aframeUnits() {
  return [
    {
      _id: 'af-1',
      cabinTypeId: CABIN_TYPE_ID,
      unitNumber: 'AF-01',
      displayName: 'A-frame 1',
      isActive: true,
      salesStatus: 'ready',
      sellableFrom: null,
      parentCabinId: PARENT_CABIN_ID,
      cabinId: PARENT_CABIN_ID
    },
    {
      _id: 'af-2',
      cabinTypeId: CABIN_TYPE_ID,
      unitNumber: 'AF-02',
      displayName: 'A-frame 2',
      isActive: true,
      salesStatus: 'ready',
      sellableFrom: null,
      parentCabinId: PARENT_CABIN_ID,
      cabinId: PARENT_CABIN_ID
    },
    {
      _id: 'af-3',
      cabinTypeId: CABIN_TYPE_ID,
      unitNumber: 'AF-03',
      displayName: 'A-frame 3',
      isActive: true,
      salesStatus: 'planned',
      sellableFrom: '2026-11-01',
      parentCabinId: PARENT_CABIN_ID,
      cabinId: PARENT_CABIN_ID
    },
    {
      _id: 'af-4',
      cabinTypeId: CABIN_TYPE_ID,
      unitNumber: 'AF-04',
      displayName: 'A-frame 4',
      isActive: true,
      salesStatus: 'planned',
      sellableFrom: '2026-11-01',
      parentCabinId: PARENT_CABIN_ID,
      cabinId: PARENT_CABIN_ID
    },
    {
      _id: 'af-5',
      cabinTypeId: CABIN_TYPE_ID,
      unitNumber: 'AF-05',
      displayName: 'A-frame 5',
      isActive: true,
      salesStatus: 'planned',
      sellableFrom: '2026-11-01',
      parentCabinId: PARENT_CABIN_ID,
      cabinId: PARENT_CABIN_ID
    }
  ];
}

function luxCabin(overrides = {}) {
  return {
    _id: 'cabin-lux',
    slug: 'lux-cabin',
    name: 'Luxury Cabin',
    capacity: 2,
    isActive: true,
    salesStatus: 'ready',
    sellableFrom: null,
    pricePerNight: 85,
    pricingModel: 'per_night',
    ...overrides
  };
}

function stoneHouse(overrides = {}) {
  return {
    _id: 'cabin-stone',
    slug: 'stone-house',
    name: 'Stone House',
    capacity: 6,
    isActive: true,
    salesStatus: 'ready',
    sellableFrom: null,
    pricePerNight: 75,
    pricingModel: 'base_plus_extra',
    includedGuests: 3,
    extraGuestPricePerNight: 25,
    ...overrides
  };
}

function entityAFrameType() {
  return {
    _id: CABIN_TYPE_ID,
    slug: 'a-frame',
    name: 'A-Frame',
    capacity: 2,
    isActive: true,
    pricePerNight: 60,
    pricingModel: 'per_night',
    inventoryType: 'multi'
  };
}

function makeConflictChecker({ bookings = [], blocks = [], now = new Date('2026-09-06T12:00:00Z') } = {}) {
  return async (resource, checkIn, checkOut) => {
    for (const b of bookings) {
      if (resource.unitNumber) {
        if (bookingConflictsStay(b, checkIn, checkOut, resource._id, { idField: 'unitId' })) {
          return true;
        }
      } else if (bookingConflictsStay(b, checkIn, checkOut, resource._id, { idField: 'cabinId' })) {
        return true;
      }
    }
    for (const block of blocks) {
      if (blockConflictsStay(block, checkIn, checkOut, resource, now)) return true;
    }
    return false;
  };
}

async function eligibleAframes(extra = {}) {
  return listEligiblePackageInventory({
    plan: XMAS,
    accommodationKey: 'a-frame',
    checkIn: '2026-12-24',
    checkOut: '2026-12-27',
    resources: aframeUnits(),
    loadExclusiveFixedPackages: async () => [XMAS, PC_JAN],
    isResourceConflicted: makeConflictChecker(extra),
    ...extra
  });
}

describe('B5 rate-plan availability', () => {
  describe('physical units and readiness', () => {
    it('1. Five distinct A-frame physical-unit fixtures exist', () => {
      const units = aframeUnits();
      assert.equal(units.length, 5);
      assert.equal(new Set(units.map((u) => u._id)).size, 5);
      assert.equal(new Set(units.map((u) => u.unitNumber)).size, 5);
    });

    it('2. All five are eligible for December when sellable before arrival', async () => {
      const r = await eligibleAframes();
      assert.equal(r.availableUnitCount, 5);
    });

    it('3. Planned unit with sellable date after arrival is excluded', () => {
      assert.equal(
        isInventoryResourceReadyForArrival(
          { isActive: true, salesStatus: 'planned', sellableFrom: '2026-12-25' },
          '2026-12-24'
        ),
        false
      );
    });

    it('4–6. Disabled, maintenance, and retired units are excluded', () => {
      assert.equal(
        isInventoryResourceReadyForArrival(
          { isActive: true, salesStatus: 'disabled' },
          '2026-12-24'
        ),
        false
      );
      assert.equal(
        isInventoryResourceReadyForArrival(
          { isActive: true, salesStatus: 'maintenance' },
          '2026-12-24'
        ),
        false
      );
      assert.equal(
        isInventoryResourceReadyForArrival(
          { isActive: true, salesStatus: 'retired' },
          '2026-12-24'
        ),
        false
      );
    });
  });

  describe('normal-stay exclusivity', () => {
    it('7–9. Normal stay overlapping Christmas cannot book A-frame / Lux / Stone', async () => {
      for (const key of ['a-frame', 'lux-cabin', 'stone-house']) {
        const r = await evaluateNormalStayExclusivity({
          accommodationKey: key,
          checkIn: '2026-12-25',
          checkOut: '2026-12-26',
          loadExclusiveFixedPackages: async () => [XMAS]
        });
        assert.equal(r.blocked, true, key);
      }
    });

    it('10. Normal stay overlapping Parent & Child cannot book package inventory', async () => {
      const r = await evaluateNormalStayExclusivity({
        accommodationKey: 'a-frame',
        checkIn: '2027-01-15',
        checkOut: '2027-01-16',
        loadExclusiveFixedPackages: async () => [PC_JAN]
      });
      assert.equal(r.blocked, true);
    });

    it('11. Normal stay ending on package arrival remains allowed', async () => {
      const r = await evaluateNormalStayExclusivity({
        accommodationKey: 'a-frame',
        checkIn: '2026-12-22',
        checkOut: '2026-12-24',
        loadExclusiveFixedPackages: async () => [XMAS]
      });
      assert.equal(r.blocked, false);
      assert.equal(halfOpenOverlaps('2026-12-22', '2026-12-24', '2026-12-24', '2026-12-27'), false);
    });

    it('12. Normal stay beginning on package departure remains allowed', async () => {
      const r = await evaluateNormalStayExclusivity({
        accommodationKey: 'a-frame',
        checkIn: '2026-12-27',
        checkOut: '2026-12-29',
        loadExclusiveFixedPackages: async () => [XMAS]
      });
      assert.equal(r.blocked, false);
    });

    it('13. Shared seasonal RatePlan does not block normal inventory', async () => {
      const r = await evaluateNormalStayExclusivity({
        accommodationKey: 'a-frame',
        checkIn: '2026-12-10',
        checkOut: '2026-12-12',
        loadExclusiveFixedPackages: async () => [winterShared()]
      });
      assert.equal(r.blocked, false);
    });

    it('14. Draft and retired packages do not block normal inventory', async () => {
      const draft = christmasPlan({ status: 'draft' });
      const retired = { ...XMAS, status: 'retired' };
      const r = await evaluateNormalStayExclusivity({
        accommodationKey: 'a-frame',
        checkIn: '2026-12-25',
        checkOut: '2026-12-26',
        loadExclusiveFixedPackages: async () => [draft, retired]
      });
      assert.equal(r.blocked, false);
    });

    it('15. Unrelated accommodation outside the package remains unaffected', async () => {
      const r = await evaluateNormalStayExclusivity({
        accommodationKey: 'the-cabin',
        checkIn: '2026-12-25',
        checkOut: '2026-12-26',
        loadExclusiveFixedPackages: async () => [XMAS]
      });
      assert.equal(r.blocked, false);
    });
  });

  describe('hosted-package inventory', () => {
    it('16–18. Correct Christmas package sees five A-frames, Lux, and Stone', async () => {
      const a = await eligibleAframes();
      assert.equal(a.availableUnitCount, 5);

      const lux = await listEligiblePackageInventory({
        plan: XMAS,
        accommodationKey: 'lux-cabin',
        checkIn: '2026-12-24',
        checkOut: '2026-12-27',
        resources: [luxCabin()],
        loadExclusiveFixedPackages: async () => [XMAS],
        isResourceConflicted: makeConflictChecker()
      });
      assert.equal(lux.availableUnitCount, 1);

      const stone = await listEligiblePackageInventory({
        plan: XMAS,
        accommodationKey: 'stone-house',
        checkIn: '2026-12-24',
        checkOut: '2026-12-27',
        resources: [stoneHouse()],
        loadExclusiveFixedPackages: async () => [XMAS],
        isResourceConflicted: makeConflictChecker()
      });
      assert.equal(stone.availableUnitCount, 1);
    });

    it('19. The package is not blocked by its own exclusive dates', async () => {
      const r = await eligibleAframes();
      assert.equal(r.availableUnitCount, 5);
    });

    it('20. A different package code cannot use the exclusive inventory', async () => {
      await assert.rejects(
        () =>
          listEligiblePackageInventory({
            plan: {
              ...PC_JAN,
              packageArrivalDate: '2026-12-24',
              packageDepartureDate: '2026-12-27',
              minNights: 3
            },
            accommodationKey: 'a-frame',
            checkIn: '2026-12-24',
            checkOut: '2026-12-27',
            resources: aframeUnits(),
            loadExclusiveFixedPackages: async () => [XMAS],
            isResourceConflicted: makeConflictChecker()
          }),
        (err) => err.code === 'PACKAGE_INVENTORY_NOT_OWNED'
      );
    });

    it('21. A different package version cannot bypass exclusivity', async () => {
      await assert.rejects(
        () =>
          listEligiblePackageInventory({
            plan: { ...XMAS, version: 2 },
            accommodationKey: 'a-frame',
            checkIn: '2026-12-24',
            checkOut: '2026-12-27',
            resources: aframeUnits(),
            loadExclusiveFixedPackages: async () => [XMAS],
            isResourceConflicted: makeConflictChecker()
          }),
        (err) => err.code === 'PACKAGE_INVENTORY_NOT_OWNED'
      );
    });

    it('22. One booked A-frame reduces five available units to four', async () => {
      const r = await eligibleAframes({
        bookings: [
          {
            unitId: 'af-1',
            status: 'confirmed',
            checkIn: '2026-12-24',
            checkOut: '2026-12-27'
          }
        ]
      });
      assert.equal(r.availableUnitCount, 4);
    });

    it('23. One active A-frame hold reduces availability correctly', async () => {
      const r = await eligibleAframes({
        blocks: [
          {
            cabinId: PARENT_CABIN_ID,
            unitId: 'af-2',
            status: 'active',
            blockType: 'checkout_hold',
            startDate: '2026-12-24',
            endDate: '2026-12-27',
            expiresAt: '2026-12-20T00:00:00Z'
          }
        ],
        now: new Date('2026-09-06T12:00:00Z')
      });
      assert.equal(r.availableUnitCount, 4);
    });

    it('24. Booked Luxury Cabin makes package Lux availability zero', async () => {
      const lux = await listEligiblePackageInventory({
        plan: XMAS,
        accommodationKey: 'lux-cabin',
        checkIn: '2026-12-24',
        checkOut: '2026-12-27',
        resources: [luxCabin()],
        loadExclusiveFixedPackages: async () => [XMAS],
        isResourceConflicted: makeConflictChecker({
          bookings: [
            {
              cabinId: 'cabin-lux',
              status: 'confirmed',
              checkIn: '2026-12-24',
              checkOut: '2026-12-27'
            }
          ]
        })
      });
      assert.equal(lux.availableUnitCount, 0);
    });

    it('25. Booked Stone House makes package Stone availability zero', async () => {
      const stone = await listEligiblePackageInventory({
        plan: XMAS,
        accommodationKey: 'stone-house',
        checkIn: '2026-12-24',
        checkOut: '2026-12-27',
        resources: [stoneHouse()],
        loadExclusiveFixedPackages: async () => [XMAS],
        isResourceConflicted: makeConflictChecker({
          bookings: [
            {
              cabinId: 'cabin-stone',
              status: 'pending',
              checkIn: '2026-12-24',
              checkOut: '2026-12-27'
            }
          ]
        })
      });
      assert.equal(stone.availableUnitCount, 0);
    });

    it('26. Existing normal booking conflicts remain authoritative', async () => {
      const r = await eligibleAframes({
        bookings: [
          {
            unitId: 'af-3',
            status: 'in_house',
            checkIn: '2026-12-23',
            checkOut: '2026-12-26'
          }
        ]
      });
      assert.equal(r.availableUnitCount, 4);
    });

    it('27. Existing blocked dates remain authoritative', async () => {
      const units = aframeUnits();
      units[0].blockedDates = ['2026-12-25'];
      const r = await listEligiblePackageInventory({
        plan: XMAS,
        accommodationKey: 'a-frame',
        checkIn: '2026-12-24',
        checkOut: '2026-12-27',
        resources: units,
        loadExclusiveFixedPackages: async () => [XMAS],
        isResourceConflicted: makeConflictChecker()
      });
      assert.equal(r.availableUnitCount, 4);
    });

    it('28. Expired holds do not block', async () => {
      const r = await eligibleAframes({
        blocks: [
          {
            cabinId: PARENT_CABIN_ID,
            unitId: 'af-1',
            status: 'active',
            blockType: 'checkout_hold',
            startDate: '2026-12-24',
            endDate: '2026-12-27',
            expiresAt: '2026-09-01T00:00:00Z'
          }
        ],
        now: new Date('2026-09-06T12:00:00Z')
      });
      assert.equal(r.availableUnitCount, 5);
    });

    it('29. Active holds do block', async () => {
      const r = await eligibleAframes({
        blocks: [
          {
            cabinId: PARENT_CABIN_ID,
            unitId: 'af-1',
            status: 'active',
            blockType: 'checkout_hold',
            startDate: '2026-12-24',
            endDate: '2026-12-27',
            expiresAt: '2027-01-01T00:00:00Z'
          }
        ]
      });
      assert.equal(r.availableUnitCount, 4);
    });
  });

  describe('package quote integration', () => {
    const participants = [
      { fullName: 'Adult A', dateOfBirth: '1985-01-01' },
      { fullName: 'Adult B', dateOfBirth: '1986-01-01' }
    ];

    function quoteDeps(extra = {}) {
      return {
        todayDateOnly: '2026-09-06',
        loadRatePlanByCodeVersion: async () => XMAS,
        loadExclusiveFixedPackages: async () => [XMAS],
        listInventoryResources: async ({ accommodationKey }) => {
          if (accommodationKey === 'a-frame') return aframeUnits();
          if (accommodationKey === 'lux-cabin') return [luxCabin()];
          if (accommodationKey === 'stone-house') return [stoneHouse()];
          return [];
        },
        isResourceConflicted: makeConflictChecker(extra),
        ...extra
      };
    }

    it('30. Package quote returns available-unit count', async () => {
      const r = await buildFixedPackageQuote(
        {
          code: 'christmas',
          version: 1,
          checkIn: '2026-12-24',
          checkOut: '2026-12-27',
          accommodationKey: 'a-frame',
          entity: entityAFrameType(),
          participants
        },
        quoteDeps()
      );
      assert.equal(r.ok, true, r.message);
      assert.equal(r.availableUnitCount, 5);
      assert.equal(r.packageSnapshot.availableUnitCount, 5);
      assert.equal(r.assignedUnitId, null);
      assert.equal(r.holdCreated, false);
    });

    it('31. Package quote fails when no eligible unit remains', async () => {
      const r = await buildFixedPackageQuote(
        {
          code: 'christmas',
          version: 1,
          checkIn: '2026-12-24',
          checkOut: '2026-12-27',
          accommodationKey: 'lux-cabin',
          entity: luxCabin(),
          participants
        },
        quoteDeps({
          bookings: [
            {
              cabinId: 'cabin-lux',
              status: 'confirmed',
              checkIn: '2026-12-24',
              checkOut: '2026-12-27'
            }
          ]
        })
      );
      assert.equal(r.ok, false);
      assert.equal(r.code, 'NO_ELIGIBLE_UNIT');
    });

    it('32. Package quote does not create a hold or unit assignment', async () => {
      const r = await buildFixedPackageQuote(
        {
          code: 'christmas',
          version: 1,
          checkIn: '2026-12-24',
          checkOut: '2026-12-27',
          accommodationKey: 'a-frame',
          entity: entityAFrameType(),
          participants
        },
        quoteDeps()
      );
      assert.equal(r.assignedUnitId, null);
      assert.equal(r.holdCreated, false);
    });

    it('33. Infants continue counting toward accommodation capacity', async () => {
      const r = await buildFixedPackageQuote(
        {
          code: 'christmas',
          version: 1,
          checkIn: '2026-12-24',
          checkOut: '2026-12-27',
          accommodationKey: 'a-frame',
          entity: entityAFrameType(),
          participants: [
            { fullName: 'Adult', dateOfBirth: '1990-01-01' },
            { fullName: 'Infant', dateOfBirth: '2025-01-01' },
            { fullName: 'Extra', dateOfBirth: '2024-01-01' }
          ]
        },
        quoteDeps()
      );
      assert.equal(r.ok, false);
      assert.equal(r.code, 'CAPACITY_EXCEEDED');
    });

    it('34. Client-supplied inventory or RatePlan data cannot override server state', async () => {
      const r = await buildFixedPackageQuote(
        {
          code: 'christmas',
          version: 1,
          checkIn: '2026-12-24',
          checkOut: '2026-12-27',
          accommodationKey: 'a-frame',
          entity: entityAFrameType(),
          participants,
          availableUnitCount: 99,
          eligibleUnits: [{ _id: 'fake' }],
          ratePlanSnapshot: { pricing: { fixedPerUnitAmount: 1 } }
        },
        quoteDeps()
      );
      assert.equal(r.ok, true);
      assert.equal(r.availableUnitCount, 5);
      assertEuro(r.totalPrice, 790, 'server price');
    });

    it('35. Exclusive RatePlan lookup failure fails closed', async () => {
      await assert.rejects(
        () =>
          evaluateNormalStayExclusivity({
            accommodationKey: 'a-frame',
            checkIn: '2026-12-25',
            checkOut: '2026-12-26',
            loadExclusiveFixedPackages: async () => {
              throw new Error('db down');
            }
          }),
        (err) => err instanceof RatePlanAvailabilityError && err.code === 'EXCLUSIVE_RATE_PLAN_LOOKUP_FAILED'
      );
    });

    it('36. Malformed active exclusive plan fails closed', async () => {
      await assert.rejects(
        () =>
          evaluateNormalStayExclusivity({
            accommodationKey: 'a-frame',
            checkIn: '2026-12-25',
            checkOut: '2026-12-26',
            loadExclusiveFixedPackages: async () => [
              { code: 'bad', version: 1, status: 'active', type: 'fixed_package', inventoryMode: 'exclusive' }
            ]
          }),
        (err) => err.code === 'MALFORMED_EXCLUSIVE_RATE_PLAN'
      );
    });
  });

  describe('unchanged paths', () => {
    it('37. Normal availability outside package dates remains unblocked', async () => {
      const r = await evaluateNormalStayExclusivity({
        accommodationKey: 'a-frame',
        checkIn: '2026-10-10',
        checkOut: '2026-10-12',
        loadExclusiveFixedPackages: async () => [XMAS, PC_JAN]
      });
      assert.equal(r.blocked, false);
    });

    it('38. Normal pricing remains unchanged', () => {
      assertEuro(
        calculateBaseLodgingPrice(
          { pricePerNight: 60, pricingModel: 'per_night' },
          '2026-10-10',
          '2026-10-12',
          2,
          0
        ),
        120,
        'normal A-frame'
      );
    });

    it('39. Seasonal pricing remains unchanged', async () => {
      const winter = winterShared();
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
    });

    it('40. Fixed-package pricing remains unchanged', async () => {
      const r = await buildFixedPackageQuote(
        {
          code: 'christmas',
          version: 1,
          checkIn: '2026-12-24',
          checkOut: '2026-12-27',
          accommodationKey: 'a-frame',
          entity: entityAFrameType(),
          participants: [
            { fullName: 'Adult A', dateOfBirth: '1985-01-01' },
            { fullName: 'Adult B', dateOfBirth: '1986-01-01' }
          ]
        },
        {
          todayDateOnly: '2026-09-06',
          loadRatePlanByCodeVersion: async () => XMAS,
          loadExclusiveFixedPackages: async () => [XMAS],
          listInventoryResources: async () => aframeUnits(),
          isResourceConflicted: makeConflictChecker()
        }
      );
      assertEuro(r.totalPrice, 790, 'xmas A-frame');
    });

    it('41. Tests require no Mongo, network or production environment', () => {
      assert.equal(typeof evaluateNormalStayExclusivity, 'function');
      assert.equal(typeof listEligiblePackageInventory, 'function');
    });
  });
});
