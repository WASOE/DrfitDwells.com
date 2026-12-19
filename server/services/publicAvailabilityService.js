/**
 * Canonical guest-facing availability: internal bookings + AvailabilityBlock rows
 * (external_hold, manual_block, maintenance, reservation) with exclusive-end semantics
 * and Europe/Sofia day alignment via normalizeExclusiveDateRange.
 *
 * B5: exclusive fixed-package RatePlans block normal stays that overlap their dates
 * for package accommodations (without creating generic blocked dates).
 */
const AvailabilityBlock = require('../models/AvailabilityBlock');
const Booking = require('../models/Booking');
const Cabin = require('../models/Cabin');
const Unit = require('../models/Unit');
const CabinType = require('../models/CabinType');
const { availabilityBlockUnitScopeClause } = require('./calendar/unitCalendarShared');
const { normalizeExclusiveDateRange, formatSofiaDateOnly } = require('../utils/dateTime');
const { BLOCKING_BOOKING_STATUSES } = require('./calendar/blockingStatusConstants');
const {
  isUnitCommerciallyAssignable
} = require('./inventory/cabinTypeCommercialCapacity');
const {
  listBlockingUnitCheckoutClaims,
  listBlockingCabinCheckoutClaims,
  listBlockingUnitBookingOwnedClaims,
  listBlockingCabinBookingOwnedClaims
} = require('./inventory/checkoutNightClaimVisibility');
const {
  evaluateNormalStayExclusivity,
  isInventoryResourceReadyForArrival,
  RatePlanAvailabilityError
} = require('./ratePlanAvailabilityService');

const BLOCKING_BLOCK_TYPES = ['external_hold', 'manual_block', 'maintenance', 'reservation', 'checkout_hold'];

async function isBlockedByExclusivePackage(accommodationKey, checkInInput, checkOutInput, opts = {}) {
  if (!accommodationKey) return false;
  if (opts.skipExclusivePackageCheck) return false;
  try {
    const result = await evaluateNormalStayExclusivity({
      accommodationKey,
      checkIn: checkInInput,
      checkOut: checkOutInput,
      loadExclusiveFixedPackages: opts.loadExclusiveFixedPackages
    });
    return result.blocked === true;
  } catch (err) {
    if (err instanceof RatePlanAvailabilityError) {
      const e = new Error(err.message);
      e.code = err.code;
      e.status = 503;
      e.details = err.details;
      throw e;
    }
    throw err;
  }
}

function cabinLegacyBlockedDatesOverlap(blockedDates, startDate, endDate) {
  const moment = require('moment');
  const arr = Array.isArray(blockedDates) ? blockedDates : [];
  return arr.some((blockedDate) => {
    const blocked = moment(blockedDate).startOf('day').toDate();
    return blocked >= startDate && blocked < endDate;
  });
}

async function findParentCabinForCabinType(cabinTypeId) {
  return Cabin.findOne({
    isActive: true,
    $or: [{ cabinTypeId }, { cabinTypeRef: cabinTypeId }]
  })
    .select('_id')
    .lean();
}

function activeCheckoutHoldClause() {
  const now = new Date();
  return {
    $or: [
      { blockType: { $ne: 'checkout_hold' } },
      {
        blockType: 'checkout_hold',
        $or: [{ expiresAt: null }, { expiresAt: { $exists: false } }, { expiresAt: { $gt: now } }]
      }
    ]
  };
}

async function countBlockingBlocksForSingleCabin(cabinId, startDate, endDate) {
  return AvailabilityBlock.countDocuments({
    cabinId,
    status: 'active',
    blockType: { $in: BLOCKING_BLOCK_TYPES },
    startDate: { $lt: endDate },
    endDate: { $gt: startDate },
    $and: [
      { $or: [{ unitId: null }, { unitId: { $exists: false } }] },
      activeCheckoutHoldClause()
    ]
  });
}

async function countBlockingBlocksForUnit(parentCabinId, unitId, startDate, endDate) {
  return AvailabilityBlock.countDocuments({
    cabinId: parentCabinId,
    status: 'active',
    blockType: { $in: BLOCKING_BLOCK_TYPES },
    startDate: { $lt: endDate },
    endDate: { $gt: startDate },
    $and: [availabilityBlockUnitScopeClause(unitId), activeCheckoutHoldClause()]
  });
}

/**
 * @returns {{ startDate: Date, endDate: Date }}
 */
function normalizeGuestStayRange(checkInInput, checkOutInput) {
  return normalizeExclusiveDateRange(checkInInput, checkOutInput);
}

/**
 * Single-cabin (cabinId) guest stay: bookings + blocks + legacy cabin.blockedDates.
 * @param {object} [opts]
 */
async function isSingleCabinGuestStayAvailable(cabin, checkInInput, checkOutInput, opts = {}) {
  const { startDate, endDate } = normalizeGuestStayRange(checkInInput, checkOutInput);

  if (!isInventoryResourceReadyForArrival(cabin, formatSofiaDateOnly(startDate))) {
    return false;
  }

  const slug = cabin.slug != null ? String(cabin.slug).trim().toLowerCase() : '';
  if (slug && (await isBlockedByExclusivePackage(slug, startDate, endDate, opts))) {
    return false;
  }

  if (cabinLegacyBlockedDatesOverlap(cabin.blockedDates, startDate, endDate)) {
    return false;
  }

  const [bookingCount, blockCount, checkoutClaimBlocks, bookingOwnedClaimBlocks] = await Promise.all([
    Booking.countDocuments({
      cabinId: cabin._id,
      status: { $in: BLOCKING_BOOKING_STATUSES },
      checkIn: { $lt: endDate },
      checkOut: { $gt: startDate }
    }),
    countBlockingBlocksForSingleCabin(cabin._id, startDate, endDate),
    listBlockingCabinCheckoutClaims({
      cabinId: cabin._id,
      startDate,
      endDate,
      now: opts.now,
      excludeCheckoutId: opts.excludeCheckoutId,
      excludeLeaseId: opts.excludeLeaseId
    }),
    listBlockingCabinBookingOwnedClaims({
      cabinId: cabin._id,
      startDate,
      endDate,
      excludeBookingId: opts.excludeBookingId
    })
  ]);

  return (
    bookingCount === 0 &&
    blockCount === 0 &&
    checkoutClaimBlocks.length === 0 &&
    bookingOwnedClaimBlocks.length === 0
  );
}

/**
 * Multi-unit: one physical unit. Blocks keyed by parent Cabin + optional unitId.
 * @param {object|null} parentCabinHint - from findParentCabinForCabinType (avoid N+1 in loops)
 * @param {object} [opts]
 */
async function isUnitGuestStayAvailable(
  unitId,
  cabinTypeId,
  checkInInput,
  checkOutInput,
  parentCabinHint = null,
  opts = {}
) {
  const unit = opts.unitDoc || (await Unit.findById(unitId));
  if (!unit || !unit.isActive) return false;
  if (String(unit.cabinTypeId) !== String(cabinTypeId)) return false;

  const { startDate, endDate } = normalizeGuestStayRange(checkInInput, checkOutInput);

  if (!isInventoryResourceReadyForArrival(unit, formatSofiaDateOnly(startDate))) {
    return false;
  }

  let accommodationKey = opts.accommodationKey;
  if (!accommodationKey) {
    const cabinType = await CabinType.findById(cabinTypeId).select('slug').lean();
    accommodationKey = cabinType && cabinType.slug ? String(cabinType.slug).toLowerCase() : '';
  }
  if (
    accommodationKey &&
    (await isBlockedByExclusivePackage(accommodationKey, startDate, endDate, opts))
  ) {
    return false;
  }

  const unitBlocked = Array.isArray(unit.blockedDates) ? unit.blockedDates : [];
  if (cabinLegacyBlockedDatesOverlap(unitBlocked, startDate, endDate)) {
    return false;
  }

  const parentCabin = parentCabinHint !== undefined ? parentCabinHint : await findParentCabinForCabinType(cabinTypeId);
  const blockPromise = parentCabin
    ? countBlockingBlocksForUnit(parentCabin._id, unit._id, startDate, endDate)
    : Promise.resolve(0);

  const [bookingCount, blockCount, checkoutClaimBlocks, bookingOwnedClaimBlocks] = await Promise.all([
    Booking.countDocuments({
      unitId: unit._id,
      status: { $in: BLOCKING_BOOKING_STATUSES },
      checkIn: { $lt: endDate },
      checkOut: { $gt: startDate }
    }),
    blockPromise,
    listBlockingUnitCheckoutClaims({
      unitId: unit._id,
      startDate,
      endDate,
      now: opts.now,
      excludeCheckoutId: opts.excludeCheckoutId,
      excludeLeaseId: opts.excludeLeaseId
    }),
    listBlockingUnitBookingOwnedClaims({
      unitId: unit._id,
      startDate,
      endDate,
      excludeBookingId: opts.excludeBookingId
    })
  ]);

  if (
    bookingCount > 0 ||
    blockCount > 0 ||
    checkoutClaimBlocks.length > 0 ||
    bookingOwnedClaimBlocks.length > 0
  ) {
    return false;
  }

  // Pooled commercial capacity: unallocated cabinType bookings consume slots
  // against free physical units (I6). Physical UnitNightClaim ≠ capacity.
  if (opts.skipCommercialCapacity) {
    return true;
  }
  return isUnitCommerciallyAssignable({
    unitId: unit._id,
    cabinTypeId,
    checkIn: startDate,
    checkOut: endDate,
    excludeBookingId: opts.excludeBookingId,
    excludeCheckoutId: opts.excludeCheckoutId,
    excludeLeaseId: opts.excludeLeaseId,
    now: opts.now
  });
}

async function assertSingleCabinGuestStayAvailableOrThrow(cabin, checkInInput, checkOutInput) {
  const ok = await isSingleCabinGuestStayAvailable(cabin, checkInInput, checkOutInput);
  if (!ok) {
    const err = new Error('NOT_AVAILABLE');
    err.code = 'NOT_AVAILABLE';
    err.status = 409;
    throw err;
  }
}

async function assertUnitGuestStayAvailableOrThrow(unitId, cabinTypeId, checkInInput, checkOutInput) {
  const ok = await isUnitGuestStayAvailable(unitId, cabinTypeId, checkInInput, checkOutInput);
  if (!ok) {
    const err = new Error('NOT_AVAILABLE');
    err.code = 'NOT_AVAILABLE';
    err.status = 409;
    throw err;
  }
}

module.exports = {
  BLOCKING_BLOCK_TYPES,
  normalizeGuestStayRange,
  findParentCabinForCabinType,
  isSingleCabinGuestStayAvailable,
  isUnitGuestStayAvailable,
  assertSingleCabinGuestStayAvailableOrThrow,
  assertUnitGuestStayAvailableOrThrow,
  countBlockingBlocksForSingleCabin,
  countBlockingBlocksForUnit,
  isBlockedByExclusivePackage
};
