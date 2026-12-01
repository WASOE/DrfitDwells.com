'use strict';

/**
 * Centralized reservation credit eligibility.
 *
 * Four independent dimensions (all must pass):
 *   1. technical   — reservation can be acted on at all.
 *   2. commercial  — an applicable credit-conversion policy covers the stay.
 *   3. operational — the feature + applicable operational config allow requests.
 *   4. financial   — a positive, computed eligible settled value exists.
 *
 * The existence of the generic system does NOT make every reservation eligible.
 * Financial value is never derived solely from stripePaidAmountCents.
 */

const Booking = require('../../models/Booking');
const Cabin = require('../../models/Cabin');
const CabinType = require('../../models/CabinType');
const BookingInstallment = require('../../models/BookingInstallment');
const StayCredit = require('../../models/StayCredit');
const featureFlags = require('../../utils/featureFlags');
const {
  isWinterOperationsEnabled,
  loadActiveWinterConfig,
  isWinterApplicable,
  resolveDestinationKey
} = require('../winter/winterConfigService');
const { formatSofiaDateOnly } = require('../../utils/dateTime');

const TECHNICAL_ALLOWED_STATUSES = new Set(['pending', 'confirmed']);
const OUTSTANDING_INSTALLMENT_STATUSES = new Set([
  'scheduled',
  'processing',
  'requires_action',
  'failed',
  'retry_exhausted'
]);
const INTERNAL_SOURCES = new Set([
  '',
  'internal',
  'booking_route',
  'guest_portal',
  'staff',
  'unit_night_claim_authoritative'
]);

function normalizeEmail(email) {
  const s = email == null ? '' : String(email).trim().toLowerCase();
  return s || null;
}

/** OTA / channel-managed bookings are excluded from automatic settlement. */
function isOtaBooking(booking) {
  const source = String(booking?.provenance?.source || '').trim().toLowerCase();
  const channel = String(booking?.provenance?.channel || '').trim().toLowerCase();
  if (channel && channel !== 'staff' && channel !== 'internal') return true;
  if (source && !INTERNAL_SOURCES.has(source)) return true;
  return false;
}

async function loadBookingEntity(booking) {
  if (!booking) return { entity: null, kind: null };
  if (booking.cabinId) {
    const cabin = await Cabin.findById(booking.cabinId).lean();
    if (cabin) return { entity: cabin, kind: 'cabin' };
  }
  if (booking.cabinTypeId) {
    const cabinType = await CabinType.findById(booking.cabinTypeId).lean();
    if (cabinType) return { entity: cabinType, kind: 'cabinType' };
  }
  return { entity: null, kind: null };
}

function evaluateTechnicalEligibility({ booking, existingOpenRequest, now }) {
  const reasons = [];
  if (!booking) {
    return { ok: false, reasons: ['RESERVATION_NOT_FOUND'] };
  }
  if (booking.archivedAt) reasons.push('RESERVATION_ARCHIVED');
  if (!TECHNICAL_ALLOWED_STATUSES.has(booking.status)) {
    reasons.push(`RESERVATION_STATUS_${String(booking.status || 'unknown').toUpperCase()}`);
  }
  const checkIn = booking.checkIn ? new Date(booking.checkIn) : null;
  if (!checkIn || Number.isNaN(checkIn.getTime())) {
    reasons.push('RESERVATION_CHECKIN_MISSING');
  } else if (checkIn.getTime() <= now.getTime()) {
    reasons.push('RESERVATION_CHECKIN_NOT_IN_FUTURE');
  }
  if (isOtaBooking(booking)) reasons.push('OTA_AUTOMATIC_SETTLEMENT_UNSUPPORTED');
  if (existingOpenRequest) reasons.push('OPEN_REQUEST_EXISTS');
  return { ok: reasons.length === 0, reasons };
}

/**
 * Commercial eligibility via a registry of credit-conversion policies.
 * Currently only winter. Extensible without schema redesign.
 * Winter uses current operational applicability (NOT historical policy
 * acceptance), so pre-existing reservations remain eligible.
 */
async function evaluateWinterCommercialEligibility({ booking, entity, now }) {
  if (!isWinterOperationsEnabled()) {
    return { ok: false, policy: 'winter', reasons: ['WINTER_OPERATIONS_DISABLED'] };
  }
  const destinationKey = resolveDestinationKey(entity || {});
  if (!destinationKey) {
    return { ok: false, policy: 'winter', reasons: ['DESTINATION_UNKNOWN'] };
  }
  let config;
  try {
    config = await loadActiveWinterConfig({ destinationKey });
  } catch (error) {
    return { ok: false, policy: 'winter', reasons: ['WINTER_CONFIG_INTEGRITY'] };
  }
  if (!config) {
    return { ok: false, policy: 'winter', reasons: ['NO_ACTIVE_WINTER_CONFIG'] };
  }
  const applicable = isWinterApplicable({
    checkIn: booking.checkIn,
    checkOut: booking.checkOut,
    entity,
    config
  });
  if (!applicable) {
    return { ok: false, policy: 'winter', reasons: ['STAY_NOT_IN_WINTER_WINDOW'] };
  }
  return {
    ok: true,
    policy: 'winter',
    config,
    policyRef: { code: config.policyCode, version: Number(config.policyVersion) },
    destinationKey,
    reasons: []
  };
}

const COMMERCIAL_POLICIES = [evaluateWinterCommercialEligibility];

async function evaluateCommercialEligibility({ booking, entity, now }) {
  const attempts = [];
  for (const evaluate of COMMERCIAL_POLICIES) {
    // eslint-disable-next-line no-await-in-loop
    const result = await evaluate({ booking, entity, now });
    if (result.ok) return result;
    attempts.push(result);
  }
  return {
    ok: false,
    policy: null,
    reasons: attempts.flatMap((a) => a.reasons || []),
    attempts
  };
}

function evaluateOperationalEligibility({ commercial }) {
  const reasons = [];
  if (!featureFlags.isReservationCreditRequestsEnabled()) {
    reasons.push('CREDIT_REQUESTS_DISABLED');
  }
  if (commercial?.ok && commercial.policy === 'winter') {
    if (commercial.config?.creditRequestsEnabled !== true) {
      reasons.push('CREDIT_REQUESTS_NOT_ENABLED_FOR_DESTINATION');
    }
  }
  return { ok: reasons.length === 0, reasons };
}

/**
 * Financial eligibility breakdown. Never derived solely from
 * stripePaidAmountCents. Accounts for paid installments, outstanding
 * obligations, refunds, and previously issued stay credit (no duplication).
 */
async function computeFinancialEligibility({ booking, now }) {
  const reasons = [];
  const installments = await BookingInstallment.find({ bookingId: booking._id }).lean();
  const hasInstallments = installments.length > 0;

  let settledCents = 0;
  let outstandingCents = 0;
  if (hasInstallments) {
    for (const inst of installments) {
      const amount = Number(inst.amountCents) || 0;
      if (inst.status === 'paid') settledCents += amount;
      else if (OUTSTANDING_INSTALLMENT_STATUSES.has(inst.status)) outstandingCents += amount;
      // voided/cancelled/waived contribute to neither.
    }
  } else {
    settledCents =
      (Number(booking.stripePaidAmountCents) || 0) +
      (Number(booking.giftVoucherAppliedCents) || 0) +
      (Number(booking.stayCreditAppliedCents) || 0);
    const totalCents = Math.round((Number(booking.totalPrice) || 0) * 100);
    outstandingCents = Math.max(0, totalCents - settledCents);
  }

  const refundedCents = Number(booking.cancellationSettlement?.cashRefundAmountCents) || 0;

  const credits = await StayCredit.find({ originBookingId: booking._id }).lean();
  const previouslyIssuedCreditCents = credits.reduce(
    (sum, c) => sum + (Number(c.issuedCents) || 0),
    0
  );

  const eligibleCents = Math.max(
    0,
    settledCents - refundedCents - previouslyIssuedCreditCents
  );

  if (settledCents <= 0) reasons.push('NO_SETTLED_VALUE');
  if (eligibleCents <= 0) {
    reasons.push(
      previouslyIssuedCreditCents > 0
        ? 'VALUE_ALREADY_CONVERTED'
        : 'NO_ELIGIBLE_VALUE'
    );
  }

  return {
    ok: reasons.length === 0,
    hasInstallments,
    settledCents,
    refundedCents,
    previouslyIssuedCreditCents,
    outstandingCents,
    eligibleCents,
    reasons
  };
}

/**
 * Full eligibility evaluation. `existingOpenRequest` lets callers revalidate a
 * request that already holds the open slot without self-blocking.
 */
async function evaluateEligibility({ booking, existingOpenRequest = null, now = new Date() } = {}) {
  const { entity } = await loadBookingEntity(booking);

  const technical = evaluateTechnicalEligibility({ booking, existingOpenRequest, now });
  const commercial = await evaluateCommercialEligibility({ booking, entity, now });
  const operational = evaluateOperationalEligibility({ commercial });
  const financial = booking
    ? await computeFinancialEligibility({ booking, now })
    : { ok: false, reasons: ['RESERVATION_NOT_FOUND'] };

  const blockingReasons = [
    ...technical.reasons,
    ...commercial.reasons,
    ...operational.reasons,
    ...financial.reasons
  ];

  return {
    eligible: technical.ok && commercial.ok && operational.ok && financial.ok,
    destinationKey: commercial.destinationKey || resolveDestinationKey(entity || {}) || null,
    technical,
    commercial,
    operational,
    financial,
    blockingReasons
  };
}

/** Guest-safe eligibility view (no internal config/financial internals). */
function toGuestEligibilityView(eligibility) {
  return {
    eligible: Boolean(eligibility?.eligible),
    eligibleCreditCents: Number(eligibility?.financial?.eligibleCents) || 0,
    reasons: Array.isArray(eligibility?.blockingReasons) ? eligibility.blockingReasons : []
  };
}

module.exports = {
  TECHNICAL_ALLOWED_STATUSES,
  isOtaBooking,
  loadBookingEntity,
  evaluateEligibility,
  evaluateTechnicalEligibility,
  evaluateCommercialEligibility,
  evaluateOperationalEligibility,
  computeFinancialEligibility,
  toGuestEligibilityView,
  normalizeEmail,
  formatSofiaDateOnly
};
