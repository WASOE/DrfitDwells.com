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
const winterChoices = require('../services/winterChoices/winterChoiceService');
const { notifyOpsPushReservationRequestCreated } = require('../services/ops/push/opsPushEventNotifications');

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

function winterChoicesEnabled() {
  return featureFlags.isValleyWinterChoicesEnabled();
}

/** Resolve the token or answer with the generic token error. */
async function resolveOrReply(req, res, options) {
  const resolved = await resolveAccessToken(req.params.token, options);
  if (!resolved.ok) {
    res.status(tokenReasonToStatus(resolved.reason)).json({
      success: false,
      reason: resolved.reason === 'expired_token' ? 'expired_token' : 'invalid_token'
    });
    return null;
  }
  return resolved;
}

/** The winter credit choice needs both credit flags: requests AND OPS approval. */
function winterCreditEnabled() {
  return creditRequestsEnabled() && featureFlags.isReservationCreditApprovalEnabled();
}

async function winterStateFor(booking, state) {
  return winterChoices.getWinterChoiceState(booking, {
    creditEligible: winterCreditEnabled() && Boolean(state?.view?.eligible)
  });
}

/** Alert OPS once for a newly created request; never fails the guest request. */
async function alertOps(result) {
  if (!result?.ok || result.duplicate || !result.request?._id) return;
  await notifyOpsPushReservationRequestCreated({ requestId: result.request._id });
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

function buildGuestPayload(state, booking, winter = null) {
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
      : { status: 'none' },
    // Valley winter booking choices (null when off or not applicable).
    winter
  };
}

router.get('/reservation-credit-request/:token', tokenLimiter, async (req, res) => {
  hardenResponse(res);
  if (!creditRequestsEnabled() && !winterChoicesEnabled()) {
    return res.status(404).json({ success: false, message: 'Not found' });
  }
  try {
    const resolved = await resolveOrReply(req, res, { touch: true });
    if (!resolved) return undefined;
    const state = await getStateForBooking(resolved.booking);
    const winter = await winterStateFor(resolved.booking, state);
    // Without the credit flag the page exists only for Valley winter choices.
    if (!creditRequestsEnabled() && !winter) {
      return res.status(404).json({ success: false, message: 'Not found' });
    }
    return res.json({ success: true, data: buildGuestPayload(state, resolved.booking, winter) });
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
    // Winter choice credit: only when the server confirms the booking currently
    // offers it (Valley winter stay); this is what lowers the issuance minimum.
    let origin = null;
    if (body.flow === 'winter_choice') {
      if (!winterCreditEnabled()) {
        return res.status(409).json({ success: false, code: 'NOT_ELIGIBLE', reasons: ['CREDIT_APPROVAL_DISABLED'] });
      }
      const winter = await winterStateFor(resolved.booking, await getStateForBooking(resolved.booking));
      if (!winter?.choices?.credit?.available) {
        return res.status(409).json({ success: false, code: 'NOT_ELIGIBLE', reasons: [] });
      }
      origin = 'winter_choice';
    }
    const result = await createRequest({
      booking: resolved.booking,
      tokenId: resolved.token._id,
      reasonCode: typeof body.reasonCode === 'string' ? body.reasonCode : null,
      reasonNote: typeof body.reasonNote === 'string' ? body.reasonNote : null,
      origin
    });
    await alertOps(result);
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

router.post('/reservation-credit-request/:token/withdraw', tokenLimiter, async (req, res) => {
  hardenResponse(res);
  if (!creditRequestsEnabled() && !winterChoicesEnabled()) {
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

/* ---------------- Valley winter booking choices ---------------- */

router.post('/reservation-credit-request/:token/keep', tokenLimiter, async (req, res) => {
  hardenResponse(res);
  if (!winterChoicesEnabled()) return res.status(404).json({ success: false, message: 'Not found' });
  try {
    const resolved = await resolveOrReply(req, res);
    if (!resolved) return undefined;
    const result = await winterChoices.keepBooking({
      booking: resolved.booking,
      tokenId: resolved.token._id,
      locale: req.body?.locale === 'bg' ? 'bg' : 'en'
    });
    if (!result.ok) return res.status(409).json({ success: false, code: result.code });
    return res.json({ success: true, data: { kept: true, duplicate: result.duplicate } });
  } catch (err) {
    logSafe('[public-winter-choice] keep failed', err, req);
    return res.status(500).json({ success: false, message: 'Could not save your choice' });
  }
});

router.get('/reservation-credit-request/:token/date-options', tokenLimiter, async (req, res) => {
  hardenResponse(res);
  if (!winterChoicesEnabled()) return res.status(404).json({ success: false, message: 'Not found' });
  try {
    const resolved = await resolveOrReply(req, res);
    if (!resolved) return undefined;
    const result = await winterChoices.listAvailableCheckIns(resolved.booking, String(req.query.month || ''));
    if (!result.ok) return res.status(result.code === 'DATE_CHANGE_UNAVAILABLE' ? 409 : 400).json({ success: false, code: result.code });
    return res.json({ success: true, data: { month: result.month, nights: result.nights, available: result.available } });
  } catch (err) {
    logSafe('[public-winter-choice] date options failed', err, req);
    return res.status(500).json({ success: false, message: 'Could not load dates' });
  }
});

router.post('/reservation-credit-request/:token/date-change', tokenLimiter, async (req, res) => {
  hardenResponse(res);
  if (!winterChoicesEnabled()) return res.status(404).json({ success: false, message: 'Not found' });
  try {
    const resolved = await resolveOrReply(req, res);
    if (!resolved) return undefined;
    const result = await winterChoices.requestDateChange({
      booking: resolved.booking,
      tokenId: resolved.token._id,
      checkIn: typeof req.body?.checkIn === 'string' ? req.body.checkIn : null
    });
    if (!result.ok) return res.status(409).json({ success: false, code: result.code });
    await alertOps(result);
    return res.json({ success: true, data: { status: result.request.status, duplicate: Boolean(result.duplicate) } });
  } catch (err) {
    logSafe('[public-winter-choice] date change failed', err, req);
    return res.status(500).json({ success: false, message: 'Could not send your request' });
  }
});

module.exports = router;
