'use strict';

const Booking = require('../../models/Booking');
const { buildBookingRef } = require('../bookings/bookingConfirmationReadModel');
const { formatSofiaDateOnly } = require('../../utils/dateTime');
const { issueAccessToken } = require('./reservationCreditAccessTokenService');
const { sendCreditRequestLinkEmail } = require('./reservationCreditRequestEmailService');

/**
 * Manual identification fallback. Always returns a generic response and only
 * ever emails a secure link to the address already recorded on the matched
 * reservation. No booking-existence enumeration.
 */
function normalizeEmail(email) {
  const s = email == null ? '' : String(email).trim().toLowerCase();
  return s || null;
}

function normalizeName(name) {
  return String(name == null ? '' : name).trim().toLowerCase().replace(/\s+/g, ' ');
}

function normalizeRef(ref) {
  return String(ref == null ? '' : ref).trim().toUpperCase();
}

async function findMatchingBooking({ reservationReference, fullName, bookingEmail, arrivalDate }) {
  const emailNormalized = normalizeEmail(bookingEmail);
  if (!emailNormalized) return null;

  const candidates = await Booking.find({ 'guestInfo.email': emailNormalized }).limit(25);
  const ref = normalizeRef(reservationReference);
  const name = normalizeName(fullName);
  const arrival = String(arrivalDate || '').trim();

  const matches = candidates.filter((booking) => {
    const checkInDateOnly = booking.checkIn ? formatSofiaDateOnly(booking.checkIn) : '';
    const expectedRef = normalizeRef(buildBookingRef(booking._id, checkInDateOnly));
    const bookingName = normalizeName(
      `${booking.guestInfo?.firstName || ''} ${booking.guestInfo?.lastName || ''}`
    );
    return expectedRef === ref && bookingName === name && checkInDateOnly === arrival;
  });

  if (matches.length !== 1) return null;
  return matches[0];
}

/**
 * @returns {Promise<{ ok: true, generic: true }>} always generic.
 */
async function requestSecureLink({
  reservationReference,
  fullName,
  bookingEmail,
  arrivalDate,
  language = 'en',
  now = new Date()
} = {}) {
  const booking = await findMatchingBooking({
    reservationReference,
    fullName,
    bookingEmail,
    arrivalDate
  });

  if (booking) {
    const issued = await issueAccessToken({ booking });
    if (issued.ok) {
      try {
        await sendCreditRequestLinkEmail({ booking, url: issued.url, language });
      } catch (error) {
        // Delivery failure must not change the generic response.
        console.error('[credit-request-lookup] link email failed', error?.message || error);
      }
    }
  }

  return { ok: true, generic: true };
}

module.exports = {
  normalizeEmail,
  normalizeName,
  normalizeRef,
  findMatchingBooking,
  requestSecureLink
};
