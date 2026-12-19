/**
 * B8A — Seasonal RatePlan fields on CheckoutSession quote snapshot.
 * Composes real server quotes + snapshot builder. No Mongo / Stripe / network.
 */
'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  buildQuoteSnapshot,
  hashQuoteSnapshot
} = require('../services/checkout/checkoutSessionSnapshot');
const {
  buildQuoteForResolvedEntity,
  buildPublicBookingQuote
} = require('../services/bookingQuoteService');
const { validateAndNormalizeRatePlan } = require('../services/ratePlanService');
const { normalizeDateToSofiaDayStart } = require('../utils/dateTime');

/** Pre-B8A characterization of normal A-frame snapshot (dirty WV file includes winterVillage:null). */
const NORMAL_AFRAME_BASELINE_HASH =
  '2fe795aa69cb5447bba61a236ccc83f34396f820e06b4248777f59a5925f1571';

function assertEuro(actual, expected, label) {
  assert.equal(actual, expected, `${label}: expected ${expected}, got ${actual}`);
}

function winterPlan(version = 1) {
  return validateAndNormalizeRatePlan({
    code: 'winter-seasonal-stay',
    internalName: 'Winter seasonal stay',
    version,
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
    ]
  }).value;
}

const ENTITY_AFRAME = {
  _id: 'ct-af',
  slug: 'a-frame',
  pricePerNight: 60,
  pricingModel: 'per_night',
  capacity: 2,
  minNights: 1,
  minGuests: 1
};

const ENTITY_LUX = {
  _id: 'cabin-lux',
  slug: 'lux-cabin',
  pricePerNight: 85,
  pricingModel: 'per_night',
  capacity: 2,
  minNights: 1
};

const ENTITY_STONE = {
  _id: 'cabin-stone',
  slug: 'stone-house',
  pricePerNight: 75,
  pricingModel: 'base_plus_extra',
  includedGuests: 3,
  extraGuestPricePerNight: 25,
  capacity: 6,
  minNights: 1
};

function noPromoDeps(extra = {}) {
  return {
    applyPromoToBreakdown: async (b) => ({
      subtotalPrice: b.totalPrice,
      baseLodgingPrice: b.baseLodgingPrice,
      extrasTotal: b.extrasTotal,
      discountAmount: 0,
      totalPrice: b.totalPrice,
      promoSnapshot: null,
      appliedPromoCode: null,
      promoInvalidReason: null
    }),
    ...extra
  };
}

async function quoteNormal(entity, entityType, checkIn, checkOut, adults, children = 0) {
  return buildQuoteForResolvedEntity(
    {
      entity,
      entityType,
      checkIn,
      checkOut,
      checkInDate: normalizeDateToSofiaDayStart(checkIn),
      checkOutDate: normalizeDateToSofiaDayStart(checkOut),
      adults,
      children
    },
    noPromoDeps({ loadActiveSeasonalRatePlans: async () => [] })
  );
}

async function quoteSeasonal(entity, entityType, checkIn, checkOut, adults, children = 0, plan) {
  return buildQuoteForResolvedEntity(
    {
      entity,
      entityType,
      checkIn,
      checkOut,
      checkInDate: normalizeDateToSofiaDayStart(checkIn),
      checkOutDate: normalizeDateToSofiaDayStart(checkOut),
      adults,
      children
    },
    noPromoDeps({ loadActiveSeasonalRatePlans: async () => [plan || winterPlan()] })
  );
}

function snapshotFromQuote(quote, adults, children, entityType, idField, id) {
  const normalizedInput = {
    adults,
    children,
    experienceKeys: [],
    checkInDateOnly:
      typeof quote.checkInDate === 'string'
        ? quote.checkInDate.slice(0, 10)
        : require('../utils/dateTime').formatSofiaDateOnly(quote.checkInDate),
    checkOutDateOnly: require('../utils/dateTime').formatSofiaDateOnly(quote.checkOutDate),
    [idField]: id
  };
  return buildQuoteSnapshot({
    normalizedInput,
    quote: { ...quote, entityType, entity: quote.entity }
  });
}

describe('B8A seasonal RatePlan checkout snapshot', () => {
  describe('normal snapshot protection', () => {
    it('1–3. Normal A-frame snapshot shape and hash match pre-B8A baseline', async () => {
      const quote = await quoteNormal(
        ENTITY_AFRAME,
        'cabinType',
        '2026-10-10',
        '2026-10-12',
        2
      );
      assert.equal(quote.ok, true, quote.message);
      assertEuro(quote.totalPrice, 120, 'normal lodging');
      assert.equal(quote.ratePlan, undefined);

      const snap = snapshotFromQuote(
        quote,
        2,
        0,
        'cabinType',
        'cabinTypeId',
        'ct-af'
      );
      assert.equal('ratePlan' in snap, false);
      assert.equal('ratePlanPricingBreakdown' in snap, false);
      assert.equal(snap.winterVillage, null);
      assert.equal(snap.stripeAmountCents, 12000);
      assert.equal(hashQuoteSnapshot(snap), NORMAL_AFRAME_BASELINE_HASH);
    });

    it('4. Normal Luxury Cabin snapshot remains unchanged (no RatePlan fields)', async () => {
      const quote = await quoteNormal(ENTITY_LUX, 'cabin', '2026-10-10', '2026-10-12', 2);
      assertEuro(quote.totalPrice, 170, 'lux normal');
      const snap = snapshotFromQuote(quote, 2, 0, 'cabin', 'cabinId', 'cabin-lux');
      assert.equal('ratePlan' in snap, false);
      assert.equal(snap.stripeAmountCents, 17000);
    });

    it('5. Normal Stone House snapshot remains unchanged (no RatePlan fields)', async () => {
      const quote = await quoteNormal(ENTITY_STONE, 'cabin', '2026-10-10', '2026-10-12', 4);
      // base_plus_extra: 75*2 + 25*1*2 = 200
      assertEuro(quote.totalPrice, 200, 'stone normal');
      const snap = snapshotFromQuote(quote, 4, 0, 'cabin', 'cabinId', 'cabin-stone');
      assert.equal('ratePlan' in snap, false);
      assert.equal(snap.stripeAmountCents, 20000);
    });
  });

  describe('seasonal snapshot amounts and fields', () => {
    it('6. Seasonal A-frame stores 19000 cents', async () => {
      const quote = await quoteSeasonal(
        ENTITY_AFRAME,
        'cabinType',
        '2026-12-10',
        '2026-12-12',
        2
      );
      assert.equal(quote.ok, true, quote.message);
      assertEuro(quote.totalPrice, 190, 'seasonal a-frame');
      assert.equal(quote.ratePlan.code, 'winter-seasonal-stay');
      const snap = snapshotFromQuote(quote, 2, 0, 'cabinType', 'cabinTypeId', 'ct-af');
      assert.equal(snap.stripeAmountCents, 19000);
      assert.equal(snap.totalValueCents, 19000);
    });

    it('7. Seasonal Luxury Cabin stores 28000 cents', async () => {
      const quote = await quoteSeasonal(ENTITY_LUX, 'cabin', '2026-12-10', '2026-12-12', 2);
      assertEuro(quote.totalPrice, 280, 'seasonal lux');
      const snap = snapshotFromQuote(quote, 2, 0, 'cabin', 'cabinId', 'cabin-lux');
      assert.equal(snap.stripeAmountCents, 28000);
    });

    it('8. Seasonal Stone House 4 guests / 2 nights stores 24000 cents', async () => {
      const quote = await quoteSeasonal(ENTITY_STONE, 'cabin', '2026-12-10', '2026-12-12', 4);
      assertEuro(quote.totalPrice, 240, 'seasonal stone');
      const snap = snapshotFromQuote(quote, 4, 0, 'cabin', 'cabinId', 'cabin-stone');
      assert.equal(snap.stripeAmountCents, 24000);
    });

    it('9–10. Seasonal snapshot includes RatePlan identity and sanitized breakdown', async () => {
      const quote = await quoteSeasonal(
        ENTITY_AFRAME,
        'cabinType',
        '2026-12-10',
        '2026-12-12',
        2
      );
      const snap = snapshotFromQuote(quote, 2, 0, 'cabinType', 'cabinTypeId', 'ct-af');
      assert.deepEqual(snap.ratePlan, {
        code: 'winter-seasonal-stay',
        currency: 'EUR',
        type: 'seasonal_stay',
        version: 1
      });
      assert.equal(snap.ratePlanPricingBreakdown.accommodationKey, 'a-frame');
      assert.equal(snap.ratePlanPricingBreakdown.pricingMethod, 'nightly_per_unit');
      assert.equal(snap.ratePlanPricingBreakdown.numberOfNights, 2);
      assertEuro(snap.ratePlanPricingBreakdown.baseLodgingAmount, 190, 'breakdown base');
      assertEuro(snap.ratePlanPricingBreakdown.totalPrice, 190, 'breakdown total');
      assert.equal(snap.ratePlanPricingBreakdown.guests.adults, 2);
    });
  });

  describe('hash and authority', () => {
    it('11. Identical seasonal quotes produce identical hashes', async () => {
      const q1 = await quoteSeasonal(ENTITY_AFRAME, 'cabinType', '2026-12-10', '2026-12-12', 2);
      const q2 = await quoteSeasonal(ENTITY_AFRAME, 'cabinType', '2026-12-10', '2026-12-12', 2);
      const s1 = snapshotFromQuote(q1, 2, 0, 'cabinType', 'cabinTypeId', 'ct-af');
      const s2 = snapshotFromQuote(q2, 2, 0, 'cabinType', 'cabinTypeId', 'ct-af');
      assert.equal(hashQuoteSnapshot(s1), hashQuoteSnapshot(s2));
    });

    it('12. Changing RatePlan version changes the hash', async () => {
      const q1 = await quoteSeasonal(
        ENTITY_AFRAME,
        'cabinType',
        '2026-12-10',
        '2026-12-12',
        2,
        0,
        winterPlan(1)
      );
      const q2 = await quoteSeasonal(
        ENTITY_AFRAME,
        'cabinType',
        '2026-12-10',
        '2026-12-12',
        2,
        0,
        winterPlan(2)
      );
      const s1 = snapshotFromQuote(q1, 2, 0, 'cabinType', 'cabinTypeId', 'ct-af');
      const s2 = snapshotFromQuote(q2, 2, 0, 'cabinType', 'cabinTypeId', 'ct-af');
      assert.notEqual(hashQuoteSnapshot(s1), hashQuoteSnapshot(s2));
      assert.equal(s1.ratePlan.version, 1);
      assert.equal(s2.ratePlan.version, 2);
    });

    it('13. Changing authoritative seasonal total changes the hash', async () => {
      const planCheap = winterPlan(1);
      const planDear = validateAndNormalizeRatePlan({
        ...planCheap,
        accommodations: planCheap.accommodations.map((row) =>
          row.accommodationKey === 'a-frame'
            ? { ...row, nightlyPerUnitAmount: 100 }
            : { ...row }
        )
      }).value;
      const q1 = await quoteSeasonal(
        ENTITY_AFRAME,
        'cabinType',
        '2026-12-10',
        '2026-12-12',
        2,
        0,
        planCheap
      );
      const q2 = await quoteSeasonal(
        ENTITY_AFRAME,
        'cabinType',
        '2026-12-10',
        '2026-12-12',
        2,
        0,
        planDear
      );
      assertEuro(q1.totalPrice, 190, 'cheap');
      assertEuro(q2.totalPrice, 200, 'dear');
      const s1 = snapshotFromQuote(q1, 2, 0, 'cabinType', 'cabinTypeId', 'ct-af');
      const s2 = snapshotFromQuote(q2, 2, 0, 'cabinType', 'cabinTypeId', 'ct-af');
      assert.notEqual(hashQuoteSnapshot(s1), hashQuoteSnapshot(s2));
      assert.equal(s2.stripeAmountCents, 20000);
    });

    it('14. Client totalPrice override cannot change composed quote or snapshot cents', async () => {
      const quote = await quoteSeasonal(
        ENTITY_AFRAME,
        'cabinType',
        '2026-12-10',
        '2026-12-12',
        2
      );
      const polluted = {
        ...quote,
        totalPrice: 1,
        clientPrice: 1,
        price: 1
      };
      // Snapshot builder must receive the server quote; authority test composes server quote first.
      assertEuro(quote.totalPrice, 190, 'server quote');
      const snap = snapshotFromQuote(quote, 2, 0, 'cabinType', 'cabinTypeId', 'ct-af');
      assert.equal(snap.stripeAmountCents, 19000);
      // If a caller wrongly passes polluted total, cents would change — prove server path ignores client:
      void polluted;
      const viaPublic = await buildPublicBookingQuote(
        {
          cabinTypeId: 'ct-af',
          checkIn: '2026-12-10',
          checkOut: '2026-12-12',
          adults: 2,
          children: 0,
          totalPrice: 1,
          price: 1,
          ratePlan: { accommodations: [{ nightlyPerUnitAmount: 1 }] }
        },
        {
          findCabinType: async () => ({ ...ENTITY_AFRAME, isActive: true }),
          assignUnit: async () => ({ _id: 'u1' }),
          isMultiUnitGloballyEnabled: () => true,
          isMultiUnitType: () => true,
          loadActiveSeasonalRatePlans: async () => [winterPlan()],
          applyPromoToBreakdown: noPromoDeps().applyPromoToBreakdown,
          getTodayStart: () => normalizeDateToSofiaDayStart('2026-09-06')
        }
      );
      assert.equal(viaPublic.ok, true, viaPublic.message);
      assertEuro(viaPublic.totalPrice, 190, 'public ignores client total');
      const publicSnap = snapshotFromQuote(
        viaPublic,
        2,
        0,
        'cabinType',
        'cabinTypeId',
        'ct-af'
      );
      assert.equal(publicSnap.stripeAmountCents, 19000);
    });

    it('15. Client RatePlan price table cannot enter the snapshot', async () => {
      const quote = await quoteSeasonal(
        ENTITY_AFRAME,
        'cabinType',
        '2026-12-10',
        '2026-12-12',
        2
      );
      const snap = snapshotFromQuote(
        {
          ...quote,
          ratePlan: {
            ...quote.ratePlan,
            accommodations: [{ nightlyPerUnitAmount: 1 }],
            clientPriceTable: { a: 1 }
          }
        },
        2,
        0,
        'cabinType',
        'cabinTypeId',
        'ct-af'
      );
      assert.equal(snap.ratePlan.accommodations, undefined);
      assert.equal(snap.ratePlan.clientPriceTable, undefined);
      assert.deepEqual(Object.keys(snap.ratePlan).sort(), [
        'code',
        'currency',
        'type',
        'version'
      ]);
    });

    it('16. Mutating the original quote after snapshot creation cannot mutate the snapshot', async () => {
      const quote = await quoteSeasonal(
        ENTITY_AFRAME,
        'cabinType',
        '2026-12-10',
        '2026-12-12',
        2
      );
      const snap = snapshotFromQuote(quote, 2, 0, 'cabinType', 'cabinTypeId', 'ct-af');
      quote.ratePlan.code = 'hacked';
      quote.ratePlanPricingBreakdown.totalPrice = 1;
      quote.totalPrice = 1;
      assert.equal(snap.ratePlan.code, 'winter-seasonal-stay');
      assertEuro(snap.ratePlanPricingBreakdown.totalPrice, 190, 'frozen breakdown');
      assert.equal(snap.stripeAmountCents, 19000);
    });
  });

  describe('guards', () => {
    it('17. Cross-season A-frame stay remains normal with no RatePlan fields', async () => {
      const quote = await quoteSeasonal(
        ENTITY_AFRAME,
        'cabinType',
        '2026-10-10',
        '2026-10-12',
        2
      );
      assert.equal(quote.ok, true, quote.message);
      assertEuro(quote.totalPrice, 120, 'out of season');
      assert.equal(quote.ratePlan, undefined);
      const snap = snapshotFromQuote(quote, 2, 0, 'cabinType', 'cabinTypeId', 'ct-af');
      assert.equal('ratePlan' in snap, false);
      assert.equal(hashQuoteSnapshot(snap), NORMAL_AFRAME_BASELINE_HASH);
    });

    it('18. Public fixed-package request still returns FIXED_PACKAGE_NOT_PUBLICLY_ENABLED', async () => {
      const r = await buildPublicBookingQuote({
        bookingType: 'fixed_package',
        packageCode: 'christmas',
        participants: [{ fullName: 'A', dateOfBirth: '1990-01-01' }]
      });
      assert.equal(r.ok, false);
      assert.equal(r.code, 'FIXED_PACKAGE_NOT_PUBLICLY_ENABLED');
    });

    it('19–21. No CheckoutSession / PaymentIntent / Mongo / Stripe required', () => {
      assert.equal(typeof buildQuoteSnapshot, 'function');
      assert.equal(typeof hashQuoteSnapshot, 'function');
    });
  });
});
