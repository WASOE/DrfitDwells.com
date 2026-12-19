/**
 * Authoritative Winter Village pricing tests (integer cents).
 */
const assert = require('assert');
const {
  normaliseAndPrice,
  FIXED_DATES,
  WELLNESS_ADDON_CENTS
} = require('../services/winterVillage/winterVillagePricing');

function ok(input) {
  const result = normaliseAndPrice(input);
  assert.equal(result.ok, true, result.message || 'expected ok');
  return result;
}

function reject(input, messageRe) {
  const result = normaliseAndPrice(input);
  assert.equal(result.ok, false, 'expected rejection');
  if (messageRe) assert.match(result.message || '', messageRe);
  return result;
}

function run() {
  // A-frame Winter Cabin Stay
  {
    const r = ok({
      productId: 'stay',
      accommodationId: 'a-frame',
      checkIn: '2026-12-01',
      checkOut: '2026-12-03',
      adults: 2
    });
    assert.equal(r.totalCents, 19000);
    assert.equal(r.nights, 2);
  }

  // Luxury Cabin Winter Cabin Stay
  {
    const r = ok({
      productId: 'stay',
      accommodationId: 'lux-cabin',
      checkIn: '2026-12-01',
      checkOut: '2026-12-04',
      adults: 2
    });
    assert.equal(r.totalCents, 42000);
  }

  // Stone House per-person
  {
    const r = ok({
      productId: 'stay',
      accommodationId: 'stone-house',
      checkIn: '2026-12-01',
      checkOut: '2026-12-03',
      guests: 3
    });
    assert.equal(r.totalCents, 18000);
  }

  // 2-night minimum
  {
    reject(
      {
        productId: 'stay',
        accommodationId: 'a-frame',
        checkIn: '2026-12-01',
        checkOut: '2026-12-02',
        adults: 2
      },
      /minimum stay/i
    );
  }

  // €45 wellness add-on
  {
    const r = ok({
      productId: 'stay',
      accommodationId: 'a-frame',
      checkIn: '2026-12-01',
      checkOut: '2026-12-03',
      adults: 2,
      wellnessSelected: true
    });
    assert.equal(r.totalCents, 19000 + WELLNESS_ADDON_CENTS);
  }

  // Parent & Child packages
  {
    assert.equal(
      ok({
        productId: 'parent-child',
        accommodationId: 'a-frame',
        checkIn: FIXED_DATES['parent-child-jan'].checkIn,
        checkOut: FIXED_DATES['parent-child-jan'].checkOut,
        dateId: 'parent-child-jan'
      }).totalCents,
      42000
    );
    assert.equal(
      ok({
        productId: 'parent-child',
        accommodationId: 'lux-cabin',
        checkIn: FIXED_DATES['parent-child-jan'].checkIn,
        checkOut: FIXED_DATES['parent-child-jan'].checkOut
      }).totalCents,
      52000
    );
    assert.equal(
      ok({
        productId: 'parent-child',
        accommodationId: 'stone-house',
        checkIn: FIXED_DATES['parent-child-jan'].checkIn,
        checkOut: FIXED_DATES['parent-child-jan'].checkOut,
        adults: 2,
        children4to12: 1,
        under4: 0
      }).totalCents,
      52000
    );
  }

  // Christmas packages
  {
    assert.equal(
      ok({
        productId: 'christmas',
        accommodationId: 'a-frame',
        checkIn: FIXED_DATES.christmas.checkIn,
        checkOut: FIXED_DATES.christmas.checkOut,
        dateId: 'christmas'
      }).totalCents,
      79000
    );
    assert.equal(
      ok({
        productId: 'christmas',
        accommodationId: 'lux-cabin',
        checkIn: FIXED_DATES.christmas.checkIn,
        checkOut: FIXED_DATES.christmas.checkOut
      }).totalCents,
      95000
    );
    assert.equal(
      ok({
        productId: 'christmas',
        accommodationId: 'stone-house',
        checkIn: FIXED_DATES.christmas.checkIn,
        checkOut: FIXED_DATES.christmas.checkOut,
        adults: 2,
        children4to12: 1,
        under4: 1
      }).totalCents,
      80000
    );
  }

  // Children under 4 free
  {
    const withUnder4 = ok({
      productId: 'christmas',
      accommodationId: 'stone-house',
      checkIn: FIXED_DATES.christmas.checkIn,
      checkOut: FIXED_DATES.christmas.checkOut,
      adults: 2,
      children4to12: 1,
      under4: 1
    });
    const withoutUnder4 = ok({
      productId: 'christmas',
      accommodationId: 'stone-house',
      checkIn: FIXED_DATES.christmas.checkIn,
      checkOut: FIXED_DATES.christmas.checkOut,
      adults: 2,
      children4to12: 1,
      under4: 0
    });
    assert.equal(withUnder4.totalCents, withoutUnder4.totalCents);
  }

  // Reject wellness on hosted packages
  {
    reject(
      {
        productId: 'parent-child',
        accommodationId: 'a-frame',
        checkIn: FIXED_DATES['parent-child-jan'].checkIn,
        checkOut: FIXED_DATES['parent-child-jan'].checkOut,
        wellnessSelected: true
      },
      /already included/i
    );
  }

  // Fixed package dates
  {
    reject(
      {
        productId: 'christmas',
        accommodationId: 'a-frame',
        checkIn: '2026-12-20',
        checkOut: '2026-12-23'
      },
      /only available/i
    );
  }

  // Accommodation capacity
  {
    reject(
      {
        productId: 'stay',
        accommodationId: 'stone-house',
        checkIn: '2026-12-01',
        checkOut: '2026-12-03',
        guests: 2
      },
      /3 to 6/i
    );
  }

  // Client total manipulation is rejected
  {
    reject(
      {
        productId: 'stay',
        accommodationId: 'a-frame',
        checkIn: '2026-12-01',
        checkOut: '2026-12-03',
        adults: 2,
        totalCents: 1
      },
      /does not match server pricing/i
    );
  }

  // Opening weekend fixed dates
  {
    const r = ok({
      productId: 'stay',
      accommodationId: 'a-frame',
      checkIn: FIXED_DATES.opening.checkIn,
      checkOut: FIXED_DATES.opening.checkOut,
      dateId: 'opening'
    });
    assert.equal(r.totalCents, 19000);
  }

  console.log('winterVillagePricing.test.cjs: all assertions passed');
}

run();
