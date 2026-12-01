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
 * Winter applicability is delegated to resolveWinterContext + the established
 * policy integrity guards (never reconstructed here). Financial value comes from
 * the single authoritative convertibleValueService (never stripePaidAmountCents
 * alone).
 */

const Booking = require('../../models/Booking');
const Cabin = require('../../models/Cabin');
const CabinType = require('../../models/CabinType');
const moment = require('moment-timezone');
const featureFlags = require('../../utils/featureFlags');
const {
  isWinterOperationsEnabled,
  resolveWinterContext,
  resolveDestinationKey,
  WinterConfigIntegrityError
} = require('../winter/winterConfigService');
const {
  resolveCancellationPolicySnapshot
} = require('../cancellationPolicyService');
const { assertWinterPolicyIntegrity } = require('../winter/winterEvidenceService');
const { computeConvertibleValueBreakdown } = require('./convertibleValueService');
const {
  PROPERTY_TIMEZONE,
  CHECK_IN_TIME,
  formatSofiaDateOnly
} = require('../../utils/dateTime');

const TECHNICAL_ALLOWED_STATUSES = new Set(['pending', 'confirmed']);

/** Internal (non-OTA) booking-source identities observed in production. */
const INTERNAL_SOURCES = new Set([
  '',
  'internal',
  'internal_admin',
  'booking_route',
  'guest_portal',
  'staff',
  'manual',
  'legacy_create',
  'unit_night_claim_authoritative',
  'booking-payment-intent',
  'booking-payment-link'
]);
const OTA_SOURCE_RE = /^(airbnb|booking_com|bookingcom|expedia|vrbo|homeaway|ical)/i;

function normalizeEmail(email) {
  const s = email == null ? '' : String(email).trim().toLowerCase();
  return s || null;
}

/** OTA / channel-managed bookings are excluded from automatic settlement. */
function isOtaBooking(booking) {
  const source = String(booking?.provenance?.source || '').trim().toLowerCase();
  const channel = String(booking?.provenance?.channel || '').trim().toLowerCase();
  if (channel && channel !== 'staff' && channel !== 'internal') return true;
  if (source && !INTERNAL_SOURCES.has(source) && OTA_SOURCE_RE.test(source)) return true;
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

/** Canonical scheduled check-in instant (Sofia date at the configured check-in time). */
function scheduledCheckInInstant(booking) {
  const dateOnly = booking?.checkIn ? formatSofiaDateOnly(booking.checkIn) : '';
  if (!dateOnly) return null;
  return moment.tz(`${dateOnly} ${CHECK_IN_TIME}`, 'YYYY-MM-DD HH:mm', PROPERTY_TIMEZONE).toDate();
}

function evaluateTechnicalEligibility({ booking, existingOpenRequest, ownRequestId, now }) {
  const reasons = [];
  if (!booking) {
    return { ok: false, reasons: ['RESERVATION_NOT_FOUND'] };
  }
  if (booking.archivedAt) reasons.push('RESERVATION_ARCHIVED');
  if (!TECHNICAL_ALLOWED_STATUSES.has(booking.status)) {
    reasons.push(`RESERVATION_STATUS_${String(booking.status || 'unknown').toUpperCase()}`);
  }
  const scheduledCheckIn = scheduledCheckInInstant(booking);
  if (!scheduledCheckIn || Number.isNaN(scheduledCheckIn.getTime())) {
    reasons.push('RESERVATION_CHECKIN_MISSING');
  } else if (scheduledCheckIn.getTime() <= now.getTime()) {
    reasons.push('RESERVATION_CHECKIN_NOT_IN_FUTURE');
  }
  if (isOtaBooking(booking)) reasons.push('OTA_AUTOMATIC_SETTLEMENT_UNSUPPORTED');
  // An open request blocks a new one — unless it is the request being revalidated.
  if (
    existingOpenRequest &&
    (!ownRequestId || String(existingOpenRequest._id) !== String(ownRequestId))
  ) {
    reasons.push('OPEN_REQUEST_EXISTS');
  }
  return { ok: reasons.length === 0, reasons };
}

/**
 * Commercial eligibility via resolveWinterContext + policy integrity guards.
 * Uses current operational applicability (not historical policy acceptance), so
 * pre-existing reservations remain eligible.
 */
async function evaluateWinterCommercialEligibility({ booking, entity }) {
  if (!isWinterOperationsEnabled()) {
    return { ok: false, policy: 'winter', reasons: ['WINTER_OPERATIONS_DISABLED'] };
  }
  let ctx;
  try {
    ctx = await resolveWinterContext({
      checkIn: booking.checkIn,
      checkOut: booking.checkOut,
      entity
    });
  } catch (error) {
    if (error instanceof WinterConfigIntegrityError || error?.name === 'WinterConfigIntegrityError') {
      return { ok: false, policy: 'winter', reasons: ['WINTER_CONFIG_INTEGRITY'] };
    }
    throw error;
  }
  if (!ctx.applicable) {
    const reasonMap = {
      flag_disabled: 'WINTER_OPERATIONS_DISABLED',
      destination_unknown: 'DESTINATION_UNKNOWN',
      no_active_config: 'NO_ACTIVE_WINTER_CONFIG',
      config_not_active: 'NO_ACTIVE_WINTER_CONFIG',
      not_applicable: 'STAY_NOT_IN_WINTER_WINDOW',
      multiple_active_configs: 'WINTER_CONFIG_INTEGRITY'
    };
    return {
      ok: false,
      policy: 'winter',
      reasons: [reasonMap[ctx.reason] || 'WINTER_NOT_APPLICABLE'],
      config: ctx.config || null
    };
  }
  const config = ctx.config;
  try {
    const snapshot = await resolveCancellationPolicySnapshot(config.policyCode, config.policyVersion);
    assertWinterPolicyIntegrity(snapshot);
  } catch {
    return { ok: false, policy: 'winter', reasons: ['WINTER_POLICY_INTEGRITY'], config };
  }
  return {
    ok: true,
    policy: 'winter',
    config,
    policyRef: { code: config.policyCode, version: Number(config.policyVersion) },
    destinationKey: ctx.destinationKey,
    reasons: []
  };
}

const COMMERCIAL_POLICIES = [evaluateWinterCommercialEligibility];

async function evaluateCommercialEligibility({ booking, entity }) {
  const attempts = [];
  for (const evaluate of COMMERCIAL_POLICIES) {
    // eslint-disable-next-line no-await-in-loop
    const result = await evaluate({ booking, entity });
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
 * Financial eligibility — thin mapping over the canonical convertible-value
 * breakdown (the single authority Batch 3 will also consume).
 */
async function computeFinancialEligibility({ booking, now }) {
  const breakdown = await computeConvertibleValueBreakdown({ booking, now });
  const reasons = [...(breakdown.reasons || [])];
  if (breakdown.ok && breakdown.totalRecoverableCents <= 0) {
    reasons.push('NO_SETTLED_VALUE');
  }
  return {
    ok: breakdown.ok && breakdown.totalRecoverableCents > 0,
    hasInstallments: Boolean(breakdown.hasInstallments),
    settledCents: breakdown.settledCashCents || 0,
    outstandingCents: breakdown.outstandingObligationCents || 0,
    refundedCents: breakdown.confirmedRefundCents || 0,
    previouslyIssuedCreditCents: breakdown.priorIssuanceCents || 0,
    restorationCents: breakdown.restorationCents || 0,
    totalRecoverableCents: breakdown.totalRecoverableCents || 0,
    newCreditCents: breakdown.newCreditCents || 0,
    breakdown,
    reasons
  };
}

async function evaluateEligibility({
  booking,
  existingOpenRequest = null,
  ownRequestId = null,
  now = new Date()
} = {}) {
  const { entity } = await loadBookingEntity(booking);

  const technical = evaluateTechnicalEligibility({ booking, existingOpenRequest, ownRequestId, now });
  const commercial = booking
    ? await evaluateCommercialEligibility({ booking, entity })
    : { ok: false, policy: null, reasons: ['RESERVATION_NOT_FOUND'] };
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
    eligibleCreditCents: Number(eligibility?.financial?.totalRecoverableCents) || 0,
    reasons: Array.isArray(eligibility?.blockingReasons) ? eligibility.blockingReasons : []
  };
}

module.exports = {
  TECHNICAL_ALLOWED_STATUSES,
  INTERNAL_SOURCES,
  isOtaBooking,
  loadBookingEntity,
  scheduledCheckInInstant,
  evaluateEligibility,
  evaluateTechnicalEligibility,
  evaluateCommercialEligibility,
  evaluateOperationalEligibility,
  computeFinancialEligibility,
  toGuestEligibilityView,
  normalizeEmail,
  formatSofiaDateOnly
};
