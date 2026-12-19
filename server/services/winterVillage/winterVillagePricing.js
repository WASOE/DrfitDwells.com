/**
 * Authoritative Winter Village pricing (integer cents).
 * Client display rates must match; never trust client totals for charging.
 */

const CHILD_AGE = Object.freeze({
  freeUnderAge: 4,
  childMinAge: 4,
  childMaxAge: 12
});

const WELLNESS_ADDON_CENTS = 4500;

const PRODUCTS = Object.freeze({
  stay: Object.freeze({
    id: 'stay',
    name: 'Winter Cabin Stay',
    nightsFixed: null,
    minNights: 2,
    pricingType: 'per-night',
    units: Object.freeze({
      'a-frame': Object.freeze({ ratePerNightCents: 9500, guestsFixed: 2 }),
      'lux-cabin': Object.freeze({ ratePerNightCents: 14000, guestsFixed: 2 }),
      'stone-house': Object.freeze({
        ratePerPersonPerNightCents: 3000,
        minGuests: 3,
        maxGuests: 6,
        defaultGuests: 3
      })
    }),
    wellnessOptional: true,
    included: Object.freeze([
      'Heated private accommodation',
      'Access to the shared outdoor fire',
      'Sledges when snow conditions allow',
      'Self-guided walking routes',
      'Complete winter arrival instructions',
      'Access to the heated shared family room'
    ])
  }),
  'parent-child': Object.freeze({
    id: 'parent-child',
    name: 'Parent & Child Winter Weekend',
    nightsFixed: 2,
    minNights: 2,
    pricingType: 'package',
    units: Object.freeze({
      'a-frame': Object.freeze({ packagePriceCents: 42000, guestsFixed: 2 }),
      'lux-cabin': Object.freeze({ packagePriceCents: 52000, guestsFixed: 2 }),
      'stone-house': Object.freeze({
        adultPriceCents: 21000,
        childPriceCents: 10000,
        under4Free: true,
        minOccupancy: 3,
        maxOccupancy: 6,
        defaultAdults: 2,
        defaultChildren4to12: 1,
        defaultUnder4: 0
      })
    }),
    wellnessOptional: false,
    wellnessIncluded: true,
    included: Object.freeze([
      'Two nights in your selected accommodation',
      'Breakfast and dinner',
      'Return mountain transfer between the designated parking area and The Valley',
      'Guided snow or forest activity depending on conditions',
      'Parent-and-child activity',
      'Fireside evening',
      'Sledges and winter equipment',
      'Scheduled sauna and hot-tub session',
      'Access to the heated shared family room'
    ])
  }),
  christmas: Object.freeze({
    id: 'christmas',
    name: 'Christmas in The Valley',
    nightsFixed: 3,
    minNights: 3,
    pricingType: 'package',
    units: Object.freeze({
      'a-frame': Object.freeze({ packagePriceCents: 79000, guestsFixed: 2 }),
      'lux-cabin': Object.freeze({ packagePriceCents: 95000, guestsFixed: 2 }),
      'stone-house': Object.freeze({
        adultPriceCents: 32000,
        childPriceCents: 16000,
        under4Free: true,
        minOccupancy: 3,
        maxOccupancy: 6,
        defaultAdults: 2,
        defaultChildren4to12: 1,
        defaultUnder4: 0
      })
    }),
    wellnessOptional: false,
    wellnessIncluded: true,
    included: Object.freeze([
      'Three nights in your selected accommodation',
      'Breakfast and dinner',
      'Christmas Eve feast',
      'Santa visit and presents for the children',
      'Family snow activity when conditions allow',
      'Return mountain transfer between the designated parking area and The Valley',
      'Fireside activities',
      'Shared family film night',
      'Scheduled sauna and hot-tub session',
      'Access to the heated shared family room'
    ])
  })
});

const FIXED_DATES = Object.freeze({
  opening: Object.freeze({
    productId: 'stay',
    checkIn: '2026-12-11',
    checkOut: '2026-12-13',
    label: 'Winter Village Opening Weekend'
  }),
  christmas: Object.freeze({
    productId: 'christmas',
    checkIn: '2026-12-24',
    checkOut: '2026-12-27',
    label: 'Christmas in The Valley'
  }),
  'parent-child-jan': Object.freeze({
    productId: 'parent-child',
    checkIn: '2027-01-15',
    checkOut: '2027-01-17',
    label: 'Parent & Child Winter Weekend'
  }),
  'deep-winter': Object.freeze({
    productId: 'parent-child',
    checkIn: '2027-02-12',
    checkOut: '2027-02-14',
    label: 'Deep Winter Parent & Child Weekend'
  })
});

const SEASON = Object.freeze({
  earliestCheckIn: '2026-12-01',
  latestCheckOut: '2027-04-01'
});

const ACCOMMODATION_SLUGS = Object.freeze(['a-frame', 'lux-cabin', 'stone-house']);

function toNonNegInt(value, fallback = 0) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.floor(n));
}

function nightsBetween(checkInIso, checkOutIso) {
  const a = new Date(`${checkInIso}T12:00:00Z`);
  const b = new Date(`${checkOutIso}T12:00:00Z`);
  if (Number.isNaN(a.getTime()) || Number.isNaN(b.getTime())) return null;
  return Math.round((b.getTime() - a.getTime()) / 86400000);
}

function isoDateOnly(value) {
  if (!value || typeof value !== 'string') return null;
  const trimmed = value.trim().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return null;
  const d = new Date(`${trimmed}T12:00:00Z`);
  if (Number.isNaN(d.getTime())) return null;
  return trimmed;
}

/**
 * @param {object} input
 * @returns {{ ok: true, ... } | { ok: false, status: number, message: string }}
 */
function normaliseAndPrice(input = {}) {
  const productId = input.productId;
  const product = PRODUCTS[productId];
  if (!product) {
    return { ok: false, status: 400, message: 'Unknown Winter Village product' };
  }

  const accommodationId = String(input.accommodationId || '');
  if (!ACCOMMODATION_SLUGS.includes(accommodationId)) {
    return { ok: false, status: 400, message: 'Unknown Winter Village accommodation' };
  }

  const unit = product.units[accommodationId];
  if (!unit) {
    return { ok: false, status: 400, message: 'Accommodation is not available for this product' };
  }

  const checkIn = isoDateOnly(input.checkIn);
  const checkOut = isoDateOnly(input.checkOut);
  if (!checkIn || !checkOut) {
    return { ok: false, status: 400, message: 'Valid check-in and check-out dates are required' };
  }

  const nights = nightsBetween(checkIn, checkOut);
  if (nights == null || nights < 1) {
    return { ok: false, status: 400, message: 'Check-out must be after check-in' };
  }

  const dateId = input.dateId ? String(input.dateId) : null;
  if (dateId) {
    const fixed = FIXED_DATES[dateId];
    if (!fixed) {
      return { ok: false, status: 400, message: 'Unknown Winter Village date selection' };
    }
    if (fixed.productId !== productId) {
      return { ok: false, status: 400, message: 'Date selection does not match the selected product' };
    }
    if (fixed.checkIn !== checkIn || fixed.checkOut !== checkOut) {
      return {
        ok: false,
        status: 400,
        message: `This package is only available ${fixed.checkIn} to ${fixed.checkOut}`
      };
    }
  } else if (productId === 'christmas') {
    const fixed = FIXED_DATES.christmas;
    if (fixed.checkIn !== checkIn || fixed.checkOut !== checkOut) {
      return {
        ok: false,
        status: 400,
        message: 'Christmas in The Valley is only available 24 to 27 December 2026'
      };
    }
  } else if (productId === 'parent-child') {
    const allowed = [FIXED_DATES['parent-child-jan'], FIXED_DATES['deep-winter']];
    const match = allowed.find((d) => d.checkIn === checkIn && d.checkOut === checkOut);
    if (!match) {
      return {
        ok: false,
        status: 400,
        message:
          'Parent & Child Weekends are only available 15–17 January 2027 or 12–14 February 2027'
      };
    }
  } else if (productId === 'stay') {
    if (checkIn < SEASON.earliestCheckIn || checkOut > SEASON.latestCheckOut) {
      return {
        ok: false,
        status: 400,
        message: 'Private Winter Cabin Stays are available December 2026 through March 2027'
      };
    }
    if (nights < product.minNights) {
      return {
        ok: false,
        status: 400,
        message: `Minimum stay is ${product.minNights} nights`
      };
    }
  }

  if (product.nightsFixed != null && nights !== product.nightsFixed) {
    return {
      ok: false,
      status: 400,
      message: `This package requires exactly ${product.nightsFixed} nights`
    };
  }

  let guests = toNonNegInt(input.guests, unit.defaultGuests ?? unit.guestsFixed ?? 2);
  let adults = toNonNegInt(input.adults, unit.defaultAdults ?? 2);
  let children4to12 = toNonNegInt(input.children4to12, unit.defaultChildren4to12 ?? 0);
  let under4 = toNonNegInt(input.under4, unit.defaultUnder4 ?? 0);

  if (accommodationId === 'a-frame' || accommodationId === 'lux-cabin') {
    if (product.pricingType === 'package') {
      adults = 1;
      children4to12 = 1;
      under4 = 0;
      guests = 2;
    } else {
      guests = unit.guestsFixed || 2;
      adults = guests;
      children4to12 = 0;
      under4 = 0;
    }
  }

  if (accommodationId === 'stone-house') {
    const min = unit.minGuests ?? unit.minOccupancy ?? 3;
    const max = unit.maxGuests ?? unit.maxOccupancy ?? 6;
    if (product.pricingType === 'per-night') {
      if (guests < min || guests > max) {
        return {
          ok: false,
          status: 400,
          message: `Stone House requires ${min} to ${max} guests`
        };
      }
      adults = guests;
      children4to12 = 0;
      under4 = 0;
    } else {
      const occupancy = adults + children4to12 + under4;
      if (occupancy < min || occupancy > max) {
        return {
          ok: false,
          status: 400,
          message: `Stone House requires ${min} to ${max} guests`
        };
      }
      guests = occupancy;
    }
  }

  let wellnessSelected = Boolean(input.wellnessSelected);
  if (wellnessSelected && !product.wellnessOptional) {
    return {
      ok: false,
      status: 400,
      message: 'Sauna and hot-tub session is already included in this package'
    };
  }
  if (!product.wellnessOptional) {
    wellnessSelected = false;
  }

  const lines = [];
  let totalCents = 0;

  if (product.pricingType === 'per-night') {
    if (unit.ratePerNightCents != null) {
      const amount = unit.ratePerNightCents * nights;
      lines.push({
        label: `${nights} night${nights === 1 ? '' : 's'} × €${unit.ratePerNightCents / 100}`,
        amountCents: amount
      });
      totalCents += amount;
    } else if (unit.ratePerPersonPerNightCents != null) {
      const amount = unit.ratePerPersonPerNightCents * guests * nights;
      lines.push({
        label: `${guests} guests × ${nights} nights × €${unit.ratePerPersonPerNightCents / 100}`,
        amountCents: amount
      });
      totalCents += amount;
    }
    if (wellnessSelected) {
      lines.push({
        label: 'Scheduled sauna and hot-tub session',
        amountCents: WELLNESS_ADDON_CENTS
      });
      totalCents += WELLNESS_ADDON_CENTS;
    }
  } else if (unit.packagePriceCents != null) {
    lines.push({
      label: `Package for ${unit.guestsFixed || 2} people`,
      amountCents: unit.packagePriceCents
    });
    totalCents += unit.packagePriceCents;
  } else {
    if (adults > 0) {
      const amount = adults * unit.adultPriceCents;
      lines.push({
        label: `${adults} adult${adults === 1 ? '' : 's'} × €${unit.adultPriceCents / 100}`,
        amountCents: amount
      });
      totalCents += amount;
    }
    if (children4to12 > 0) {
      const amount = children4to12 * unit.childPriceCents;
      lines.push({
        label: `${children4to12} child${children4to12 === 1 ? '' : 'ren'} (ages ${CHILD_AGE.childMinAge}–${CHILD_AGE.childMaxAge}) × €${unit.childPriceCents / 100}`,
        amountCents: amount
      });
      totalCents += amount;
    }
    if (under4 > 0 && unit.under4Free) {
      lines.push({
        label: `${under4} child${under4 === 1 ? '' : 'ren'} under ${CHILD_AGE.freeUnderAge} (free)`,
        amountCents: 0
      });
    }
  }

  if (!Number.isFinite(totalCents) || totalCents <= 0) {
    return { ok: false, status: 400, message: 'Unable to calculate Winter Village total' };
  }

  // Never trust browser totals — reject clear manipulation attempts.
  if (input.totalCents != null || input.totalPrice != null || input.amountCents != null) {
    const claimedCents =
      input.totalCents != null
        ? toNonNegInt(input.totalCents, -1)
        : input.amountCents != null
          ? toNonNegInt(input.amountCents, -1)
          : Math.round(Number(input.totalPrice) * 100);
    if (Number.isFinite(claimedCents) && claimedCents >= 0 && claimedCents !== totalCents) {
      return {
        ok: false,
        status: 400,
        message: 'Quoted total does not match server pricing'
      };
    }
  }

  const inclusions = [...product.included];
  if (wellnessSelected) {
    inclusions.push('Scheduled sauna and hot-tub session');
  }

  // Booking guest fields: children = ages 4–12 + under 4 for capacity; split retained in metadata.
  const bookingChildren = children4to12 + under4;
  const bookingAdults = adults;

  return {
    ok: true,
    productId,
    productName: product.name,
    accommodationId,
    dateId,
    checkIn,
    checkOut,
    nights,
    guests,
    adults: bookingAdults,
    children: bookingChildren,
    children4to12,
    under4,
    wellnessSelected,
    wellnessIncluded: Boolean(product.wellnessIncluded),
    inclusions,
    lines,
    totalCents,
    totalPrice: totalCents / 100,
    subtotalPrice: totalCents / 100,
    discountAmount: 0,
    appliedPromoCode: null,
    promoSnapshot: null,
    promoInvalidReason: null
  };
}

module.exports = {
  CHILD_AGE,
  WELLNESS_ADDON_CENTS,
  PRODUCTS,
  FIXED_DATES,
  SEASON,
  ACCOMMODATION_SLUGS,
  normaliseAndPrice,
  nightsBetween
};
