'use strict';

/**
 * Guest-facing view of a booking for the unauthenticated GET /api/bookings/:id route.
 *
 * - Without a matching ?email: only the explicit, non-personal allowlist below.
 * - With a matching ?email (the owner): the booking as before, minus fields a guest must
 *   never receive (consent IP/user agent, Stripe customer/payment-method IDs, internal
 *   refund/settlement/review notes and ops-only audit data).
 */

/** Non-owner allowlist. Client consumer: ValleyGuide (_id, cabinId/cabinTypeId.location). */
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

/** Top-level fields removed even for the owner. */
const OWNER_HIDDEN_FIELDS = Object.freeze([
  'stripeCustomerId',
  'stripeReusablePaymentMethodId',
  'cancellationSettlement',
  'cancellationReview',
  'cleaningNotes',
  'legalConsentEvidenceAudit',
  'metadata'
]);

/** legalAcceptance sub-fields removed even for the owner. */
const OWNER_HIDDEN_LEGAL_ACCEPTANCE_FIELDS = Object.freeze(['ip', 'userAgent']);

function normalizeEmail(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

/** True only when a non-empty query email equals the booking's guest email. */
function isBookingOwnerEmail(bookingObj, queryEmail) {
  const ownerEmail = normalizeEmail(bookingObj?.guestInfo?.email);
  const provided = normalizeEmail(queryEmail);
  return Boolean(provided && ownerEmail && provided === ownerEmail);
}

function buildPublicBookingView(bookingObj, { isOwner } = {}) {
  if (!isOwner) {
    const view = {};
    for (const field of PUBLIC_BOOKING_FIELDS) {
      if (bookingObj[field] !== undefined) view[field] = bookingObj[field];
    }
    return view;
  }

  const view = { ...bookingObj };
  for (const field of OWNER_HIDDEN_FIELDS) delete view[field];
  if (view.legalAcceptance && typeof view.legalAcceptance === 'object') {
    view.legalAcceptance = { ...view.legalAcceptance };
    for (const field of OWNER_HIDDEN_LEGAL_ACCEPTANCE_FIELDS) delete view.legalAcceptance[field];
  }
  return view;
}

module.exports = {
  PUBLIC_BOOKING_FIELDS,
  OWNER_HIDDEN_FIELDS,
  OWNER_HIDDEN_LEGAL_ACCEPTANCE_FIELDS,
  isBookingOwnerEmail,
  buildPublicBookingView
};
