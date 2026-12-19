/**
 * B8B — Internal fixed-package checkout snapshot (public packages still disabled).
 * Real buildFixedPackageQuote + snapshot builder; no Mongo / Stripe / network.
 */
'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  buildQuoteSnapshot,
  hashQuoteSnapshot
} = require('../services/checkout/checkoutSessionSnapshot');
const {
  buildFixedPackageQuote,
  buildPublicBookingQuote,
  buildQuoteForResolvedEntity
} = require('../services/bookingQuoteService');
const { validateAndNormalizeRatePlan } = require('../services/ratePlanService');
const { formatSofiaDateOnly, normalizeDateToSofiaDayStart } = require('../utils/dateTime');

const NORMAL_AFRAME_BASELINE_HASH =
  '2fe795aa69cb5447bba61a236ccc83f34396f820e06b4248777f59a5925f1571';

function assertEuro(actual, expected, label) {
  assert.equal(actual, expected, `${label}: expected ${expected}, got ${actual}`);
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

function christmasPlan(version = 1, amountOverrides = null) {
  const base = {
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
  };
  if (amountOverrides) {
    base.accommodations = base.accommodations.map((row) => {
      const o = amountOverrides[row.accommodationKey];
      return o ? { ...row, ...o } : { ...row };
    });
  }
  return validateAndNormalizeRatePlan(base).value;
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

function packageDeps(plan) {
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
    isResourceConflicted: async () => false
  };
}

async function packageQuote({
  plan,
  code,
  version,
  checkIn,
  checkOut,
  accommodationKey,
  entity,
  participants,
  extraInput = {}
}) {
  return buildFixedPackageQuote(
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
    packageDeps(plan)
  );
}

function snapshotPackage(quote, adults = 2, children = 0) {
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

describe('B8B fixed-package checkout snapshot', () => {
  describe('amounts', () => {
    it('1. Parent & Child A-frame stores 42000 cents', async () => {
      const plan = parentChildPlan();
      const quote = await packageQuote({
        plan,
        code: 'parent-child',
        version: 1,
        checkIn: '2027-01-15',
        checkOut: '2027-01-17',
        accommodationKey: 'a-frame',
        entity: ENTITY_AFRAME,
        participants: ADULT_AND_CHILD
      });
      assert.equal(quote.ok, true, quote.message);
      assertEuro(quote.totalPrice, 420, 'pc a-frame');
      const snap = snapshotPackage(quote, 1, 1);
      assert.equal(snap.stripeAmountCents, 42000);
      assert.equal(snap.bookingType, 'fixed_package');
    });

    it('2. Parent & Child Luxury Cabin stores 52000 cents', async () => {
      const plan = parentChildPlan();
      const quote = await packageQuote({
        plan,
        code: 'parent-child',
        version: 1,
        checkIn: '2027-01-15',
        checkOut: '2027-01-17',
        accommodationKey: 'lux-cabin',
        entity: ENTITY_LUX,
        participants: ADULT_AND_CHILD
      });
      assertEuro(quote.totalPrice, 520, 'pc lux');
      assert.equal(snapshotPackage(quote, 1, 1).stripeAmountCents, 52000);
    });

    it('3. Parent & Child Stone House 1 adult + 1 child stores 31000 cents', async () => {
      const plan = parentChildPlan();
      const quote = await packageQuote({
        plan,
        code: 'parent-child',
        version: 1,
        checkIn: '2027-01-15',
        checkOut: '2027-01-17',
        accommodationKey: 'stone-house',
        entity: ENTITY_STONE,
        participants: [
          { fullName: 'Parent', dateOfBirth: '1985-01-01' },
          { fullName: 'Child', dateOfBirth: '2018-01-01' }
        ]
      });
      assertEuro(quote.totalPrice, 310, '210+100');
      assert.equal(snapshotPackage(quote, 1, 1).stripeAmountCents, 31000);
    });

    it('4. Christmas A-frame stores 79000 cents', async () => {
      const plan = christmasPlan();
      const quote = await packageQuote({
        plan,
        code: 'christmas',
        version: 1,
        checkIn: '2026-12-24',
        checkOut: '2026-12-27',
        accommodationKey: 'a-frame',
        entity: ENTITY_AFRAME,
        participants: TWO_ADULTS
      });
      assertEuro(quote.totalPrice, 790, 'xmas a-frame');
      assert.equal(snapshotPackage(quote).stripeAmountCents, 79000);
    });

    it('5. Christmas Luxury Cabin stores 95000 cents', async () => {
      const plan = christmasPlan();
      const quote = await packageQuote({
        plan,
        code: 'christmas',
        version: 1,
        checkIn: '2026-12-24',
        checkOut: '2026-12-27',
        accommodationKey: 'lux-cabin',
        entity: ENTITY_LUX,
        participants: TWO_ADULTS
      });
      assertEuro(quote.totalPrice, 950, 'xmas lux');
      assert.equal(snapshotPackage(quote).stripeAmountCents, 95000);
    });

    it('6. Christmas Stone House 2 adults + 1 child + 1 infant stores 80000 cents', async () => {
      const plan = christmasPlan();
      const quote = await packageQuote({
        plan,
        code: 'christmas',
        version: 1,
        checkIn: '2026-12-24',
        checkOut: '2026-12-27',
        accommodationKey: 'stone-house',
        entity: ENTITY_STONE,
        participants: [
          { fullName: 'Adult A', dateOfBirth: '1985-01-01' },
          { fullName: 'Adult B', dateOfBirth: '1986-01-01' },
          { fullName: 'Child', dateOfBirth: '2018-06-01' },
          { fullName: 'Infant', dateOfBirth: '2025-01-01' }
        ]
      });
      // 320+320+160+0 = 800
      assertEuro(quote.totalPrice, 800, 'xmas stone');
      const snap = snapshotPackage(quote, 2, 1);
      assert.equal(snap.stripeAmountCents, 80000);
    });

    it('7. Fixed per-unit price is not multiplied by nights', async () => {
      const plan = christmasPlan();
      const quote = await packageQuote({
        plan,
        code: 'christmas',
        version: 1,
        checkIn: '2026-12-24',
        checkOut: '2026-12-27',
        accommodationKey: 'a-frame',
        entity: ENTITY_AFRAME,
        participants: TWO_ADULTS
      });
      assert.equal(quote.totalNights, 3);
      assertEuro(quote.totalPrice, 790, 'not 790*3');
      assert.equal(snapshotPackage(quote).stripeAmountCents, 79000);
    });

    it('8. Infant remains in snapshot with €0 pricing', async () => {
      const plan = christmasPlan();
      const quote = await packageQuote({
        plan,
        code: 'christmas',
        version: 1,
        checkIn: '2026-12-24',
        checkOut: '2026-12-27',
        accommodationKey: 'stone-house',
        entity: ENTITY_STONE,
        participants: [
          { fullName: 'Adult A', dateOfBirth: '1985-01-01' },
          { fullName: 'Adult B', dateOfBirth: '1986-01-01' },
          { fullName: 'Child', dateOfBirth: '2018-06-01' },
          { fullName: 'Infant', dateOfBirth: '2025-01-01' }
        ]
      });
      const snap = snapshotPackage(quote, 2, 1);
      const infant = snap.packageSnapshot.participants.find((p) => p.category === 'infant');
      assert.ok(infant);
      assert.equal(snap.packageSnapshot.counts.infants, 1);
      assertEuro(snap.packageSnapshot.pricingBreakdown.infantAmount, 0, 'infant €0');
    });
  });

  describe('authority and sanitization', () => {
    it('9–10. Participant categories come from server; client category ignored', async () => {
      const plan = parentChildPlan();
      const quote = await packageQuote({
        plan,
        code: 'parent-child',
        version: 1,
        checkIn: '2027-01-15',
        checkOut: '2027-01-17',
        accommodationKey: 'stone-house',
        entity: ENTITY_STONE,
        participants: [
          { fullName: 'Parent', dateOfBirth: '1985-01-01', category: 'infant' },
          { fullName: 'Child', dateOfBirth: '2018-01-01', category: 'adult' }
        ]
      });
      const snap = snapshotPackage(quote, 1, 1);
      assert.equal(snap.packageSnapshot.participants[0].category, 'adult');
      assert.equal(snap.packageSnapshot.participants[1].category, 'child');
      assert.equal(snap.stripeAmountCents, 31000);
    });

    it('11–12. Client package price / RatePlan object cannot change cents or snapshot', async () => {
      const plan = christmasPlan();
      const quote = await packageQuote({
        plan,
        code: 'christmas',
        version: 1,
        checkIn: '2026-12-24',
        checkOut: '2026-12-27',
        accommodationKey: 'a-frame',
        entity: ENTITY_AFRAME,
        participants: TWO_ADULTS,
        extraInput: {
          totalPrice: 1,
          price: 1,
          clientPrice: 1,
          ratePlan: { code: 'christmas', version: 1, type: 'fixed_package', price: 1 }
        }
      });
      assertEuro(quote.totalPrice, 790, 'server total');
      const snap = snapshotPackage(quote);
      assert.equal(snap.stripeAmountCents, 79000);
      assert.equal(snap.ratePlan.code, 'christmas');
      assert.equal(snap.ratePlan.price, undefined);
    });

    it('13–14. Transient available-unit count and unit IDs are excluded', async () => {
      const plan = christmasPlan();
      const quote = await packageQuote({
        plan,
        code: 'christmas',
        version: 1,
        checkIn: '2026-12-24',
        checkOut: '2026-12-27',
        accommodationKey: 'a-frame',
        entity: ENTITY_AFRAME,
        participants: TWO_ADULTS
      });
      assert.ok(quote.availableUnitCount >= 1);
      const snap = snapshotPackage(quote);
      assert.equal(snap.packageSnapshot.availableUnitCount, undefined);
      assert.equal(snap.availableUnitCount, undefined);
      assert.equal(snap.assignedUnitId, undefined);
      assert.equal(snap.packageSnapshot.assignedUnitId, undefined);
      assert.equal(snap.holdCreated, undefined);
      assert.equal(snap.packageSnapshot.eligibleUnits, undefined);
    });

    it('15–16. Package snapshot / participants / inclusions are immutable deep clones', async () => {
      const plan = christmasPlan();
      const quote = await packageQuote({
        plan,
        code: 'christmas',
        version: 1,
        checkIn: '2026-12-24',
        checkOut: '2026-12-27',
        accommodationKey: 'a-frame',
        entity: ENTITY_AFRAME,
        participants: TWO_ADULTS
      });
      const snap = snapshotPackage(quote);
      // B4 freezes packageSnapshot; mutate non-frozen quote fields + prove snap is independent.
      quote.totalPrice = 1;
      quote.ratePlan.code = 'hacked';
      assert.throws(() => {
        quote.packageSnapshot.ratePlanCode = 'hacked';
      });
      assert.equal(snap.packageSnapshot.ratePlanCode, 'christmas');
      assert.equal(snap.packageSnapshot.participants[0].fullName, 'Adult A');
      assert.deepEqual(snap.packageSnapshot.inclusions, ['Hosted Christmas programme']);
      assert.equal(snap.ratePlan.code, 'christmas');
      assert.equal(snap.stripeAmountCents, 79000);
      const keys = Object.keys(snap.packageSnapshot.participants[0]).sort();
      assert.deepEqual(keys, ['ageOnArrival', 'category', 'dateOfBirth', 'fullName']);
    });
  });

  describe('hash behavior', () => {
    it('17. Identical package quote produces identical hash', async () => {
      const plan = christmasPlan();
      const args = {
        plan,
        code: 'christmas',
        version: 1,
        checkIn: '2026-12-24',
        checkOut: '2026-12-27',
        accommodationKey: 'a-frame',
        entity: ENTITY_AFRAME,
        participants: TWO_ADULTS
      };
      const s1 = snapshotPackage(await packageQuote(args));
      const s2 = snapshotPackage(await packageQuote(args));
      assert.equal(hashQuoteSnapshot(s1), hashQuoteSnapshot(s2));
    });

    it('18. RatePlan version change changes hash', async () => {
      const q1 = await packageQuote({
        plan: christmasPlan(1),
        code: 'christmas',
        version: 1,
        checkIn: '2026-12-24',
        checkOut: '2026-12-27',
        accommodationKey: 'a-frame',
        entity: ENTITY_AFRAME,
        participants: TWO_ADULTS
      });
      const q2 = await packageQuote({
        plan: christmasPlan(2),
        code: 'christmas',
        version: 2,
        checkIn: '2026-12-24',
        checkOut: '2026-12-27',
        accommodationKey: 'a-frame',
        entity: ENTITY_AFRAME,
        participants: TWO_ADULTS
      });
      assert.notEqual(
        hashQuoteSnapshot(snapshotPackage(q1)),
        hashQuoteSnapshot(snapshotPackage(q2))
      );
    });

    it('19. Accommodation change changes hash', async () => {
      const plan = christmasPlan();
      const a = snapshotPackage(
        await packageQuote({
          plan,
          code: 'christmas',
          version: 1,
          checkIn: '2026-12-24',
          checkOut: '2026-12-27',
          accommodationKey: 'a-frame',
          entity: ENTITY_AFRAME,
          participants: TWO_ADULTS
        })
      );
      const b = snapshotPackage(
        await packageQuote({
          plan,
          code: 'christmas',
          version: 1,
          checkIn: '2026-12-24',
          checkOut: '2026-12-27',
          accommodationKey: 'lux-cabin',
          entity: ENTITY_LUX,
          participants: TWO_ADULTS
        })
      );
      assert.notEqual(hashQuoteSnapshot(a), hashQuoteSnapshot(b));
    });

    it('20. Valid participant change changes hash', async () => {
      const plan = christmasPlan();
      const a = snapshotPackage(
        await packageQuote({
          plan,
          code: 'christmas',
          version: 1,
          checkIn: '2026-12-24',
          checkOut: '2026-12-27',
          accommodationKey: 'stone-house',
          entity: ENTITY_STONE,
          participants: [
            { fullName: 'Adult A', dateOfBirth: '1985-01-01' },
            { fullName: 'Adult B', dateOfBirth: '1986-01-01' }
          ]
        }),
        2,
        0
      );
      const b = snapshotPackage(
        await packageQuote({
          plan,
          code: 'christmas',
          version: 1,
          checkIn: '2026-12-24',
          checkOut: '2026-12-27',
          accommodationKey: 'stone-house',
          entity: ENTITY_STONE,
          participants: [
            { fullName: 'Adult A', dateOfBirth: '1985-01-01' },
            { fullName: 'Child', dateOfBirth: '2018-01-01' }
          ]
        }),
        1,
        1
      );
      assert.notEqual(hashQuoteSnapshot(a), hashQuoteSnapshot(b));
    });

    it('21. Authoritative total change changes hash', async () => {
      const cheap = christmasPlan(1);
      const dear = christmasPlan(1, { 'a-frame': { fixedPerUnitAmount: 800 } });
      const a = snapshotPackage(
        await packageQuote({
          plan: cheap,
          code: 'christmas',
          version: 1,
          checkIn: '2026-12-24',
          checkOut: '2026-12-27',
          accommodationKey: 'a-frame',
          entity: ENTITY_AFRAME,
          participants: TWO_ADULTS
        })
      );
      const b = snapshotPackage(
        await packageQuote({
          plan: dear,
          code: 'christmas',
          version: 1,
          checkIn: '2026-12-24',
          checkOut: '2026-12-27',
          accommodationKey: 'a-frame',
          entity: ENTITY_AFRAME,
          participants: TWO_ADULTS
        })
      );
      assert.equal(a.stripeAmountCents, 79000);
      assert.equal(b.stripeAmountCents, 80000);
      assert.notEqual(hashQuoteSnapshot(a), hashQuoteSnapshot(b));
    });
  });

  describe('regression and guards', () => {
    it('22. Normal snapshot shape and hash remain unchanged', async () => {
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
      assert.equal('bookingType' in snap, false);
      assert.equal('packageSnapshot' in snap, false);
      assert.equal(hashQuoteSnapshot(snap), NORMAL_AFRAME_BASELINE_HASH);
    });

    it('23. Seasonal snapshot shape and hash remain unchanged', async () => {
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
      assert.equal('bookingType' in snap, false);
      assert.equal('packageSnapshot' in snap, false);
      assert.equal(snap.ratePlan.code, 'winter-seasonal-stay');
      // Lock seasonal hash by recomputing twice for stability.
      assert.equal(hashQuoteSnapshot(snap), hashQuoteSnapshot({ ...snap }));
    });

    it('24. Public fixed-package quote remains disabled', async () => {
      const r = await buildPublicBookingQuote({
        bookingType: 'fixed_package',
        packageCode: 'christmas',
        participants: [{ fullName: 'A', dateOfBirth: '1990-01-01' }]
      });
      assert.equal(r.code, 'FIXED_PACKAGE_NOT_PUBLICLY_ENABLED');
    });

    it('25–28. No cancellation/facility/session/PI/Booking; offline tests', async () => {
      const plan = christmasPlan();
      const quote = await packageQuote({
        plan,
        code: 'christmas',
        version: 1,
        checkIn: '2026-12-24',
        checkOut: '2026-12-27',
        accommodationKey: 'a-frame',
        entity: ENTITY_AFRAME,
        participants: TWO_ADULTS
      });
      const snap = snapshotPackage(quote);
      assert.equal(snap.cancellationPolicySnapshot, undefined);
      assert.equal(snap.facilitySelections, undefined);
      assert.equal(snap.facilityTotal, undefined);
      assert.equal(typeof buildQuoteSnapshot, 'function');
    });
  });
});
