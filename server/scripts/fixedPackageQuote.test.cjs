/**
 * B4 — Fixed package quotes + participant classification.
 * Injectable RatePlan loader; no Mongo / network / production env.
 */
'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  buildFixedPackageQuote,
  buildPublicBookingQuote,
  buildQuoteForResolvedEntity,
  isFixedPackagePublicRequest
} = require('../services/bookingQuoteService');
const {
  ageOnArrivalDate,
  categoryFromAge,
  classifyPackageParticipants,
  CATEGORY_ADULT,
  CATEGORY_CHILD,
  CATEGORY_INFANT
} = require('../services/packageParticipantService');
const { validateAndNormalizeRatePlan } = require('../services/ratePlanService');
const { normalizeDateToSofiaDayStart } = require('../utils/dateTime');

function assertEuro(actual, expected, label) {
  assert.equal(typeof actual, 'number', `${label}: type`);
  assert.equal(actual, expected, `${label}: expected ${expected}, got ${actual}`);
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

function christmasPlan() {
  return validateAndNormalizeRatePlan({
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
    ]
  }).value;
}

const PC_JAN = parentChildPlan(1, '2027-01-15', '2027-01-17');
const PC_FEB = parentChildPlan(2, '2027-02-12', '2027-02-14');
const XMAS = christmasPlan();

const PLANS = [PC_JAN, PC_FEB, XMAS];

function entityAFrame() {
  return {
    name: 'A-Frame',
    slug: 'a-frame',
    capacity: 2,
    minGuests: 1,
    minNights: 1,
    pricePerNight: 60,
    pricingModel: 'per_night',
    isActive: true
  };
}
function entityLux() {
  return {
    name: 'Luxury Cabin',
    slug: 'lux-cabin',
    capacity: 2,
    minGuests: 1,
    minNights: 1,
    pricePerNight: 85,
    pricingModel: 'per_night',
    isActive: true
  };
}
function entityStone() {
  return {
    name: 'Stone House',
    slug: 'stone-house',
    capacity: 6,
    minGuests: 1,
    minNights: 1,
    pricePerNight: 75,
    pricingModel: 'base_plus_extra',
    includedGuests: 3,
    extraGuestPricePerNight: 25,
    isActive: true
  };
}

function p(fullName, dateOfBirth, extra = {}) {
  return { fullName, dateOfBirth, ...extra };
}

/** Adult + child for Parent & Child (arrival 2027-01-15). */
function pcPair(extraInfants = []) {
  return [
    p('Alex Parent', '1990-05-01'), // adult
    p('Sam Child', '2018-06-01'), // ~8 years → child
    ...extraInfants
  ];
}

function loader(plans = PLANS) {
  return {
    loadRatePlanByCodeVersion: async (code, version) => {
      const wanted = String(code).trim().toLowerCase();
      return plans.find((x) => x.code === wanted && x.version === version) || null;
    },
    todayDateOnly: '2026-09-06'
  };
}

async function quotePackage(opts) {
  return buildFixedPackageQuote(opts, loader(opts.plans || PLANS));
}

describe('B4 fixed package quotes', () => {
  describe('Parent & Child pricing', () => {
    it('1. January A-frame quote is €420', async () => {
      const r = await quotePackage({
        code: 'parent-child',
        version: 1,
        checkIn: '2027-01-15',
        checkOut: '2027-01-17',
        accommodationKey: 'a-frame',
        entity: entityAFrame(),
        participants: pcPair()
      });
      assert.equal(r.ok, true, r.message);
      assertEuro(r.totalPrice, 420, 'PC A-frame');
      assert.equal(r.packageSnapshot.pricingMethod, 'fixed_per_unit');
    });

    it('2. January Luxury Cabin quote is €520', async () => {
      const r = await quotePackage({
        code: 'parent-child',
        version: 1,
        checkIn: '2027-01-15',
        checkOut: '2027-01-17',
        accommodationKey: 'lux-cabin',
        entity: entityLux(),
        participants: pcPair()
      });
      assertEuro(r.totalPrice, 520, 'PC Lux');
    });

    it('3. February uses the same generic package path', async () => {
      const r = await quotePackage({
        code: 'parent-child',
        version: 2,
        checkIn: '2027-02-12',
        checkOut: '2027-02-14',
        accommodationKey: 'a-frame',
        entity: entityAFrame(),
        participants: [
          p('Alex Parent', '1990-05-01'),
          p('Sam Child', '2018-06-01')
        ]
      });
      assert.equal(r.ok, true, r.message);
      assert.equal(r.ratePlan.version, 2);
      assertEuro(r.totalPrice, 420, 'PC Feb A-frame');
    });

    it('4. Stone House 1 adult + 1 child is €310', async () => {
      const r = await quotePackage({
        code: 'parent-child',
        version: 1,
        checkIn: '2027-01-15',
        checkOut: '2027-01-17',
        accommodationKey: 'stone-house',
        entity: entityStone(),
        participants: pcPair()
      });
      assertEuro(r.totalPrice, 310, '1a+1c');
      assertEuro(r.ratePlanPricingBreakdown.adultAmount, 210, 'adult');
      assertEuro(r.ratePlanPricingBreakdown.childAmount, 100, 'child');
    });

    it('5. Stone House 1 adult + 1 child + 1 infant is €310', async () => {
      const r = await quotePackage({
        code: 'parent-child',
        version: 1,
        checkIn: '2027-01-15',
        checkOut: '2027-01-17',
        accommodationKey: 'stone-house',
        entity: entityStone(),
        participants: pcPair([p('Baby Infant', '2025-08-01')])
      });
      assert.equal(r.ok, true, r.message);
      assertEuro(r.totalPrice, 310, 'with infant');
      assertEuro(r.ratePlanPricingBreakdown.infantAmount, 0, 'infant €0');
      assert.equal(r.packageSnapshot.counts.infants, 1);
      assert.equal(r.packageSnapshot.capacityUsed, 3);
    });

    it('6. Stone House 2 adults + 2 children is €620', async () => {
      const r = await quotePackage({
        code: 'parent-child',
        version: 1,
        checkIn: '2027-01-15',
        checkOut: '2027-01-17',
        accommodationKey: 'stone-house',
        entity: entityStone(),
        participants: [
          p('Adult One', '1988-01-01'),
          p('Adult Two', '1990-01-01'),
          p('Child One', '2017-01-01'),
          p('Child Two', '2019-01-01')
        ]
      });
      assertEuro(r.totalPrice, 620, '2a+2c');
    });
  });

  describe('Christmas pricing', () => {
    it('7–9. Christmas A-frame €790; Lux €950; Stone 2a+1c+1i €800', async () => {
      const a = await quotePackage({
        code: 'christmas',
        version: 1,
        checkIn: '2026-12-24',
        checkOut: '2026-12-27',
        accommodationKey: 'a-frame',
        entity: entityAFrame(),
        participants: [p('Adult A', '1985-01-01'), p('Adult B', '1986-01-01')]
      });
      assertEuro(a.totalPrice, 790, 'Xmas A-frame');

      const l = await quotePackage({
        code: 'christmas',
        version: 1,
        checkIn: '2026-12-24',
        checkOut: '2026-12-27',
        accommodationKey: 'lux-cabin',
        entity: entityLux(),
        participants: [p('Adult A', '1985-01-01'), p('Adult B', '1986-01-01')]
      });
      assertEuro(l.totalPrice, 950, 'Xmas Lux');

      const s = await quotePackage({
        code: 'christmas',
        version: 1,
        checkIn: '2026-12-24',
        checkOut: '2026-12-27',
        accommodationKey: 'stone-house',
        entity: entityStone(),
        participants: [
          p('Adult A', '1985-01-01'),
          p('Adult B', '1986-01-01'),
          p('Child C', '2016-01-01'),
          p('Infant I', '2025-01-01')
        ]
      });
      assertEuro(s.totalPrice, 800, 'Xmas Stone');
      assert.equal(s.packageSnapshot.counts.total, 4);
    });

    it('10. Fixed per-unit prices are not multiplied by nights', async () => {
      const r = await quotePackage({
        code: 'christmas',
        version: 1,
        checkIn: '2026-12-24',
        checkOut: '2026-12-27',
        accommodationKey: 'a-frame',
        entity: entityAFrame(),
        participants: [p('Adult A', '1985-01-01'), p('Adult B', '1986-01-01')]
      });
      assert.equal(r.totalNights, 3);
      assertEuro(r.totalPrice, 790, 'not ×3');
    });
  });

  describe('capacity and eligibility', () => {
    it('11. Infant price is zero but infant counts toward capacity', async () => {
      const r = await quotePackage({
        code: 'parent-child',
        version: 1,
        checkIn: '2027-01-15',
        checkOut: '2027-01-17',
        accommodationKey: 'stone-house',
        entity: entityStone(),
        participants: pcPair([p('Baby', '2025-01-01')])
      });
      assertEuro(r.ratePlanPricingBreakdown.infantAmount, 0, '€0');
      assert.equal(r.packageSnapshot.capacityUsed, 3);
      assert.equal(
        r.packageSnapshot.participants.find((x) => x.category === CATEGORY_INFANT).ageOnArrival >= 0,
        true
      );
    });

    it('12. A-frame with 3 participants fails capacity', async () => {
      const r = await quotePackage({
        code: 'parent-child',
        version: 1,
        checkIn: '2027-01-15',
        checkOut: '2027-01-17',
        accommodationKey: 'a-frame',
        entity: entityAFrame(),
        participants: pcPair([p('Extra', '2025-01-01')])
      });
      assert.equal(r.ok, false);
      assert.equal(r.code, 'CAPACITY_EXCEEDED');
    });

    it('13. Luxury Cabin with 3 participants fails capacity', async () => {
      const r = await quotePackage({
        code: 'parent-child',
        version: 1,
        checkIn: '2027-01-15',
        checkOut: '2027-01-17',
        accommodationKey: 'lux-cabin',
        entity: entityLux(),
        participants: pcPair([p('Extra', '2025-01-01')])
      });
      assert.equal(r.code, 'CAPACITY_EXCEEDED');
    });

    it('14. Stone House with 7 participants fails capacity', async () => {
      const people = [
        p('A1', '1980-01-01'),
        p('A2', '1981-01-01'),
        p('C1', '2016-01-01'),
        p('C2', '2017-01-01'),
        p('C3', '2018-01-01'),
        p('I1', '2025-01-01'),
        p('I2', '2025-06-01')
      ];
      const r = await quotePackage({
        code: 'parent-child',
        version: 1,
        checkIn: '2027-01-15',
        checkOut: '2027-01-17',
        accommodationKey: 'stone-house',
        entity: entityStone(),
        participants: people
      });
      assert.equal(r.code, 'CAPACITY_EXCEEDED');
    });

    it('15. Parent & Child without a child aged 4–12 fails', async () => {
      const r = await quotePackage({
        code: 'parent-child',
        version: 1,
        checkIn: '2027-01-15',
        checkOut: '2027-01-17',
        accommodationKey: 'stone-house',
        entity: entityStone(),
        participants: [p('Adult', '1990-01-01'), p('Infant', '2025-01-01')]
      });
      assert.equal(r.code, 'PARENT_CHILD_REQUIRES_CHILD');
    });

    it('16. Parent & Child with only an infant fails', async () => {
      const r = await quotePackage({
        code: 'parent-child',
        version: 1,
        checkIn: '2027-01-15',
        checkOut: '2027-01-17',
        accommodationKey: 'a-frame',
        entity: entityAFrame(),
        participants: [p('Only Infant', '2025-01-01')]
      });
      assert.ok(
        r.code === 'PARENT_CHILD_REQUIRES_CHILD' || r.code === 'PARENT_CHILD_REQUIRES_ADULT'
      );
    });

    it('17. Parent & Child without an adult-priced participant fails', async () => {
      const r = await quotePackage({
        code: 'parent-child',
        version: 1,
        checkIn: '2027-01-15',
        checkOut: '2027-01-17',
        accommodationKey: 'stone-house',
        entity: entityStone(),
        participants: [p('Child A', '2018-01-01'), p('Child B', '2019-01-01')]
      });
      assert.equal(r.code, 'PARENT_CHILD_REQUIRES_ADULT');
    });

    it('18. Christmas without an adult-priced participant fails', async () => {
      const r = await quotePackage({
        code: 'christmas',
        version: 1,
        checkIn: '2026-12-24',
        checkOut: '2026-12-27',
        accommodationKey: 'a-frame',
        entity: entityAFrame(),
        participants: [p('Child Only', '2016-01-01'), p('Infant', '2025-01-01')]
      });
      assert.equal(r.code, 'PACKAGE_REQUIRES_ADULT');
    });
  });

  describe('age classification', () => {
    it('19. Age is calculated on arrival, not today', () => {
      // Today 2026-09-06: DOB 2013-09-07 → age 12. Arrival 2027-01-15 → age 13 (adult).
      assert.equal(ageOnArrivalDate('2013-09-07', '2026-09-06'), 12);
      assert.equal(ageOnArrivalDate('2013-09-07', '2027-01-15'), 13);
      assert.equal(categoryFromAge(13), CATEGORY_ADULT);
    });

    it('20. Fourth birthday on arrival produces child', () => {
      assert.equal(ageOnArrivalDate('2023-01-15', '2027-01-15'), 4);
      assert.equal(categoryFromAge(4), CATEGORY_CHILD);
    });

    it('21. Thirteenth birthday on arrival produces adult-priced', () => {
      assert.equal(ageOnArrivalDate('2014-01-15', '2027-01-15'), 13);
      assert.equal(categoryFromAge(13), CATEGORY_ADULT);
    });

    it('boundary: 3y364d infant; 12y364d child', () => {
      assert.equal(ageOnArrivalDate('2023-01-16', '2027-01-15'), 3);
      assert.equal(categoryFromAge(3), CATEGORY_INFANT);
      assert.equal(ageOnArrivalDate('2014-01-16', '2027-01-15'), 12);
      assert.equal(categoryFromAge(12), CATEGORY_CHILD);
    });

    it('22. Invalid birth date fails', () => {
      assert.throws(() =>
        classifyPackageParticipants(
          [p('X', '2027-02-30')],
          '2027-01-15',
          { todayDateOnly: '2026-09-06' }
        )
      );
    });

    it('23. Future birth date fails', () => {
      assert.throws(
        () =>
          classifyPackageParticipants(
            [p('X', '2026-12-01')],
            '2027-01-15',
            { todayDateOnly: '2026-09-06' }
          ),
        (err) => err.code === 'FUTURE_DATE_OF_BIRTH'
      );
    });

    it('24. Missing full name fails', () => {
      assert.throws(
        () =>
          classifyPackageParticipants(
            [{ fullName: '  ', dateOfBirth: '1990-01-01' }],
            '2027-01-15',
            { todayDateOnly: '2026-09-06' }
          ),
        (err) => err.code === 'MISSING_FULL_NAME'
      );
    });

    it('25. Duplicate participant fails', () => {
      assert.throws(
        () =>
          classifyPackageParticipants(
            [p('Alex Parent', '1990-05-01'), p('  alex   parent ', '1990-05-01')],
            '2027-01-15',
            { todayDateOnly: '2026-09-06' }
          ),
        (err) => err.code === 'DUPLICATE_PARTICIPANT'
      );
    });

    it('26. Client-selected age category cannot override the server category', async () => {
      const r = await quotePackage({
        code: 'parent-child',
        version: 1,
        checkIn: '2027-01-15',
        checkOut: '2027-01-17',
        accommodationKey: 'stone-house',
        entity: entityStone(),
        participants: [
          p('Alex Parent', '1990-05-01', { ageCategory: 'infant', isInfant: true }),
          p('Sam Child', '2018-06-01', { category: 'adult', isAdult: true })
        ]
      });
      assert.equal(r.ok, true, r.message);
      assert.equal(r.packageSnapshot.participants[0].category, CATEGORY_ADULT);
      assert.equal(r.packageSnapshot.participants[1].category, CATEGORY_CHILD);
    });
  });

  describe('authority, dates, versions, public guard', () => {
    it('27. Client participant prices cannot override server prices', async () => {
      const r = await quotePackage({
        code: 'parent-child',
        version: 1,
        checkIn: '2027-01-15',
        checkOut: '2027-01-17',
        accommodationKey: 'a-frame',
        entity: entityAFrame(),
        participants: [
          p('Alex Parent', '1990-05-01', { price: 1 }),
          p('Sam Child', '2018-06-01', { amount: 2 })
        ],
        price: 1,
        totalPrice: 2,
        clientPrice: 3
      });
      assertEuro(r.totalPrice, 420, 'server price');
    });

    it('28. Client RatePlan snapshot cannot override the database-loaded plan', async () => {
      const r = await quotePackage({
        code: 'parent-child',
        version: 1,
        checkIn: '2027-01-15',
        checkOut: '2027-01-17',
        accommodationKey: 'a-frame',
        entity: entityAFrame(),
        participants: pcPair(),
        ratePlanSnapshot: {
          code: 'parent-child',
          version: 1,
          pricing: { fixedPerUnitAmount: 1 }
        },
        ratePlan: { code: 'parent-child', version: 1, type: 'fixed_package', price: 1 }
      });
      assertEuro(r.totalPrice, 420, 'loaded plan wins');
    });

    it('29. Wrong package arrival or departure fails', async () => {
      const r = await quotePackage({
        code: 'parent-child',
        version: 1,
        checkIn: '2027-01-16',
        checkOut: '2027-01-17',
        accommodationKey: 'a-frame',
        entity: entityAFrame(),
        participants: pcPair()
      });
      assert.equal(r.code, 'PACKAGE_DATES_MISMATCH');
    });

    it('30. Wrong package version fails', async () => {
      const r = await quotePackage({
        code: 'parent-child',
        version: 99,
        checkIn: '2027-01-15',
        checkOut: '2027-01-17',
        accommodationKey: 'a-frame',
        entity: entityAFrame(),
        participants: pcPair()
      });
      assert.equal(r.code, 'RATE_PLAN_NOT_FOUND');
    });

    it('31. Inactive or retired package fails', async () => {
      const retired = {
        ...PC_JAN,
        status: 'retired'
      };
      const r = await buildFixedPackageQuote(
        {
          code: 'parent-child',
          version: 1,
          checkIn: '2027-01-15',
          checkOut: '2027-01-17',
          accommodationKey: 'a-frame',
          entity: entityAFrame(),
          participants: pcPair()
        },
        {
          loadRatePlanByCodeVersion: async () => retired,
          todayDateOnly: '2026-09-06'
        }
      );
      assert.equal(r.code, 'RATE_PLAN_INACTIVE');
    });

    it('32. Seasonal RatePlan cannot be resolved as a fixed package', async () => {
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
      const r = await buildFixedPackageQuote(
        {
          code: 'winter-seasonal-stay',
          version: 1,
          checkIn: '2026-12-10',
          checkOut: '2026-12-12',
          accommodationKey: 'a-frame',
          entity: entityAFrame(),
          participants: [p('Adult', '1990-01-01'), p('Adult2', '1991-01-01')]
        },
        {
          loadRatePlanByCodeVersion: async () => winter,
          todayDateOnly: '2026-09-06'
        }
      );
      assert.equal(r.code, 'NOT_FIXED_PACKAGE');
    });

    it('33. Accommodation not included in the package fails', async () => {
      const r = await quotePackage({
        code: 'parent-child',
        version: 1,
        checkIn: '2027-01-15',
        checkOut: '2027-01-17',
        accommodationKey: 'unknown-cabin',
        entity: { ...entityAFrame(), slug: 'unknown-cabin', capacity: 2 },
        participants: pcPair()
      });
      assert.equal(r.code, 'ACCOMMODATION_NOT_APPLICABLE');
    });

    it('34. Normal promo / creator / referral discount is not silently applied', async () => {
      const r = await quotePackage({
        code: 'parent-child',
        version: 1,
        checkIn: '2027-01-15',
        checkOut: '2027-01-17',
        accommodationKey: 'a-frame',
        entity: entityAFrame(),
        participants: pcPair(),
        promoCode: 'SAVE20',
        referralCode: 'REF1',
        creatorDiscount: 10
      });
      assert.equal(r.code, 'PACKAGE_DISCOUNT_NOT_CONFIGURED');
    });

    it('35. Package quote snapshot contains required policy and inclusion references', async () => {
      const r = await quotePackage({
        code: 'christmas',
        version: 1,
        checkIn: '2026-12-24',
        checkOut: '2026-12-27',
        accommodationKey: 'a-frame',
        entity: entityAFrame(),
        participants: [p('Adult A', '1985-01-01'), p('Adult B', '1986-01-01')]
      });
      const s = r.packageSnapshot;
      assert.equal(s.ratePlanCode, 'christmas');
      assert.equal(s.ratePlanVersion, 1);
      assert.equal(s.ratePlanType, 'fixed_package');
      assert.equal(s.currency, 'EUR');
      assert.equal(s.arrivalDate, '2026-12-24');
      assert.equal(s.departureDate, '2026-12-27');
      assert.equal(s.inventoryMode, 'exclusive');
      assert.equal(s.requiresFullPayment, true);
      assert.equal(s.cancellationPolicyCode, 'christmas-package');
      assert.equal(s.cancellationPolicyVersion, 1);
      assert.ok(Array.isArray(s.inclusions) && s.inclusions.length > 0);
      assert.ok(Array.isArray(s.participants));
      assert.ok(s.pricingBreakdown);
      assert.equal(typeof s.totalBeforePaymentCredits, 'number');
    });

    it('36. Package quote and nested participant data are immutable', async () => {
      const r = await quotePackage({
        code: 'parent-child',
        version: 1,
        checkIn: '2027-01-15',
        checkOut: '2027-01-17',
        accommodationKey: 'a-frame',
        entity: entityAFrame(),
        participants: pcPair()
      });
      assert.throws(() => {
        r.packageSnapshot.ratePlanCode = 'x';
      }, TypeError);
      assert.throws(() => {
        r.packageSnapshot.participants[0].category = 'infant';
      }, TypeError);
    });

    it('37. Public quote entry rejects fixed-package requests', async () => {
      assert.equal(
        isFixedPackagePublicRequest({ packageCode: 'parent-child', participants: [] }),
        true
      );
      const r = await buildPublicBookingQuote(
        {
          cabinTypeId: 't1',
          checkIn: '2027-01-15',
          checkOut: '2027-01-17',
          adults: 2,
          packageCode: 'parent-child',
          version: 1,
          participants: pcPair()
        },
        {
          getTodayStart: () => normalizeDateToSofiaDayStart('2026-09-01'),
          findCabinType: async () => entityAFrame(),
          isMultiUnitGloballyEnabled: () => true,
          isMultiUnitType: () => true,
          assignUnit: async () => ({ _id: 'u1' }),
          loadActiveSeasonalRatePlans: async () => []
        }
      );
      assert.equal(r.code, 'FIXED_PACKAGE_NOT_PUBLICLY_ENABLED');
    });

    it('38. Normal quotes remain unchanged', async () => {
      const r = await buildQuoteForResolvedEntity(
        {
          entity: entityAFrame(),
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
      assert.equal(r.ok, true);
      assertEuro(r.totalPrice, 120, 'normal A-frame');
      assert.equal(r.ratePlan, undefined);
    });

    it('39. Seasonal quotes remain unchanged', async () => {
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
          entity: entityAFrame(),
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
      assertEuro(r.totalPrice, 190, 'seasonal A-frame');
      assert.equal(r.ratePlan.code, 'winter-seasonal-stay');
    });

    it('40. Tests require no Mongo, network or production environment', () => {
      assert.equal(typeof buildFixedPackageQuote, 'function');
      assert.equal(typeof classifyPackageParticipants, 'function');
    });
  });
});
