'use strict';

const Booking = require('../../models/Booking');
const ReservationCreditAccessToken = require('../../models/ReservationCreditAccessToken');
const { createRawToken, hashToken, isValidTokenFormat } = require('../../utils/secureToken');

const DEFAULT_TTL_DAYS = 30;

function normalizeEmail(email) {
  const s = email == null ? '' : String(email).trim().toLowerCase();
  return s || null;
}

function getPublicAppBaseUrl() {
  const u = process.env.APP_URL || process.env.VITE_APP_URL || 'https://driftdwells.com';
  return String(u).replace(/\/$/, '');
}

function buildCreditRequestUrl(rawToken, { language = 'en' } = {}) {
  const prefix = language === 'bg' ? '/bg' : '';
  return `${getPublicAppBaseUrl()}${prefix}/reservation-credit-request/${encodeURIComponent(rawToken)}`;
}

/**
 * Issue a secure access token for a booking. Raw token is returned once and is
 * never persisted; delivery is handled by the caller (email service).
 */
async function issueAccessToken({ booking, ttlDays = DEFAULT_TTL_DAYS, expiresAt: explicitExpiresAt = null } = {}) {
  if (!booking || !booking._id) {
    throw new Error('booking is required to issue an access token');
  }
  const guestEmailNormalized = normalizeEmail(booking.guestInfo?.email);
  if (!guestEmailNormalized) {
    return { ok: false, reason: 'booking_email_missing' };
  }
  const rawToken = createRawToken();
  const tokenHash = hashToken(rawToken);
  // An explicit expiry (winter choice link: valid until check-in) wins over the TTL.
  const expiresAt = explicitExpiresAt instanceof Date && !Number.isNaN(explicitExpiresAt.getTime())
    ? explicitExpiresAt
    : new Date(Date.now() + Math.max(1, Number(ttlDays) || DEFAULT_TTL_DAYS) * 86400000);
  if (expiresAt.getTime() <= Date.now()) {
    return { ok: false, reason: 'already_expired' };
  }
  const doc = await ReservationCreditAccessToken.create({
    tokenHash,
    bookingId: booking._id,
    guestEmailNormalized,
    expiresAt
  });
  return {
    ok: true,
    rawToken,
    tokenId: doc._id,
    expiresAt,
    url: buildCreditRequestUrl(rawToken)
  };
}

/**
 * Resolve a raw token to its booking, enforcing format, existence, revocation,
 * expiry, booking existence and current email association (a changed booking
 * email invalidates previously issued tokens).
 */
async function resolveAccessToken(rawToken, { now = new Date(), touch = false } = {}) {
  if (!isValidTokenFormat(rawToken)) return { ok: false, reason: 'invalid_token' };
  const tokenHash = hashToken(rawToken);
  const token = await ReservationCreditAccessToken.findOne({ tokenHash });
  if (!token) return { ok: false, reason: 'invalid_token' };
  if (token.revokedAt) return { ok: false, reason: 'revoked_token' };
  if (new Date(token.expiresAt).getTime() <= now.getTime()) {
    return { ok: false, reason: 'expired_token' };
  }
  const booking = await Booking.findById(token.bookingId);
  if (!booking) return { ok: false, reason: 'invalid_token' };
  const currentEmail = normalizeEmail(booking.guestInfo?.email);
  if (!currentEmail || currentEmail !== token.guestEmailNormalized) {
    return { ok: false, reason: 'invalid_token' };
  }
  if (touch) {
    token.lastUsedAt = now;
    await token.save();
  }
  return { ok: true, token, booking };
}

async function revokeAccessToken(tokenId, { now = new Date() } = {}) {
  await ReservationCreditAccessToken.updateOne(
    { _id: tokenId, revokedAt: null },
    { $set: { revokedAt: now } }
  );
}

async function revokeTokensForBooking(bookingId, { now = new Date() } = {}) {
  await ReservationCreditAccessToken.updateMany(
    { bookingId, revokedAt: null },
    { $set: { revokedAt: now } }
  );
}

module.exports = {
  DEFAULT_TTL_DAYS,
  normalizeEmail,
  buildCreditRequestUrl,
  issueAccessToken,
  resolveAccessToken,
  revokeAccessToken,
  revokeTokensForBooking
};
