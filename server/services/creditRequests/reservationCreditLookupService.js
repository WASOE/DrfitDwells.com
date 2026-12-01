'use strict';

const moment = require('moment-timezone');
const Booking = require('../../models/Booking');
const { buildBookingRef } = require('../bookings/bookingConfirmationReadModel');
const { PROPERTY_TIMEZONE, formatSofiaDateOnly } = require('../../utils/dateTime');
const { issueAccessToken } = require('./reservationCreditAccessTokenService');
const { sendCreditRequestLinkEmail } = require('./reservationCreditRequestEmailService');
const { redactSecretsFromText } = require('../../utils/redactAccessLogUrl');

const RECIPIENT_WINDOW_MS = 15 * 60 * 1000;
const RECIPIENT_MAX_PER_WINDOW = 3;
const recipientHits = new Map();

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

/**
 * Per-recipient abuse protection (in addition to per-IP rate limiting). Returns
 * false once the recipient has requested too many links in the window.
 */
function allowRecipientAttempt(emailNormalized, now = new Date()) {
  const key = emailNormalized;
  const record = recipientHits.get(key);
  if (!record || now.getTime() - record.start > RECIPIENT_WINDOW_MS) {
    recipientHits.set(key, { start: now.getTime(), count: 1 });
    return true;
  }
  if (record.count >= RECIPIENT_MAX_PER_WINDOW) return false;
  record.count += 1;
  return true;
}

function resetRecipientLimiterForTests() {
  recipientHits.clear();
}

/**
 * Find the single booking matching all four identification factors. Queries by
 * email + arrival day (no arbitrary result cap) then verifies reference/name/date.
 */
async function findMatchingBooking({ reservationReference, fullName, bookingEmail, arrivalDate }) {
  const emailNormalized = normalizeEmail(bookingEmail);
  if (!emailNormalized) return null;

  const arrival = String(arrivalDate || '').trim();
  const query = { 'guestInfo.email': emailNormalized };
  const arrivalDay = moment.tz(arrival, 'YYYY-MM-DD', true, PROPERTY_TIMEZONE);
  if (arrivalDay.isValid()) {
    query.checkIn = {
      $gte: arrivalDay.clone().startOf('day').toDate(),
      $lt: arrivalDay.clone().add(1, 'day').startOf('day').toDate()
    };
  }

  const candidates = await Booking.find(query);
  const ref = normalizeRef(reservationReference);
  const name = normalizeName(fullName);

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
  const emailNormalized = normalizeEmail(bookingEmail);
  // Per-recipient abuse protection: over the limit → behave generically, send nothing.
  if (emailNormalized && !allowRecipientAttempt(emailNormalized, now)) {
    return { ok: true, generic: true, throttled: true };
  }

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
        // Delivery failure must not change the generic response or leak the token.
        console.error('[credit-request-lookup] link email failed', redactSecretsFromText(error?.message || String(error), [issued.rawToken]));
      }
    }
  }

  return { ok: true, generic: true };
}

module.exports = {
  normalizeEmail,
  normalizeName,
  normalizeRef,
  allowRecipientAttempt,
  resetRecipientLimiterForTests,
  findMatchingBooking,
  requestSecureLink
};
