'use strict';

/**
 * Guest-facing view of a booking for the unauthenticated GET /api/bookings/:id route.
 * Both views are explicit allowlists; any field not listed here is never returned.
 *
 * - Without a matching ?email: PUBLIC_BOOKING_FIELDS only (no personal data).
 * - With a matching ?email (the owner): PUBLIC_BOOKING_FIELDS plus OWNER_BOOKING_FIELDS,
 *   with guestInfo and legalAcceptance reduced to their own allowlists
 *   (legalAcceptance never includes ip or userAgent).
 *
 * Client consumer: ValleyGuide (no ?email; reads _id and cabinId/cabinTypeId.location).
 * No current consumer passes ?email to this route.
 */

const PUBLIC_BOOKING_FIELDS = Object.freeze([
  '_id',
  'status',
  'checkIn',
  'checkOut',
  'checkInDateOnly',
  'checkOutDateOnly',
  'adults',
  'children',
  'cabinId',
  'cabinTypeId',
  'unitId'
]);

/** Added for the owner, on top of PUBLIC_BOOKING_FIELDS. */
const OWNER_BOOKING_FIELDS = Object.freeze([
  'guestInfo',
  'totalPrice',
  'subtotalPrice',
  'discountAmount',
  'giftVoucherAppliedCents',
  'stripePaidAmountCents',
  'paymentSettlementStatus',
  'specialRequests',
  'tripType',
  'transportMethod',
  'romanticSetup',
  'promoCode',
  'legalAcceptance'
]);

const OWNER_GUEST_INFO_FIELDS = Object.freeze(['firstName', 'lastName', 'email', 'phone']);

/** Acceptance versions, timestamp, locale and accepted text. Never ip or userAgent. */
const OWNER_LEGAL_ACCEPTANCE_FIELDS = Object.freeze([
  'termsVersion',
  'activityRiskVersion',
  'cancellationPolicyCode',
  'cancellationPolicyVersion',
  'cancellationPolicyUrl',
  'acceptedAt',
  'locale',
  'checkbox1TextSnapshot',
  'checkbox2TextSnapshot'
]);

function normalizeEmail(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

/** True only when a non-empty query email equals the booking's guest email. */
function isBookingOwnerEmail(bookingObj, queryEmail) {
  const ownerEmail = normalizeEmail(bookingObj?.guestInfo?.email);
  const provided = normalizeEmail(queryEmail);
  return Boolean(provided && ownerEmail && provided === ownerEmail);
}

function pick(source, fields) {
  const out = {};
  if (!source || typeof source !== 'object') return out;
  for (const field of fields) {
    if (source[field] !== undefined) out[field] = source[field];
  }
  return out;
}

function buildPublicBookingView(bookingObj, { isOwner } = {}) {
  if (!isOwner) return pick(bookingObj, PUBLIC_BOOKING_FIELDS);

  const view = pick(bookingObj, [...PUBLIC_BOOKING_FIELDS, ...OWNER_BOOKING_FIELDS]);
  if (view.guestInfo) view.guestInfo = pick(view.guestInfo, OWNER_GUEST_INFO_FIELDS);
  if (view.legalAcceptance) {
    view.legalAcceptance = pick(view.legalAcceptance, OWNER_LEGAL_ACCEPTANCE_FIELDS);
  }
  return view;
}

module.exports = {
  PUBLIC_BOOKING_FIELDS,
  OWNER_BOOKING_FIELDS,
  OWNER_GUEST_INFO_FIELDS,
  OWNER_LEGAL_ACCEPTANCE_FIELDS,
  isBookingOwnerEmail,
  buildPublicBookingView
};
