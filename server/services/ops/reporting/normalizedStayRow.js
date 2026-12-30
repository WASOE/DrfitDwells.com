'use strict';

const { formatSofiaDateOnly } = require('../../../utils/dateTime');
const { resolveBookingPropertyKind } = require('./propertyKindJoin');

function bookingRevenueCents(booking) {
  if (Number.isFinite(booking?.totalValueCents) && booking.totalValueCents != null) {
    return Math.max(0, Math.round(booking.totalValueCents));
  }
  const totalPrice = Number(booking?.totalPrice);
  if (!Number.isFinite(totalPrice)) return 0;
  return Math.max(0, Math.round(totalPrice * 100));
}

function nonNegativeCents(value) {
  if (value == null || !Number.isFinite(Number(value))) return 0;
  return Math.max(0, Math.round(Number(value)));
}

/**
 * Stripe payment snapshot, plus for a REBOOK replacement the cash collected on
 * the bookings it replaced and any recorded upgrade difference. The original's
 * Payments never move; it is excluded from revenue reporting instead.
 */
function bookingCashCollectedCents(booking) {
  return nonNegativeCents(booking?.stripePaidAmountCents) +
    nonNegativeCents(booking?.rebookReporting?.carriedCashCents) +
    nonNegativeCents(booking?.rebookReporting?.differencePaidCents);
}

/** Channel of the original sale; a REBOOK replacement keeps its origin's channel. */
function channelSource(booking) {
  return String(booking?.rebookReporting?.originSource || booking?.provenance?.source || '').trim();
}

/** Mongo expressions mirroring bookingCashCollectedCents / channelSource for aggregations. */
const CASH_COLLECTED_CENTS_EXPR = {
  $add: [
    { $max: [0, { $round: [{ $ifNull: ['$stripePaidAmountCents', 0] }, 0] }] },
    { $max: [0, { $round: [{ $ifNull: ['$rebookReporting.carriedCashCents', 0] }, 0] }] },
    { $max: [0, { $round: [{ $ifNull: ['$rebookReporting.differencePaidCents', 0] }, 0] }] }
  ]
};
const CHANNEL_SOURCE_EXPR = { $ifNull: ['$rebookReporting.originSource', '$provenance.source'] };

/** Fields reporting queries must select for these helpers. */
const REPORTING_BOOKING_FIELDS = 'stripePaidAmountCents rebookReporting provenance';

function resolveChannel(booking) {
  const source = channelSource(booking);
  if (source === 'guest_portal') return 'website';
  if (source === 'admin_manual' || source === 'operator_manual') return 'staff';
  return 'other';
}

function normalizeStayRow(booking, maps) {
  const { propertyKind, issue } = resolveBookingPropertyKind(booking, maps);
  const channel = resolveChannel(booking);

  return {
    bookingId: String(booking._id),
    propertyKind,
    propertyKindIssue: issue,
    status: booking.status,
    channel,
    checkInDateOnly: booking.checkIn ? formatSofiaDateOnly(booking.checkIn) : null,
    checkOutDateOnly: booking.checkOut ? formatSofiaDateOnly(booking.checkOut) : null,
    bookedRevenueCents: bookingRevenueCents(booking),
    cashCollectedCents: bookingCashCollectedCents(booking),
    cabinId: booking.cabinId ? String(booking.cabinId) : null,
    cabinTypeId: booking.cabinTypeId ? String(booking.cabinTypeId) : null,
    unitId: booking.unitId ? String(booking.unitId) : null,
    provenanceSource: booking?.provenance?.source || null,
    isZeroPriceManual:
      channel === 'staff' && bookingRevenueCents(booking) === 0,
    isMissingUnitOnValley:
      propertyKind === 'valley' && Boolean(booking.cabinTypeId) && !booking.unitId
  };
}

module.exports = {
  bookingRevenueCents,
  bookingCashCollectedCents,
  channelSource,
  CASH_COLLECTED_CENTS_EXPR,
  CHANNEL_SOURCE_EXPR,
  REPORTING_BOOKING_FIELDS,
  resolveChannel,
  normalizeStayRow
};
