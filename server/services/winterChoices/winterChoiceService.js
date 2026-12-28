'use strict';

/**
 * Valley winter booking choices: keep the booking, change dates, or convert to
 * credit (existing credit request flow). One authority for the winter choice
 * rules; reuses the reservation credit request record, its single open slot and
 * its secure access token, and editReservationDates for accepted changes.
 *
 * Nothing here changes a booking until OPS accepts a date change.
 */

const moment = require('moment-timezone');
const Booking = require('../../models/Booking');
const BookingInstallment = require('../../models/BookingInstallment');
const ReservationCreditRequest = require('../../models/ReservationCreditRequest');
const featureFlags = require('../../utils/featureFlags');
const preparation = require('../../../shared/valley/winterPreparation.json');
const { PROPERTY_TIMEZONE, formatSofiaDateOnly, normalizeExclusiveDateRange } = require('../../utils/dateTime');
const { resolveDestinationKey } = require('../winter/winterConfigService');
const {
  isOtaBooking,
  loadBookingEntity,
  scheduledCheckInInstant,
  TECHNICAL_ALLOWED_STATUSES,
  normalizeEmail
} = require('../creditRequests/reservationCreditEligibilityService');
const { issueAccessToken, buildCreditRequestUrl } = require('../creditRequests/reservationCreditAccessTokenService');
const {
  findOpenRequest,
  findLatestRequest,
  claimForProcessing,
  recoverExpiredProcessing,
  finalizeProcessing,
  releaseProcessingToPending,
  denyPending
} = require('../creditRequests/reservationCreditRequestService');
const { requiresValleyWinterPreparation, valleyWinterLocale } = require('../messaging/arrival/valleyWinterPreparation');
const { resolveArrivalStayContext } = require('../messaging/arrival/arrivalStayResolver');

const OPEN_INSTALLMENT_STATUSES = ['scheduled', 'processing', 'requires_action', 'failed', 'retry_exhausted'];
const MAX_MONTHS_AHEAD = 12;
const WHATSAPP_URL = preparation.whatsappUrl;
const CHOICE_COPY = preparation.choices;

function isEnabled() {
  return featureFlags.isValleyWinterChoicesEnabled();
}

function sofiaDay(value) {
  return formatSofiaDateOnly(value);
}

function addDays(dateOnly, days) {
  return moment.tz(dateOnly, PROPERTY_TIMEZONE).add(days, 'days').format('YYYY-MM-DD');
}

function stayNights(booking) {
  const start = moment.tz(sofiaDay(booking.checkIn), PROPERTY_TIMEZONE);
  const end = moment.tz(sofiaDay(booking.checkOut), PROPERTY_TIMEZONE);
  return Math.round(end.diff(start, 'days', true));
}

/** Facts that decide which choices a booking may see. */
async function loadChoiceContext(booking, { now = new Date() } = {}) {
  const { entity } = await loadBookingEntity(booking);
  const valley = resolveDestinationKey(entity || {}) === 'valley';
  const checkInAt = scheduledCheckInInstant(booking);
  const openInstallments = await BookingInstallment.countDocuments({
    bookingId: booking._id,
    status: { $in: OPEN_INSTALLMENT_STATUSES }
  });
  return {
    entity,
    valley,
    winter: valley && requiresValleyWinterPreparation(booking),
    statusOk: TECHNICAL_ALLOWED_STATUSES.has(booking.status) && !booking.archivedAt,
    beforeCheckIn: Boolean(checkInAt) && checkInAt.getTime() > now.getTime(),
    checkInAt,
    wholeValley: Boolean(booking.locationBookingId),
    ota: isOtaBooking(booking),
    openInstallments: openInstallments > 0,
    allocated: Boolean(booking.cabinId) || Boolean(booking.cabinTypeId && booking.unitId)
  };
}

function qualifies(ctx) {
  return ctx.winter && ctx.statusOk && ctx.beforeCheckIn;
}

function dateChangeBlockedReason(ctx) {
  if (ctx.wholeValley) return 'WHOLE_VALLEY';
  if (ctx.openInstallments) return 'OPEN_INSTALLMENTS';
  if (ctx.ota) return 'CHANNEL_BOOKING';
  if (!ctx.allocated) return 'NOT_ALLOCATED';
  return null;
}

function mapRequest(r) {
  if (!r) return null;
  return {
    type: r.requestType || 'credit',
    status: r.status,
    requestedAt: r.requestedAt || null,
    decidedAt: r.decidedAt || null,
    requestedCheckIn: r.requestedCheckIn ? sofiaDay(r.requestedCheckIn) : null,
    requestedCheckOut: r.requestedCheckOut ? sofiaDay(r.requestedCheckOut) : null
  };
}

/**
 * Guest-facing winter section for the secure reservation page, or null when
 * the feature is off or the booking is not a current Valley winter stay.
 * `creditEligible` comes from the existing credit eligibility (credit flags).
 */
async function getWinterChoiceState(booking, { creditEligible = false, now = new Date() } = {}) {
  if (!isEnabled() || !booking) return null;
  const ctx = await loadChoiceContext(booking, { now });
  if (!qualifies(ctx)) return null;
  const [open, latest, stay] = await Promise.all([
    findOpenRequest(booking._id),
    findLatestRequest(booking._id),
    resolveArrivalStayContext(booking)
  ]);
  const blocked = dateChangeBlockedReason(ctx);
  return {
    stay: {
      propertyName: stay?.ok ? stay.propertyName : null,
      // a_frame | stone_house | lux_cabin | valley_generic (chooses the page photo)
      family: ctx.wholeValley ? 'whole_valley' : (stay?.ok ? stay.valleyStayFamily || null : null),
      checkIn: sofiaDay(booking.checkIn),
      checkOut: sofiaDay(booking.checkOut),
      nights: stayNights(booking),
      wholeValley: ctx.wholeValley
    },
    guest: {
      firstName: booking.guestInfo?.firstName || null,
      email: booking.guestInfo?.email || null
    },
    acknowledgement: booking.winterAcknowledgement?.acknowledgedAt
      ? { acknowledgedAt: booking.winterAcknowledgement.acknowledgedAt, locale: booking.winterAcknowledgement.locale }
      : null,
    choices: {
      keep: { available: !open },
      changeDates: { available: !open && !blocked, blockedReason: blocked },
      credit: { available: !open && !blocked && Boolean(creditEligible) }
    },
    textVersion: CHOICE_COPY.version,
    whatsappUrl: WHATSAPP_URL,
    openRequest: mapRequest(open),
    latestRequest: open ? null : mapRequest(latest)
  };
}

/** Strict availability: hard conflicts AND external holds make a range unavailable. */
async function isRangeAvailable(booking, startDate, endDate) {
  const { evaluateEditDatesConflicts } = require('../ops/domain/reservationWriteService');
  const normalized = normalizeExclusiveDateRange(startDate, endDate);
  const result = await evaluateEditDatesConflicts(booking, normalized);
  return !result.hasHardConflicts && (result.warnings || []).length === 0;
}

/** Available new check-in days in one month, same accommodation, same nights. */
async function listAvailableCheckIns(booking, month, { now = new Date() } = {}) {
  if (!/^\d{4}-\d{2}$/.test(String(month || ''))) return { ok: false, code: 'INVALID_MONTH' };
  const ctx = await loadChoiceContext(booking, { now });
  if (!qualifies(ctx) || dateChangeBlockedReason(ctx)) return { ok: false, code: 'DATE_CHANGE_UNAVAILABLE' };
  const today = moment.tz(now, PROPERTY_TIMEZONE).startOf('day');
  const first = moment.tz(`${month}-01`, PROPERTY_TIMEZONE);
  const limit = today.clone().startOf('month').add(MAX_MONTHS_AHEAD, 'months');
  if (first.isBefore(today.clone().startOf('month')) || !first.isBefore(limit)) {
    return { ok: false, code: 'MONTH_OUT_OF_RANGE' };
  }
  const nights = stayNights(booking);
  const current = sofiaDay(booking.checkIn);
  const tomorrow = today.clone().add(1, 'day');
  const available = [];
  for (const day = first.clone(); day.month() === first.month(); day.add(1, 'day')) {
    if (day.isBefore(tomorrow)) continue;
    const start = day.format('YYYY-MM-DD');
    if (start === current) continue;
    // eslint-disable-next-line no-await-in-loop
    if (await isRangeAvailable(booking, start, addDays(start, nights))) available.push(start);
  }
  return { ok: true, month, nights, available };
}

/** Keep the booking: record the exact statement, idempotent on double click. */
async function keepBooking({ booking, tokenId = null, locale = 'en', now = new Date() } = {}) {
  if (!isEnabled()) return { ok: false, code: 'DISABLED' };
  const ctx = await loadChoiceContext(booking, { now });
  if (!qualifies(ctx)) return { ok: false, code: 'NOT_AVAILABLE' };
  const language = locale === 'bg' ? 'bg' : 'en';
  const acknowledgement = {
    acknowledgedAt: now,
    textVersion: CHOICE_COPY.version,
    locale: language,
    statement: CHOICE_COPY[language].keepStatement,
    accessTokenId: tokenId || null
  };
  const result = await Booking.updateOne(
    { _id: booking._id, 'winterAcknowledgement.acknowledgedAt': { $exists: false } },
    { $set: { winterAcknowledgement: acknowledgement } }
  );
  return { ok: true, duplicate: result.modifiedCount === 0 };
}

/** Guest request to move the stay; OPS decides. One open request per booking. */
async function requestDateChange({ booking, tokenId = null, checkIn, now = new Date() } = {}) {
  if (!isEnabled()) return { ok: false, code: 'DISABLED' };
  const ctx = await loadChoiceContext(booking, { now });
  if (!qualifies(ctx) || dateChangeBlockedReason(ctx)) return { ok: false, code: 'DATE_CHANGE_UNAVAILABLE' };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(checkIn || ''))) return { ok: false, code: 'INVALID_DATES' };
  const checkOut = addDays(checkIn, stayNights(booking));
  const tomorrow = moment.tz(now, PROPERTY_TIMEZONE).startOf('day').add(1, 'day').format('YYYY-MM-DD');
  if (checkIn < tomorrow || checkIn === sofiaDay(booking.checkIn)) return { ok: false, code: 'INVALID_DATES' };

  const existing = await findOpenRequest(booking._id);
  if (existing) {
    const same = (existing.requestType || 'credit') === 'date_change' &&
      sofiaDay(existing.requestedCheckIn) === checkIn;
    return same ? { ok: true, request: existing, duplicate: true } : { ok: false, code: 'OPEN_REQUEST_EXISTS' };
  }
  if (!(await isRangeAvailable(booking, checkIn, checkOut))) return { ok: false, code: 'DATES_UNAVAILABLE' };

  const range = normalizeExclusiveDateRange(checkIn, checkOut);
  try {
    const request = await ReservationCreditRequest.create({
      bookingId: booking._id,
      destinationKey: 'valley',
      guestEmailNormalized: normalizeEmail(booking.guestInfo?.email),
      status: 'pending',
      requestType: 'date_change',
      origin: 'winter_choice',
      requestedCheckIn: range.startDate,
      requestedCheckOut: range.endDate,
      requestedAt: now,
      openSlot: String(booking._id),
      processingFence: 0,
      eligibilitySnapshot: {
        from: { checkIn: sofiaDay(booking.checkIn), checkOut: sofiaDay(booking.checkOut) },
        to: { checkIn, checkOut },
        evaluatedAt: now
      },
      events: [{
        eventId: `reservation-credit-request:date_change:create:${String(booking._id)}:${now.getTime()}`,
        happenedAt: now,
        actorType: 'system',
        actorRole: 'guest',
        action: 'reservation_date_change_request.create',
        after: { status: 'pending', checkIn, checkOut, accessTokenId: tokenId ? String(tokenId) : null },
        reason: 'guest_winter_date_change_request'
      }]
    });
    return { ok: true, request, duplicate: false };
  } catch (error) {
    if (error && error.code === 11000) {
      const raced = await findOpenRequest(booking._id);
      if (raced && (raced.requestType || 'credit') === 'date_change' && sofiaDay(raced.requestedCheckIn) === checkIn) {
        return { ok: true, request: raced, duplicate: true };
      }
      return { ok: false, code: 'OPEN_REQUEST_EXISTS' };
    }
    throw error;
  }
}

/** Send the guest one decision email per request (guarded against double sends). */
async function notifyDecisionOnce({ request, booking, approved }) {
  const claimed = await ReservationCreditRequest.updateOne(
    { _id: request._id, decisionNotification: null },
    { $set: { decisionNotification: { status: 'sending', at: new Date() } } }
  );
  if (claimed.modifiedCount !== 1) return { sent: false, duplicate: true };
  const { sendDateChangeDecisionNotification } = require('../creditRequests/reservationCreditNotificationService');
  let result;
  try {
    result = await sendDateChangeDecisionNotification({ booking, request, approved });
  } catch (error) {
    result = { success: false, error: error?.message || String(error) };
  }
  const status = result?.success ? 'sent' : 'failed';
  await ReservationCreditRequest.updateOne(
    { _id: request._id },
    { $set: { decisionNotification: { status, at: new Date() } } }
  );
  return { sent: status === 'sent' };
}

/**
 * Accept a date change: re-check the exact dates, then move the booking with
 * editReservationDates (which re-checks and claims nights atomically and
 * reschedules arrival emails). Taken dates change nothing.
 */
async function approveDateChange({ requestId, ctx = {}, now = new Date() } = {}) {
  if (!isEnabled()) return { ok: false, code: 'DISABLED' };
  const request = await ReservationCreditRequest.findById(requestId);
  if (!request) return { ok: false, code: 'REQUEST_NOT_FOUND' };
  if (request.requestType !== 'date_change') return { ok: false, code: 'NOT_A_DATE_CHANGE' };
  if (request.status === 'approved') return { ok: true, request, alreadyApproved: true };

  const booking = await Booking.findById(request.bookingId);
  if (!booking) return { ok: false, code: 'RESERVATION_NOT_FOUND' };
  const checkIn = sofiaDay(request.requestedCheckIn);
  const checkOut = sofiaDay(request.requestedCheckOut);
  const alreadyMoved = sofiaDay(booking.checkIn) === checkIn && sofiaDay(booking.checkOut) === checkOut;

  let claimed;
  if (request.status === 'processing') {
    // Crash recovery: only an expired lease may be taken over (fresh fence).
    const recovered = await recoverExpiredProcessing({ requestId, owner: ctx.actorId || 'ops', now });
    const entry = recovered.find((item) => String(item.requestId) === String(requestId));
    if (!entry) return { ok: false, code: 'LEASE_ACTIVE', status: 'processing' };
    claimed = { ok: true, fence: entry.fence };
  } else if (request.status !== 'pending') {
    return { ok: false, code: 'NOT_APPROVABLE', status: request.status };
  } else {
    if (!(await isRangeAvailable(booking, checkIn, checkOut))) return { ok: false, code: 'DATES_UNAVAILABLE' };
    claimed = await claimForProcessing({ requestId, owner: ctx.actorId || 'ops', now });
    if (!claimed.ok) return { ok: false, code: claimed.code || 'CLAIM_CONFLICT', status: claimed.status || null };
  }

  const from = request.eligibilitySnapshot?.from ||
    { checkIn: sofiaDay(booking.checkIn), checkOut: sofiaDay(booking.checkOut) };
  if (!alreadyMoved) {
    try {
      if (!(await isRangeAvailable(booking, checkIn, checkOut))) {
        const unavailable = new Error('Requested dates are no longer available');
        unavailable.type = 'conflict';
        throw unavailable;
      }
      const { editReservationDates } = require('../ops/domain/reservationWriteService');
      await editReservationDates({
        bookingId: booking._id,
        checkInDate: checkIn,
        checkOutDate: checkOut,
        reason: 'winter_choice_date_change',
        ctx: { req: ctx.req || null, user: ctx.user, route: 'POST /api/ops/reservations/credit-requests/:id/approve' }
      });
    } catch (error) {
      await releaseProcessingToPending({ requestId, expectedFence: claimed.fence, reason: error?.code || 'edit_failed', now });
      if (error?.type === 'conflict') return { ok: false, code: 'DATES_UNAVAILABLE' };
      if (error?.type === 'invalid_transition') return { ok: false, code: 'NOT_APPROVABLE', status: booking.status };
      throw error;
    }
  }

  const finalized = await finalizeProcessing({
    requestId,
    outcome: 'approved',
    expectedFence: claimed.fence,
    execution: { dateChange: { from, to: { checkIn, checkOut } } },
    decidedByActorId: ctx.actorId || 'ops',
    decisionReason: ctx.reason || null,
    now
  });
  if (!finalized.ok) return { ok: false, code: finalized.code };
  const moved = await Booking.findById(booking._id);
  const notification = await notifyDecisionOnce({ request: finalized.request, booking: moved, approved: true });
  return { ok: true, request: finalized.request, notification };
}

async function denyDateChange({ requestId, ctx = {}, now = new Date() } = {}) {
  if (!isEnabled()) return { ok: false, code: 'DISABLED' };
  const request = await ReservationCreditRequest.findById(requestId).lean();
  if (!request) return { ok: false, code: 'REQUEST_NOT_FOUND' };
  if (request.requestType !== 'date_change') return { ok: false, code: 'NOT_A_DATE_CHANGE' };
  const denied = await denyPending({ requestId, decidedByActorId: ctx.actorId || 'ops', decisionReason: ctx.reason || null, now });
  if (!denied.ok) return { ok: false, code: denied.code || 'DENIAL_NOT_ALLOWED', status: denied.status };
  const booking = await Booking.findById(request.bookingId);
  const notification = await notifyDecisionOnce({ request: denied.request, booking, approved: false });
  return { ok: true, request: denied.request, notification };
}

/**
 * Personal link for the T-3 winter email, valid until check-in and only for
 * this booking. Returns null when it cannot be created; the caller then keeps
 * the WhatsApp line. The raw token is never logged.
 */
async function issueWinterChoiceLink(booking, { language = null, now = new Date() } = {}) {
  try {
    if (!isEnabled() || !booking?._id) return null;
    const ctx = await loadChoiceContext(booking, { now });
    if (!qualifies(ctx) || !ctx.checkInAt) return null;
    const issued = await issueAccessToken({ booking, expiresAt: ctx.checkInAt });
    if (!issued?.ok) return null;
    return { url: buildCreditRequestUrl(issued.rawToken, { language: language || valleyWinterLocale(booking) }) };
  } catch (error) {
    console.error(JSON.stringify({ source: 'winter-choice', phase: 'link_issue_failed', bookingId: String(booking?._id || ''), error: error?.name || 'Error' }));
    return null;
  }
}

/** Whole-Valley parent email: link to the child booking held by the same guest email. */
async function issueWinterChoiceLinkForGroup(locationBooking, { now = new Date() } = {}) {
  try {
    if (!isEnabled() || !locationBooking?._id) return null;
    const email = normalizeEmail(locationBooking.guestInfo?.email);
    if (!email) return null;
    const children = await Booking.find({ locationBookingId: locationBooking._id }).sort({ _id: 1 });
    const child = children.find((b) => normalizeEmail(b.guestInfo?.email) === email);
    return child ? issueWinterChoiceLink(child, { language: 'en', now }) : null;
  } catch (error) {
    console.error(JSON.stringify({ source: 'winter-choice', phase: 'group_link_issue_failed', error: error?.name || 'Error' }));
    return null;
  }
}

/** OPS: kept bookings (upcoming first). */
async function listWinterAcknowledgements({ now = new Date(), limit = 200 } = {}) {
  const rows = await Booking.find({
    'winterAcknowledgement.acknowledgedAt': { $exists: true },
    status: { $in: ['pending', 'confirmed'] },
    checkOut: { $gte: moment.tz(now, PROPERTY_TIMEZONE).startOf('day').toDate() }
  }).sort({ checkIn: 1 }).limit(limit).lean();
  return Promise.all(rows.map(async (b) => {
    const stay = await resolveArrivalStayContext(b);
    return {
      bookingId: String(b._id),
      guestName: `${b.guestInfo?.firstName || ''} ${b.guestInfo?.lastName || ''}`.trim(),
      propertyName: stay?.ok ? stay.propertyName : null,
      wholeValley: Boolean(b.locationBookingId),
      checkIn: sofiaDay(b.checkIn),
      checkOut: sofiaDay(b.checkOut),
      acknowledgedAt: b.winterAcknowledgement.acknowledgedAt,
      textVersion: b.winterAcknowledgement.textVersion,
      locale: b.winterAcknowledgement.locale,
      statement: b.winterAcknowledgement.statement
    };
  }));
}

/**
 * Amount paid so far from the existing payment records (the authoritative
 * convertible-value breakdown: settled cash incl. installments, redeemed
 * vouchers and stay credit, minus confirmed refunds). null = cannot be proven.
 */
async function provenPaidSoFarCents(booking) {
  try {
    const { computeConvertibleValueBreakdown } = require('../creditRequests/convertibleValueService');
    const b = await computeConvertibleValueBreakdown({ booking });
    if (!b?.ok) return null;
    const cents = (b.settledCashCents || 0) + (b.redeemedVoucherCents || 0) +
      (b.redeemedStayCreditCents || 0) - (b.confirmedRefundCents || 0);
    return Number.isInteger(cents) && cents >= 0 ? cents : null;
  } catch {
    return null;
  }
}

/** OPS detail for a date change: old/new dates, availability now, price of the new dates (information only). */
async function getDateChangeDetail(request) {
  const booking = await Booking.findById(request.bookingId).lean();
  if (!booking) return null;
  const checkIn = sofiaDay(request.requestedCheckIn);
  const checkOut = sofiaDay(request.requestedCheckOut);
  const stay = await resolveArrivalStayContext(booking);
  let availableNow = null;
  let newDatesPriceCents = null;
  try {
    availableNow = request.status === 'pending' ? await isRangeAvailable(booking, checkIn, checkOut) : null;
  } catch {
    availableNow = null;
  }
  try {
    const { entity } = await loadBookingEntity(booking);
    const { computeQuoteFromEntity } = require('../bookingQuoteService');
    const quote = await computeQuoteFromEntity(
      entity, checkIn, checkOut, booking.adults, booking.children || 0,
      [], booking.transportMethod, booking.romanticSetup, null
    );
    const cents = Math.round(Number(quote?.totalPrice) * 100);
    newDatesPriceCents = Number.isInteger(cents) && cents >= 0 ? cents : null;
  } catch {
    newDatesPriceCents = null;
  }
  return {
    propertyName: stay?.ok ? stay.propertyName : null,
    oldDates: request.execution?.dateChange?.from ||
      request.eligibilitySnapshot?.from ||
      { checkIn: sofiaDay(booking.checkIn), checkOut: sofiaDay(booking.checkOut) },
    newDates: { checkIn, checkOut },
    currentBookingDates: { checkIn: sofiaDay(booking.checkIn), checkOut: sofiaDay(booking.checkOut) },
    bookingTotalCents: Number.isFinite(Number(booking.totalPrice)) ? Math.round(Number(booking.totalPrice) * 100) : null,
    paidSoFarCents: await provenPaidSoFarCents(booking),
    newDatesPriceCents,
    availableNow,
    guest: {
      name: `${booking.guestInfo?.firstName || ''} ${booking.guestInfo?.lastName || ''}`.trim(),
      firstName: booking.guestInfo?.firstName || null,
      email: booking.guestInfo?.email || null
    },
    nights: stayNights(booking),
    bookingStatus: booking.status
  };
}

/** OPS list/detail context for any request: stay name and nights. */
async function describeStayForOps(booking) {
  if (!booking) return { propertyName: null, nights: null };
  const stay = await resolveArrivalStayContext(booking);
  return {
    propertyName: booking.locationBookingId ? 'The whole Valley' : (stay?.ok ? stay.propertyName : null),
    nights: booking.checkIn && booking.checkOut ? stayNights(booking) : null
  };
}

module.exports = {
  describeStayForOps,
  provenPaidSoFarCents,
  OPEN_INSTALLMENT_STATUSES,
  WHATSAPP_URL,
  loadChoiceContext,
  getWinterChoiceState,
  isRangeAvailable,
  listAvailableCheckIns,
  keepBooking,
  requestDateChange,
  approveDateChange,
  denyDateChange,
  issueWinterChoiceLink,
  issueWinterChoiceLinkForGroup,
  listWinterAcknowledgements,
  getDateChangeDetail,
  stayNights
};
