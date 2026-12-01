'use strict';

const express = require('express');
const rateLimit = require('express-rate-limit');
const featureFlags = require('../utils/featureFlags');
const {
  resolveAccessToken
} = require('../services/creditRequests/reservationCreditAccessTokenService');
const {
  getStateForBooking,
  createRequest,
  withdrawRequest,
  findOpenRequest
} = require('../services/creditRequests/reservationCreditRequestService');
const { requestSecureLink } = require('../services/creditRequests/reservationCreditLookupService');
const { buildBookingRef } = require('../services/bookings/bookingConfirmationReadModel');
const { formatSofiaDateOnly } = require('../utils/dateTime');
const { redactSecretsFromText } = require('../utils/redactAccessLogUrl');

const router = express.Router();

const tokenLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many requests. Please try again shortly.' }
});

const lookupLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many requests. Please try again shortly.' }
});

function creditRequestsEnabled() {
  return featureFlags.isReservationCreditRequestsEnabled();
}

/** Log an error without ever emitting the raw token. */
function logSafe(label, err, req) {
  const message = redactSecretsFromText(err?.message || String(err), [req?.params?.token]);
  console.error(label, message);
}

/** Never leak the token via referrer or caches, and never cache responses. */
function hardenResponse(res) {
  res.set('Referrer-Policy', 'no-referrer');
  res.set('Cache-Control', 'no-store');
}

function tokenReasonToStatus(reason) {
  return reason === 'expired_token' ? 410 : 400;
}

function buildGuestPayload(state, booking) {
  const request = state.request;
  const openRequest = state.openRequest;
  const checkInDateOnly = booking?.checkIn ? formatSofiaDateOnly(booking.checkIn) : '';
  const checkOutDateOnly = booking?.checkOut ? formatSofiaDateOnly(booking.checkOut) : '';
  return {
    booking: {
      reference: booking ? buildBookingRef(booking._id, checkInDateOnly) : null,
      checkIn: checkInDateOnly,
      checkOut: checkOutDateOnly,
      destinationKey: state.eligibility?.destinationKey || null
    },
    eligibility: state.view,
    ctaEnabled: Boolean(state.view.eligible) && !openRequest,
    request: request
      ? {
          status: request.status,
          requestedAt: request.requestedAt || null,
          withdrawnAt: request.withdrawnAt || null,
          decidedAt: request.decidedAt || null
        }
      : { status: 'none' }
  };
}

router.get('/reservation-credit-request/:token', tokenLimiter, async (req, res) => {
  hardenResponse(res);
  if (!creditRequestsEnabled()) {
    return res.status(404).json({ success: false, message: 'Not found' });
  }
  try {
    const resolved = await resolveAccessToken(req.params.token, { touch: true });
    if (!resolved.ok) {
      return res.status(tokenReasonToStatus(resolved.reason)).json({
        success: false,
        reason: resolved.reason === 'expired_token' ? 'expired_token' : 'invalid_token'
      });
    }
    const state = await getStateForBooking(resolved.booking);
    return res.json({ success: true, data: buildGuestPayload(state, resolved.booking) });
  } catch (err) {
    logSafe('[public-credit-request] get failed', err, req);
    return res.status(500).json({ success: false, message: 'Could not load request' });
  }
});

router.post('/reservation-credit-request/lookup', lookupLimiter, async (req, res) => {
  hardenResponse(res);
  if (!creditRequestsEnabled()) {
    return res.status(404).json({ success: false, message: 'Not found' });
  }
  try {
    const body = req.body || {};
    await requestSecureLink({
      reservationReference: body.reservationReference,
      fullName: body.fullName,
      bookingEmail: body.bookingEmail,
      arrivalDate: body.arrivalDate,
      language: body.language === 'bg' ? 'bg' : 'en'
    });
    // Always generic — never reveal whether a booking matched.
    return res.json({ success: true, message: 'If the details match a reservation, we have emailed a secure link.' });
  } catch (err) {
    logSafe('[public-credit-request] lookup failed', err, req);
    return res.json({ success: true, message: 'If the details match a reservation, we have emailed a secure link.' });
  }
});

router.post('/reservation-credit-request/:token', tokenLimiter, async (req, res) => {
  hardenResponse(res);
  if (!creditRequestsEnabled()) {
    return res.status(404).json({ success: false, message: 'Not found' });
  }
  try {
    const resolved = await resolveAccessToken(req.params.token);
    if (!resolved.ok) {
      return res.status(tokenReasonToStatus(resolved.reason)).json({
        success: false,
        reason: resolved.reason === 'expired_token' ? 'expired_token' : 'invalid_token'
      });
    }
    const body = req.body || {};
    const result = await createRequest({
      booking: resolved.booking,
      tokenId: resolved.token._id,
      reasonCode: typeof body.reasonCode === 'string' ? body.reasonCode : null,
      reasonNote: typeof body.reasonNote === 'string' ? body.reasonNote : null
    });
    if (!result.ok) {
      if (result.code === 'CREDIT_REQUESTS_DISABLED') {
        return res.status(404).json({ success: false, message: 'Not found' });
      }
      return res.status(409).json({
        success: false,
        code: 'NOT_ELIGIBLE',
        message: 'This reservation is not currently eligible for credit conversion.',
        reasons: result.reasons || []
      });
    }
    return res.status(200).json({
      success: true,
      data: {
        status: result.request.status,
        duplicate: Boolean(result.duplicate)
      }
    });
  } catch (err) {
    logSafe('[public-credit-request] create failed', err, req);
    return res.status(500).json({ success: false, message: 'Could not create request' });
  }
});

router.post('/reservation-credit-request/:token/withdraw', tokenLimiter, async (req, res) => {  hardenResponse(res);
  if (!creditRequestsEnabled()) {
    return res.status(404).json({ success: false, message: 'Not found' });
  }
  try {
    const resolved = await resolveAccessToken(req.params.token);
    if (!resolved.ok) {
      return res.status(tokenReasonToStatus(resolved.reason)).json({
        success: false,
        reason: resolved.reason === 'expired_token' ? 'expired_token' : 'invalid_token'
      });
    }
    const open = await findOpenRequest(resolved.booking._id);
    if (!open) {
      return res.status(409).json({ success: false, code: 'NO_OPEN_REQUEST' });
    }
    const result = await withdrawRequest({
      requestId: open._id,
      bookingId: resolved.booking._id
    });
    if (!result.ok) {
      const status = result.code === 'REQUEST_NOT_FOUND' ? 404 : 409;
      return res.status(status).json({ success: false, code: result.code });
    }
    return res.json({ success: true, data: { status: result.request.status } });
  } catch (err) {
    logSafe('[public-credit-request] withdraw failed', err, req);
    return res.status(500).json({ success: false, message: 'Could not withdraw request' });
  }
});

module.exports = router;
