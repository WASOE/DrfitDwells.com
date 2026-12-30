'use strict';

/**
 * Payment proof for REBOOK replacement bookings (D-12 guard).
 *
 * A replacement is deliberately created without Stripe/voucher fields: its
 * coverage is transferred by the completed REBOOK StayChange and the original
 * Payments stay on the source (stay-change plan §5.7, §8). For guest messaging
 * the replacement therefore inherits the payment proof of the booking it
 * replaced, verified through each completed REBOOK link back to the original.
 */

const Booking = require('../../models/Booking');
const StayChange = require('../../models/StayChange');

const MAX_REBOOK_HOPS = 10;

/** Original (non-replacement) booking a REBOOK replacement descends from, or null. */
async function resolveRebookOriginBooking(booking) {
  let current = booking;
  for (let hop = 0; hop < MAX_REBOOK_HOPS; hop += 1) {
    if (!current?.settledByStayChangeId) return hop === 0 ? null : current;
    // eslint-disable-next-line no-await-in-loop
    const sc = await StayChange.findById(current.settledByStayChangeId)
      .select('kind status bookingId targetBookingId').lean();
    if (!sc || sc.kind !== 'rebook' || sc.status !== 'completed' ||
        String(sc.targetBookingId) !== String(current._id)) {
      return null;
    }
    // eslint-disable-next-line no-await-in-loop
    current = await Booking.findById(sc.bookingId)
      .select('_id paymentMethod stripePaymentIntentId giftVoucherRedemptionId settledByStayChangeId').lean();
    if (!current) return null;
  }
  return null;
}

/**
 * True when the booking passes the guard itself, or is a verified REBOOK
 * replacement whose original booking passes it.
 */
async function passesPaymentProofIncludingRebook(booking, passesPaymentProofGuard) {
  if (passesPaymentProofGuard(booking)) return true;
  if (!booking?.settledByStayChangeId) return false;
  const origin = await resolveRebookOriginBooking(booking);
  return Boolean(origin) && passesPaymentProofGuard(origin);
}

module.exports = { resolveRebookOriginBooking, passesPaymentProofIncludingRebook };
