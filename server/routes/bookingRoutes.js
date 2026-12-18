const express = require('express');
const { body, validationResult } = require('express-validator');
const rateLimit = require('express-rate-limit');
const mongoose = require('mongoose');
const Booking = require('../models/Booking');
const CheckoutSession = require('../models/CheckoutSession');
const PromoCode = require('../models/PromoCode');
const { normalizeReferralCode } = require('../models/CreatorPartner');
const Cabin = require('../models/Cabin');
const CabinType = require('../models/CabinType');
const PaymentFinalization = require('../models/PaymentFinalization');
const AssignmentEngine = require('../services/assignmentEngine');
const {
  recordPaidBookingResolutionIssueSafe,
  PAID_BOOKING_FINALIZATION_STAGES,
  safeErrorSummary
} = require('../services/payments/paidBookingFinalizationObservability');
const featureFlags = require('../utils/featureFlags');
const moment = require('moment');
const {
  normalizeGuestStayRange,
  assertSingleCabinGuestStayAvailableOrThrow,
  countBlockingBlocksForSingleCabin,
  countBlockingBlocksForUnit,
  findParentCabinForCabinType
} = require('../services/publicAvailabilityService');
const { normalizeDateToSofiaDayStart, formatSofiaDateOnly } = require('../utils/dateTime');
const { BLOCKING_BOOKING_STATUSES } = require('../services/calendar/blockingStatusConstants');
const bookingLifecycleEmailService = require('../services/bookingLifecycleEmailService');
const bookingQuoteService = require('../services/bookingQuoteService');
const {
  ENTITY_POPULATE_FIELDS,
  buildBookingConfirmation
} = require('../services/bookings/bookingConfirmationReadModel');
const promoService = require('../services/promoService');
const emailService = require('../services/emailService');
const {
  LEGAL_ACCEPTANCE_TERMS_VERSION,
  LEGAL_ACCEPTANCE_ACTIVITY_RISK_VERSION,
  isApprovedCheckbox1TextSnapshot,
  LEGAL_ACCEPTANCE_CHECKBOX_2_TEXT,
  LEGAL_ACCEPTANCE_TERMS_URL,
  LEGAL_ACCEPTANCE_CANCELLATION_URL
} = require('../config/legalAcceptance');
const { createStripeClient } = require('../config/stripeClient');

const { validateId } = require('../middleware/validateId');
const { sanitizeMetaClientContext } = require('../utils/sanitizeMetaClientContext');
const {
  buildPurchaseTrackingPayload,
  populateBookingForTracking,
  trySendMetaCapiPurchase,
  processMetaPurchaseAfterConfirm
} = require('../services/bookingPurchaseTracking');
const { openManualReviewItem } = require('../services/ops/ingestion/manualReviewService');
const {
  diagnoseVoucherPaymentIntentAlignment
} = require('../services/checkout/voucherPaymentIntentAlignment');
const { attachPaymentFlowMonitor } = require('../services/ops/paymentFlowMonitorService');

const BOOKING_PAYMENT_INTENT_ROUTE = '/api/bookings/create-payment-intent';
const FINALIZE_INTENT_ROUTE = '/api/bookings/checkout-sessions/:checkoutId/finalize-intent';
const { linkStripePaymentToBooking } = require('../services/payments/paymentLinkingService');
const {
  recordQuoteFunnelOutcome,
  recordBookingFunnelConversion
} = require('../services/conversion/funnelEventService');
const {
  upsertSavedQuoteFromSuccessfulQuote,
  markSavedQuoteConverted,
  scheduleSavedQuoteTask
} = require('../services/savedQuotes/savedQuoteService');
const {
  isCheckoutSessionError,
  CheckoutSessionError,
  CHECKOUT_SESSION_ERROR_CODES
} = require('../services/checkout/checkoutSessionErrors');
const {
  shouldUseCheckoutSessionV2,
  shouldUseCheckoutSessionV2ForPaymentPreparation,
  handleGetCheckoutSession,
  assertPublicCheckoutSessionAccess,
  getCheckoutPaymentCapabilities,
  handleCreatePaymentIntentV2,
  handlePersistFinalizeIntent,
  formatPublicCheckoutSessionState,
  resolvePublicSplitPaymentPreview,
  sendCheckoutSessionError,
  assertV2CheckoutSessionCanFinalize
} = require('./checkoutSessionRouteAdapter');
const {
  runCheckoutFinalizeOrchestration,
  markFinalizeNeedsReview
} = require('../services/checkout/checkoutFinalizeService');
const {
  getRecoveryTokenFromRequest,
  claimLegacyCheckoutRecoveryToken
} = require('../services/checkout/checkoutSessionService');
const {
  executeBookingFinalizeWork,
  createDefaultDependencies
} = require('../services/checkout/executeBookingFinalizeWork');
const { finalizePaidCheckout } = require('../services/checkout/finalizePaidCheckout');
const {
  ensureUnitNightClaimsShadow
} = require('../services/inventory/ensureUnitNightClaimsShadow');
const {
  ensureUnitNightClaimsReleasedShadow,
  LIFECYCLE_SOURCES
} = require('../services/inventory/ensureUnitNightClaimsReleasedShadow');
const {
  S1_SOURCES: CABIN_S1_SOURCES
} = require('../services/inventory/ensureCabinNightClaimsShadow');
const {
  preAcquireCabinNightsForCreate,
  compensateCreateAttemptClaims,
  postMirrorCabinNightsAfterCanonical,
  releaseCabinNightsAfterCanonicalNonOwning,
  CLAIM_ERR: CABIN_CLAIM_ERR
} = require('../services/inventory/cabinNightClaimAuthorityOps');
const {
  isValidSingleCabinCommercialShape
} = require('../services/inventory/cabinNightClaimQualification');
const unitNightClaimService = require('../services/inventory/unitNightClaimService');
const { ERR: CLAIM_ERR } = unitNightClaimService;
const {
  buildTrustedBookingPayloadForFinalize,
  mapFinalizeOrchestrationResultToHttp,
  isFinalizeReplayError,
  getFinalizeReplayFromError
} = require('../services/checkout/checkoutFinalizeHttpAdapter');
const {
  claimBookingConfirmationSideEffectsOnce
} = require('../services/checkout/claimBookingConfirmationSideEffectsOnce');
const {
  runCheckoutFinalizeSideEffects
} = require('../services/checkout/checkoutFinalizeSideEffects');

let claimBookingConfirmationSideEffectsOnceImpl = claimBookingConfirmationSideEffectsOnce;
const {
  reserveVoucherForCheckout,
  attachPaymentIntentToReservation,
  validateReservedRedemptionForBooking,
  releaseVoucherReservation,
  confirmVoucherReservation
} = require('../services/bookings/bookingVoucherRedemptionService');
const {
  isGuestSafeVoucherFailureCode,
  PUBLIC_VOUCHER_ERROR_MESSAGE
} = require('../services/giftVouchers/giftVoucherConstants');

const router = express.Router();
const CHECKOUT_ID_PATTERN = /^[A-Za-z0-9:_-]{8,128}$/;

function normalizeCheckoutId(value) {
  if (typeof value !== 'string') return '';
  return value.trim();
}

function isValidCheckoutId(value) {
  return CHECKOUT_ID_PATTERN.test(String(value || ''));
}

const CANCELLABLE_PAYMENT_INTENT_STATUSES = new Set([
  'requires_payment_method',
  'requires_confirmation',
  'requires_action'
]);

function buildBookingPaymentIntentMetadata({
  entityType,
  cabinId,
  cabinTypeId,
  checkInDate,
  checkOutDate,
  stripeAmountCents,
  experienceKeys,
  transportMethod,
  romanticSetup,
  appliedPromoCode,
  subtotalCents,
  discountAmountCents,
  amountCents,
  voucherAppliedCents,
  checkoutId,
  redemptionId,
  giftVoucherId,
  reservationKey,
  attribution
}) {
  return {
    entityType,
    cabinId: cabinId ? cabinId.toString() : '',
    cabinTypeId: cabinTypeId ? cabinTypeId.toString() : '',
    checkIn: checkInDate.toISOString(),
    checkOut: checkOutDate.toISOString(),
    amountCents: String(stripeAmountCents),
    experienceKeys: JSON.stringify(experienceKeys || []),
    transportMethod: String(transportMethod || ''),
    romanticSetup: String(!!romanticSetup),
    promoCode: appliedPromoCode || '',
    subtotalCents: String(subtotalCents),
    discountAmountCents: String(discountAmountCents),
    finalTotalCents: String(amountCents),
    voucherAppliedCents: String(voucherAppliedCents),
    checkoutId: checkoutId || '',
    redemptionId: redemptionId || '',
    giftVoucherId: giftVoucherId || '',
    reservationKey: reservationKey || '',
    ...(attribution?.referralCode ? { referralCode: attribution.referralCode } : {}),
    ...(attribution?.attributionSource ? { attrSource: attribution.attributionSource } : {}),
    ...(attribution?.utmSource ? { utmSource: attribution.utmSource } : {}),
    ...(attribution?.utmCampaign ? { utmCampaign: attribution.utmCampaign } : {})
  };
}

async function tryCancelStalePaymentIntent(paymentIntentId, existingPi) {
  const status = existingPi?.status || null;
  if (!paymentIntentId || !CANCELLABLE_PAYMENT_INTENT_STATUSES.has(status)) {
    console.warn(JSON.stringify({
      source: 'booking-payment-intent',
      phase: 'stale_payment_intent_cancel_skipped',
      paymentIntentId: paymentIntentId ? String(paymentIntentId) : null,
      status
    }));
    return;
  }
  try {
    await stripe.paymentIntents.cancel(String(paymentIntentId));
  } catch (err) {
    console.warn(JSON.stringify({
      source: 'booking-payment-intent',
      phase: 'stale_payment_intent_cancel_failed',
      paymentIntentId: String(paymentIntentId),
      status,
      error: err?.message || String(err)
    }));
  }
}

function sameObjectIdish(a, b) {
  if (!a || !b) return false;
  return String(a) === String(b);
}

function sameIsoDateish(a, b) {
  if (!a || !b) return false;
  try {
    return new Date(a).toISOString() === new Date(b).toISOString();
  } catch {
    return false;
  }
}

function bookingMatchesCheckoutFingerprint(booking, expected) {
  if (!booking || !expected) return false;
  if (expected.cabinId && !sameObjectIdish(booking.cabinId, expected.cabinId)) return false;
  if (expected.cabinTypeId && !sameObjectIdish(booking.cabinTypeId, expected.cabinTypeId)) return false;
  if (!sameIsoDateish(booking.checkIn, expected.checkInDate)) return false;
  if (!sameIsoDateish(booking.checkOut, expected.checkOutDate)) return false;
  if (Number(booking.adults || 0) !== Number(expected.adults || 0)) return false;
  if (Number(booking.children || 0) !== Number(expected.children || 0)) return false;
  if (expected.paymentIntentId) {
    if (String(booking.stripePaymentIntentId || '') !== String(expected.paymentIntentId)) return false;
  }
  return true;
}

function buildCreateBookingSuccessPayload({ booking, checkInDate, checkOutDate, totalPrice, idempotentReplay = false }) {
  const totalNights = moment(checkOutDate).diff(moment(checkInDate), 'days');
  return {
    success: true,
    message: idempotentReplay ? 'Booking already processed for this checkout attempt' : 'Booking request submitted successfully',
    idempotentReplay,
    data: {
      booking: booking.toObject ? booking.toObject() : booking,
      totalNights,
      totalPrice: Number.isFinite(totalPrice) ? totalPrice : booking?.totalPrice
    }
  };
}

/**
 * Legacy POST /api/bookings claim ensure/repair (I6).
 * Prefer claim-before-save for new allocated creates; this path is fail-closed repair.
 */
async function ensureLegacyBookingShadowClaims(
  booking,
  { paymentIntentId = null, checkoutId = null, stripePaymentVerified = null } = {}
) {
  if (!booking) return null;
  const unitOutcome = await ensureUnitNightClaimsShadow({
    booking,
    source: 'legacy_create',
    paymentIntentId: paymentIntentId || booking.stripePaymentIntentId || null,
    checkoutId: checkoutId || booking.checkoutId || null,
    stripePaymentVerified,
    throwOnFailure: true
  });
  try {
    // S1.7: authoritative mode already preclaimed; postMirror only mirrors in shadow.
    await postMirrorCabinNightsAfterCanonical({
      booking,
      source: CABIN_S1_SOURCES.LEGACY_CREATE,
      throwOnFailure: false
    });
  } catch {
    /* cabin shadow must not alter legacy canonical outcome */
  }
  return unitOutcome;
}

async function emitLegacyClaimCompensationFailureMri({
  bookingId,
  unitId,
  error,
  operation = 'compensate'
}) {
  try {
    await openManualReviewItem({
      category: 'unit_night_claim_shadow_failure',
      severity: 'critical',
      entityType: 'Booking',
      entityId: bookingId ? String(bookingId) : null,
      title: 'UnitNightClaim legacy-create compensation failed',
      details: error?.message || 'Compensation failed after legacy Booking persist failure',
      provenance: {
        source: 'unit_night_claim_authoritative',
        sourceReference: bookingId ? `${String(bookingId)}:legacy_create` : null
      },
      evidence: {
        operation,
        errorCode: error?.code || null,
        unitId: unitId ? String(unitId) : null,
        route: 'POST /api/bookings'
      }
    });
  } catch {
    /* MRI best-effort */
  }
}

async function compensateLegacyCreateClaimAttempt({
  bookingId,
  unitId,
  preClaimAttempt,
  needsPreClaim
}) {
  if (preClaimAttempt?.insertedNightsThisAttempt?.length) {
    try {
      await unitNightClaimService.compensateClaimAttempt({
        bookingId,
        unitId,
        insertedNightsThisAttempt: preClaimAttempt.insertedNightsThisAttempt
      });
    } catch (compErr) {
      await emitLegacyClaimCompensationFailureMri({
        bookingId,
        unitId,
        error: compErr,
        operation: 'compensate'
      });
    }
    return;
  }
  if (needsPreClaim && bookingId) {
    try {
      await unitNightClaimService.releaseUnitNights({ bookingId });
    } catch (releaseErr) {
      await emitLegacyClaimCompensationFailureMri({
        bookingId,
        unitId,
        error: releaseErr,
        operation: 'release'
      });
    }
  }
}

/** S1.7: compensate only the cabin claims inserted by this legacy-create attempt. */
async function compensateLegacyCabinCreateClaimAttempt({ bookingId, cabinId, attempt }) {
  if (!attempt || attempt.skipped) return;
  await compensateCreateAttemptClaims({
    attempt,
    writer: CABIN_S1_SOURCES.LEGACY_CREATE,
    bookingId,
    cabinId,
    openManualReviewItemFn: openManualReviewItem
  });
}

/** I4/S1.2: nonfatal shadow release before canonical Booking delete. */
async function shadowReleaseBeforeLegacyBookingDelete(bookingId) {
  if (!bookingId) return;
  try {
    await ensureUnitNightClaimsReleasedShadow({
      bookingId,
      lifecycleSource: LIFECYCLE_SOURCES.FINALIZE_CLEANUP
    });
  } catch {
    /* never block canonical delete */
  }
}

/**
 * S1.7 §24.44.14: cabin claims may only be released once the Booking no longer
 * blocks, so this must run AFTER the canonical Booking delete.
 */
async function releaseCabinClaimsAfterLegacyBookingDelete(bookingId) {
  if (!bookingId) return;
  try {
    await releaseCabinNightsAfterCanonicalNonOwning({
      bookingId,
      lifecycleSource: LIFECYCLE_SOURCES.FINALIZE_CLEANUP,
      openManualReviewItemFn: openManualReviewItem
    });
  } catch {
    /* release failure leaves conservative claims for reconciliation */
  }
}

function parseAttributionCapturedAt(raw) {
  if (!raw) return null;
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? null : d;
}

function deriveAttributionSource(attribution) {
  if (!attribution) return 'direct';
  if (attribution.referralCode) return 'creator_referral';

  const hasUtm = Boolean(
    attribution.utmSource ||
    attribution.utmMedium ||
    attribution.utmCampaign ||
    attribution.utmTerm ||
    attribution.utmContent
  );
  if (hasUtm) return 'utm';

  const hasPaidClickId = Boolean(
    attribution.gclid ||
    attribution.gbraid ||
    attribution.wbraid ||
    attribution.fbclid ||
    attribution.msclkid
  );
  if (hasPaidClickId) return 'paid_click';
  const hasAnySignal = Boolean(attribution.referrer || attribution.landingPath);
  if (!hasAnySignal) return 'direct';
  return 'unknown';
}

function sanitizeAttribution(raw) {
  if (!raw || typeof raw !== 'object') return undefined;
  const clip = (v) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 500) : null);
  const referralCode = normalizeReferralCode(raw.referralCode);
  const attributionCapturedAt = parseAttributionCapturedAt(raw.attributionCapturedAt);
  const o = {
    referralCode,
    utmSource: clip(raw.utmSource),
    utmMedium: clip(raw.utmMedium),
    utmCampaign: clip(raw.utmCampaign),
    utmTerm: clip(raw.utmTerm),
    utmContent: clip(raw.utmContent),
    gclid: clip(raw.gclid),
    gbraid: clip(raw.gbraid),
    wbraid: clip(raw.wbraid),
    fbclid: clip(raw.fbclid),
    msclkid: clip(raw.msclkid),
    referrer: clip(raw.referrer),
    landingPath: clip(raw.landingPath),
    attributionCapturedAt
  };
  if (!Object.values(o).some(Boolean)) return undefined;
  o.attributionSource = deriveAttributionSource(o);
  return o;
}

function summarizeError(err) {
  return safeErrorSummary(err?.message || err);
}

function bookingNeedsReviewGuestResponse(paymentIntentId) {
  return {
    success: false,
    code: 'PAYMENT_RECEIVED_BOOKING_NEEDS_REVIEW',
    message:
      'Your payment was received, but we could not automatically finalize the booking. We have flagged it for manual review and will contact you shortly.',
    paymentIntentId: paymentIntentId ? String(paymentIntentId) : null,
    requiresManualReview: true
  };
}

function mapV2FinalizeErrorToStage(err) {
  const code = err?.errorCode || err?.code || '';
  if (
    code === 'NO_UNITS_AVAILABLE' ||
    code === 'UNIT_NOT_AVAILABLE' ||
    code === 'UNIT_CABIN_TYPE_MISMATCH' ||
    code === 'UNIT_NOT_FOUND_OR_INACTIVE' ||
    code === 'CABIN_TYPE_UNIT_REQUIRED'
  ) {
    return PAID_BOOKING_FINALIZATION_STAGES.UNIT_ASSIGNMENT;
  }
  if (code === 'CABIN_OVERLAP_AFTER_SAVE' || code === 'UNIT_OVERLAP_AFTER_SAVE') {
    return PAID_BOOKING_FINALIZATION_STAGES.OVERLAP_CHECK;
  }
  if (code === 'PROMO_USAGE_CONFLICT_AFTER_SAVE') {
    return PAID_BOOKING_FINALIZATION_STAGES.BOOKING_SAVE;
  }
  if (err?.code === 'VOUCHER_CONFIRM_FAILED') {
    return PAID_BOOKING_FINALIZATION_STAGES.VOUCHER_CONFIRM;
  }
  if (err?.code === 'FINALIZE_IN_PROGRESS' || err?.code === 'CHECKOUT_SESSION_CONCURRENCY_CONFLICT') {
    return PAID_BOOKING_FINALIZATION_STAGES.FINALIZE_LOCK;
  }
  if (err?.code === 'DUPLICATE_STAY_CONFLICT') {
    return PAID_BOOKING_FINALIZATION_STAGES.COMMERCIAL_STAY_GUARD;
  }
  if (
    err?.code === 'CANONICAL_PAYMENT_INTENT_MISMATCH' ||
    err?.code === 'SUPERSEDED_PAYMENT_INTENT' ||
    err?.code === 'CHECKOUT_SESSION_EXPIRED' ||
    err?.code === 'CHECKOUT_SESSION_NOT_USABLE'
  ) {
    return PAID_BOOKING_FINALIZATION_STAGES.FINALIZE_PRECHECK;
  }
  if (err?.code === 'PAID_BOOKING_SAVE_FAILED') {
    return PAID_BOOKING_FINALIZATION_STAGES.BOOKING_SAVE;
  }
  return PAID_BOOKING_FINALIZATION_STAGES.UNKNOWN;
}

const ACCEPTANCE_EMAIL_RETRY_DELAY_MS = 5000;

let stripe = createStripeClient();

const validateTransportMethod = (value, transportOptions) => {
  if (!value || value === 'Not selected') return null;
  const opts = Array.isArray(transportOptions) ? transportOptions : [];
  const match = opts.find((t) => t && t.type === value);
  return match ? value : null;
};

const bookingCreateLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many booking requests, please slow down.' }
});

const paymentIntentLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: process.env.RELEASE_CI_STAGING === '1' ? 30 : 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many payment attempts. Please try again in a minute.' }
});

const bookingQuoteLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many quote requests. Please try again shortly.' }
});

// B1: public recovery state reads require a capability token; rate-limit them
// independently so missing/invalid token probing is bounded without affecting
// payment preparation limits.
const checkoutRecoveryLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: process.env.RELEASE_CI_STAGING === '1' ? 120 : 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    code: 'CHECKOUT_RECOVERY_RATE_LIMITED',
    message: 'Too many checkout status requests. Please try again shortly.'
  }
});

function buildLegalAcceptanceConfirmationEmailPayload(booking) {
  const acceptance = booking.legalAcceptance || {};
  const legalSubject = `Legal acceptance confirmation — booking ${String(booking._id)}`;
  const baseSite = (process.env.APP_URL || 'https://driftdwells.com').replace(/\/$/, '');
  const termsLink = `${baseSite}${LEGAL_ACCEPTANCE_TERMS_URL}`;
  const cancellationLink = `${baseSite}${
    acceptance.cancellationPolicyUrl || LEGAL_ACCEPTANCE_CANCELLATION_URL
  }`;
  const legalAcceptedAtIso = acceptance.acceptedAt ? new Date(acceptance.acceptedAt).toISOString() : new Date().toISOString();

  return {
    to: booking.guestInfo.email,
    subject: legalSubject,
    html: `
      <p>Hello ${booking.guestInfo?.firstName || 'Guest'},</p>
      <p>This email confirms legal acceptance captured for your booking.</p>
      <ul>
        <li><strong>Booking ID:</strong> ${String(booking._id)}</li>
        <li><strong>Accepted at:</strong> ${legalAcceptedAtIso}</li>
        <li><strong>Terms version:</strong> ${acceptance.termsVersion || ''}</li>
        <li><strong>Cancellation policy:</strong> ${acceptance.cancellationPolicyCode || 'normal-stay-standard'}@v${acceptance.cancellationPolicyVersion || 1}</li>
        <li><strong>Activity risk version:</strong> ${acceptance.activityRiskVersion || ''}</li>
      </ul>
      <p><strong>Accepted statements:</strong></p>
      <ol>
        <li>${acceptance.checkbox1TextSnapshot || ''}</li>
        <li>${acceptance.checkbox2TextSnapshot || ''}</li>
      </ol>
      <p>Terms PDF: <a href="${termsLink}">${termsLink}</a></p>
      <p>Cancellation policy: <a href="${cancellationLink}">${cancellationLink}</a></p>
    `,
    text: `Hello ${booking.guestInfo?.firstName || 'Guest'},

This email confirms legal acceptance captured for your booking.

Booking ID: ${String(booking._id)}
Accepted at: ${legalAcceptedAtIso}
Terms version: ${acceptance.termsVersion || ''}
Cancellation policy: ${acceptance.cancellationPolicyCode || 'normal-stay-standard'}@v${acceptance.cancellationPolicyVersion || 1}
Activity risk version: ${acceptance.activityRiskVersion || ''}

Accepted statements:
1) ${acceptance.checkbox1TextSnapshot || ''}
2) ${acceptance.checkbox2TextSnapshot || ''}

Terms PDF: ${termsLink}
Cancellation policy: ${cancellationLink}
`,
    trigger: 'booking_legal_acceptance',
    bookingId: booking._id
  };
}

async function sendLegalAcceptanceConfirmationWithRetry(booking) {
  const payload = buildLegalAcceptanceConfirmationEmailPayload(booking);
  const firstAttempt = await emailService.sendEmail(payload);
  if (firstAttempt.success) return;

  console.error('[booking-email] legal acceptance send failed (attempt 1)', {
    event: 'booking_legal_acceptance_send_failed',
    bookingId: String(booking._id),
    method: firstAttempt.method,
    error: firstAttempt.error
  });

  await new Promise((resolve) => setTimeout(resolve, ACCEPTANCE_EMAIL_RETRY_DELAY_MS));
  const secondAttempt = await emailService.sendEmail(payload);
  if (!secondAttempt.success) {
    console.error('[booking-email] legal acceptance send failed (attempt 2)', {
      event: 'booking_legal_acceptance_send_failed_retry',
      bookingId: String(booking._id),
      method: secondAttempt.method,
      error: secondAttempt.error,
      retryDelayMs: ACCEPTANCE_EMAIL_RETRY_DELAY_MS
    });
  }
}

const purchaseTrackingLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 15,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many requests, please slow down.' }
});

// GET /api/bookings/config - Public config for booking flow (e.g. stripeEnabled)
router.get('/config', (req, res) => {
  res.json({
    success: true,
    data: {
      stripeEnabled: !!stripe
    }
  });
});

const bookingQuoteBodyValidators = [
  body('cabinId').optional().isMongoId().withMessage('Valid cabin ID is required if provided'),
  body('cabinTypeId').optional().isMongoId().withMessage('Valid cabin type ID is required if provided'),
  body('checkIn').isISO8601().withMessage('Valid check-in date is required'),
  body('checkOut').isISO8601().withMessage('Valid check-out date is required'),
  body('adults').isInt({ min: 1, max: 10 }).withMessage('Adults must be between 1 and 10'),
  body('children').optional().isInt({ min: 0, max: 10 }).withMessage('Children must be between 0 and 10'),
  body('experienceKeys').optional().isArray().withMessage('experienceKeys must be an array'),
  body('promoCode').optional().isString().isLength({ max: 40 }).withMessage('promoCode is too long'),
  body('voucherCode').optional().isString().isLength({ max: 64 }).withMessage('voucherCode is too long'),
  body('stayCreditCode').optional().isString().isLength({ max: 64 }).withMessage('stayCreditCode is too long'),
  body('guestEmail').optional().isEmail().withMessage('guestEmail must be a valid email'),
  body('funnelSessionKey').optional().isString().isLength({ max: 120 }),
  body('funnelVisitorKey').optional().isString().isLength({ max: 120 })
];

function scheduleBookingFunnelConversion(booking, req, { idempotentReplay = false } = {}) {
  if (idempotentReplay || !booking) return;
  const body = req?.body || {};
  void recordBookingFunnelConversion(booking, {
    funnelSessionKey: body.funnelSessionKey,
    funnelVisitorKey: body.funnelVisitorKey,
    checkoutId: body.checkoutId || booking.checkoutId
  }).catch((err) => {
    console.error('[funnel] booking conversion record failed', {
      bookingId: booking?._id ? String(booking._id) : null,
      message: err?.message || String(err)
    });
  });

  const { formatSofiaDateOnly } = require('../utils/dateTime');
  const { captureQuoteContactConsent } = require('../services/savedQuotes/quoteContactConsentService');

  scheduleSavedQuoteTask('consent-then-convert', async () => {
    await captureQuoteContactConsent({
      email: booking.guestInfo?.email || body.guestInfo?.email,
      quoteDeliveryRequested: body.quoteDeliveryRequested,
      bookingReminderConsent: body.bookingReminderConsent,
      marketingConsent: body.marketingConsent,
      sourceSurface: 'confirm_booking',
      checkoutSessionId: body.checkoutId || booking.checkoutId || null,
      bookingId: booking._id,
      propertyKind: booking.propertyKind || null,
      recordDeclines: true
    });
    await markSavedQuoteConverted({
      bookingId: booking._id,
      checkoutId: body.checkoutId || booking.checkoutId || null,
      sessionKey: body.funnelSessionKey || null,
      visitorKey: body.funnelVisitorKey || null,
      guestEmail: booking.guestInfo?.email || null,
      cabinId: booking.cabinId || null,
      cabinTypeId: booking.cabinTypeId || null,
      checkInDateOnly: booking.checkIn ? formatSofiaDateOnly(booking.checkIn) : null,
      checkOutDateOnly: booking.checkOut ? formatSofiaDateOnly(booking.checkOut) : null
    });
  });
}

// POST /api/bookings/quote — server-owned price + optional promo (display / PI / booking must match)
router.post('/quote', bookingQuoteLimiter, bookingQuoteBodyValidators, async (req, res) => {
  let funnelOutcome = null;

  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      funnelOutcome = {
        kind: 'failed',
        quoteFailureClass: 'validation_error',
        httpStatus: 400,
        validationFailed: true
      };
      return res.status(400).json({
        success: false,
        message: 'Validation failed',
        errors: errors.array()
      });
    }

    const result = await bookingQuoteService.buildPublicBookingQuote(req.body);
    if (!result.ok) {
      funnelOutcome = {
        kind: 'failed',
        httpStatus: result.status,
        result
      };
      return res.status(result.status).json({
        success: false,
        message: result.message,
        ...(result.code ? { code: result.code } : {}),
        errors: result.errors
      });
    }

    funnelOutcome = { kind: 'received', httpStatus: 200, result };

    const splitPaymentPreview = await resolvePublicSplitPaymentPreview(result);
    const {
      subtotalPrice,
      discountAmount,
      totalPrice,
      promo,
      voucherAppliedCents = 0,
      remainingDueCents = Math.round(totalPrice * 100),
      fullVoucherCoverage = false,
      voucherPreviewError = null,
      stayCreditAppliedCents = 0,
      stayCreditCode = null,
      stayCreditPreviewError = null
    } = result;
    return res.json({
      success: true,
      data: {
        subtotalPrice,
        discountAmount,
        totalPrice,
        promo,
        voucherAppliedCents,
        remainingDueCents,
        fullVoucherCoverage,
        stayCreditAppliedCents,
        stayCreditCode,
        splitPaymentPreview,
        cancellationPolicy: result.cancellationPolicy || null,
        winterEvidence: result.winterEvidence || null,
        ...(voucherPreviewError ? { voucherMessage: voucherPreviewError } : {}),
        ...(stayCreditPreviewError ? { stayCreditMessage: stayCreditPreviewError } : {})
      }
    });
  } catch (err) {
    console.error('Booking quote error:', err);
    funnelOutcome = {
      kind: 'failed',
      quoteFailureClass: 'server_error',
      httpStatus: 500
    };
    return res.status(500).json({
      success: false,
      message: process.env.NODE_ENV === 'development' ? err.message : 'Quote failed'
    });
  } finally {
    if (funnelOutcome) {
      void recordQuoteFunnelOutcome(req, funnelOutcome).catch((funnelErr) => {
        console.error('[funnel] quote outcome record failed', {
          message: funnelErr?.message || String(funnelErr)
        });
      });
      if (funnelOutcome.kind === 'received' && funnelOutcome.result?.ok) {
        scheduleSavedQuoteTask('upsert-from-quote', () =>
          upsertSavedQuoteFromSuccessfulQuote({ req, result: funnelOutcome.result })
        );
      }
    }
  }
});

// GET /api/bookings/checkout-capabilities — release handshake / flag contract
router.get('/checkout-capabilities', async (req, res) => {
  return res.status(200).json(getCheckoutPaymentCapabilities());
});

// GET /api/bookings/checkout-sessions/:checkoutId — safe CheckoutSession V2 state (no Stripe, no secrets)
router.get('/checkout-sessions/:checkoutId', checkoutRecoveryLimiter, async (req, res) => {
  try {
    const checkoutId = normalizeCheckoutId(req.params.checkoutId);
    if (!checkoutId || !isValidCheckoutId(checkoutId)) {
      throw new CheckoutSessionError(
        CHECKOUT_SESSION_ERROR_CODES.CHECKOUT_SESSION_NOT_FOUND,
        'Checkout session not found'
      );
    }

    await assertPublicCheckoutSessionAccess(req, checkoutId);
    const state = await handleGetCheckoutSession(checkoutId);
    return res.json({
      success: true,
      checkoutSession: formatPublicCheckoutSessionState(state)
    });
  } catch (err) {
    if (isCheckoutSessionError(err)) {
      return sendCheckoutSessionError(res, err);
    }
    console.error('Get checkout session error:', err);
    return res.status(500).json({
      success: false,
      message: process.env.NODE_ENV === 'development' ? err.message : 'Checkout session lookup failed'
    });
  }
});

// PUT /api/bookings/checkout-sessions/:checkoutId/payment-choice — SP5 explicit full|split choice + consent
router.put('/checkout-sessions/:checkoutId/payment-choice', paymentIntentLimiter, async (req, res) => {
  try {
    const checkoutId = normalizeCheckoutId(req.params.checkoutId);
    if (!checkoutId || !isValidCheckoutId(checkoutId)) {
      throw new CheckoutSessionError(
        CHECKOUT_SESSION_ERROR_CODES.CHECKOUT_SESSION_NOT_FOUND,
        'Checkout session not found'
      );
    }
    const {
      loadSessionOrThrow,
      assertSessionUsable
    } = require('../services/checkout/checkoutSessionService');
    const {
      setCheckoutPaymentChoice,
      toCheckoutSessionError,
      resolveExpectedChargeCents,
      getPaymentChoice,
      formatPublicSplitOffer
    } = require('../services/splitPaymentChoiceService');

    await assertPublicCheckoutSessionAccess(req, checkoutId);
    const session = await loadSessionOrThrow(checkoutId);
    assertSessionUsable(session);
    try {
      await setCheckoutPaymentChoice({
        session,
        choice: req.body?.paymentChoice ?? req.body?.choice ?? 'full',
        splitOfferSnapshotHash: req.body?.splitOfferSnapshotHash || null,
        consent: req.body?.futureChargeConsent || null,
        expectedSessionVersion: req.body?.expectedSessionVersion ?? req.body?.sessionVersion ?? null,
        save: true
      });
    } catch (err) {
      throw toCheckoutSessionError(err);
    }
    const refreshed = await loadSessionOrThrow(checkoutId);
    return res.json({
      success: true,
      checkoutId,
      paymentChoice: getPaymentChoice(refreshed),
      chargeAmountCents: resolveExpectedChargeCents(refreshed),
      fullCardObligationCents: Number(refreshed.stripeAmountCents) || 0,
      sessionVersion: refreshed.sessionVersion,
      splitPaymentOffer: formatPublicSplitOffer(refreshed)
    });
  } catch (err) {
    if (isCheckoutSessionError(err)) {
      return sendCheckoutSessionError(res, err);
    }
    console.error('Set payment choice error:', err);
    return res.status(500).json({
      success: false,
      message: process.env.NODE_ENV === 'development' ? err.message : 'Payment choice update failed'
    });
  }
});

// POST /api/bookings/checkout-sessions/:checkoutId/recovery-token
// B1 compatibility: upgrade a pre-B1 session that has no recoveryTokenHash by
// requiring proof of its canonical PaymentIntent id. Unknown/mismatch/already-
// claimed sessions return the same uniform not-found response.
router.post('/checkout-sessions/:checkoutId/recovery-token', paymentIntentLimiter, async (req, res) => {
  try {
    const checkoutId = normalizeCheckoutId(req.params.checkoutId);
    const paymentIntentId =
      typeof req.body?.paymentIntentId === 'string' && req.body.paymentIntentId.trim()
        ? req.body.paymentIntentId.trim()
        : '';
    if (!checkoutId || !isValidCheckoutId(checkoutId) || !paymentIntentId) {
      throw new CheckoutSessionError(
        CHECKOUT_SESSION_ERROR_CODES.CHECKOUT_SESSION_NOT_FOUND,
        'Checkout session not found'
      );
    }
    const claimed = await claimLegacyCheckoutRecoveryToken({ checkoutId, paymentIntentId });
    if (!claimed) {
      throw new CheckoutSessionError(
        CHECKOUT_SESSION_ERROR_CODES.CHECKOUT_SESSION_NOT_FOUND,
        'Checkout session not found'
      );
    }
    return res.json({
      success: true,
      checkoutId: claimed.checkoutId,
      recoveryToken: claimed.recoveryToken
    });
  } catch (err) {
    if (isCheckoutSessionError(err)) {
      return sendCheckoutSessionError(res, err);
    }
    console.error('Claim legacy checkout recovery token error:', {
      code: err?.code || null,
      message: err?.message ? String(err.message).slice(0, 200) : null
    });
    return res.status(500).json({
      success: false,
      message: 'Checkout recovery unavailable'
    });
  }
});

// GET /api/bookings/checkout-sessions/:checkoutId/status — Batch 9 public recovery status (read-only)
router.get('/checkout-sessions/:checkoutId/status', checkoutRecoveryLimiter, async (req, res) => {
  const {
    getPublicCheckoutRecoveryStatus,
    CheckoutRecoveryStatusError
  } = require('../services/checkout/checkoutRecoveryStatusService');

  try {
    const checkoutId = normalizeCheckoutId(req.params.checkoutId);
    if (!checkoutId || !isValidCheckoutId(checkoutId)) {
      throw new CheckoutSessionError(
        CHECKOUT_SESSION_ERROR_CODES.CHECKOUT_SESSION_NOT_FOUND,
        'Checkout session not found'
      );
    }

    // B1: explicit recovery capability token; never rely on checkoutId knowledge alone.
    await assertPublicCheckoutSessionAccess(req, checkoutId);
    const status = await getPublicCheckoutRecoveryStatus(checkoutId, {
      recoveryToken: getRecoveryTokenFromRequest(req)
    });
    return res.json({
      success: true,
      ...status
    });
  } catch (err) {
    if (isCheckoutSessionError(err)) {
      return sendCheckoutSessionError(res, err);
    }
    if (err instanceof CheckoutRecoveryStatusError) {
      return res.status(err.httpStatus).json({
        success: false,
        code: err.code,
        message: err.message
      });
    }
    console.error('Get checkout recovery status error:', err);
    return res.status(500).json({
      success: false,
      message: 'Checkout status lookup failed'
    });
  }
});

// PUT /api/bookings/checkout-sessions/:checkoutId/finalize-intent — Batch 2 persist finalizeIntent
router.put('/checkout-sessions/:checkoutId/finalize-intent', paymentIntentLimiter, async (req, res) => {
  attachPaymentFlowMonitor(res, FINALIZE_INTENT_ROUTE);
  try {
    const checkoutId = normalizeCheckoutId(req.params.checkoutId);
    if (!checkoutId || !isValidCheckoutId(checkoutId)) {
      throw new CheckoutSessionError(
        CHECKOUT_SESSION_ERROR_CODES.CHECKOUT_SESSION_NOT_FOUND,
        'Checkout session not found'
      );
    }

    // Preserve the deploy-flag guard/monitor contract without touching the
    // database or disclosing session existence when persistence is disabled.
    const { isFinalizeIntentPersistEnabled } = require('../services/checkout/finalizeIntentService');
    if (isFinalizeIntentPersistEnabled()) {
      await assertPublicCheckoutSessionAccess(req, checkoutId);
    }
    const outcome = await handlePersistFinalizeIntent(req, stripe);
    return res.status(outcome.status).json(outcome.body);
  } catch (err) {
    if (isCheckoutSessionError(err)) {
      return sendCheckoutSessionError(res, err);
    }
    console.error('Persist finalize intent error:', {
      checkoutId: normalizeCheckoutId(req.params.checkoutId) || null,
      code: err?.code || null,
      message: err?.message ? String(err.message).slice(0, 200) : null
    });
    return res.status(500).json({
      success: false,
      message: process.env.NODE_ENV === 'development' ? err.message : 'Finalize intent persistence failed'
    });
  }
});

// POST /api/bookings/create-payment-intent - Create Stripe PaymentIntent for cabin booking
router.post('/create-payment-intent', paymentIntentLimiter, bookingQuoteBodyValidators, async (req, res) => {
  attachPaymentFlowMonitor(res, BOOKING_PAYMENT_INTENT_ROUTE);
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      const {
        mintPaymentPrepCorrelationId,
        logPaymentPreparationFailure
      } = require('../services/checkout/paymentPreparationObservability');
      const correlationId = mintPaymentPrepCorrelationId();
      const first = errors.array()[0] || {};
      logPaymentPreparationFailure({
        correlationId,
        checkoutId: normalizeCheckoutId(req.body?.checkoutId) || null,
        httpStatus: 400,
        code: 'PAYMENT_PREP_VALIDATION_FAILED',
        stage: 'express_validator',
        retryable: false
      });
      return res.status(400).json({
        success: false,
        code: 'PAYMENT_PREP_VALIDATION_FAILED',
        message: 'Please check your booking details and try again.',
        details: {
          correlationId,
          field: first.path || first.param || null,
          checkoutId: normalizeCheckoutId(req.body?.checkoutId) || null
        },
        errors: errors.array()
      });
    }

    const { cabinId, cabinTypeId, experienceKeys = [] } = req.body;
    const attribution = sanitizeAttribution(req.body.attribution);
    const checkoutId = normalizeCheckoutId(req.body.checkoutId);
    const voucherCode = typeof req.body.voucherCode === 'string' ? req.body.voucherCode : null;
    if (checkoutId && !isValidCheckoutId(checkoutId)) {
      return res.status(400).json({
        success: false,
        message: 'checkoutId is invalid',
        error: { code: 'INVALID_CHECKOUT_ID' }
      });
    }

    const useV2PaymentPreparation =
      await shouldUseCheckoutSessionV2ForPaymentPreparation(checkoutId);
    if (!useV2PaymentPreparation) {
      return res.status(503).json({
        success: false,
        code: 'CHECKOUT_SESSION_V2_REQUIRED',
        message: 'Secure checkout payment preparation is temporarily unavailable.'
      });
    }

    if (useV2PaymentPreparation) {
      try {
        const outcome = await handleCreatePaymentIntentV2(req, stripe);
        if (!outcome.ok) {
          return res.status(outcome.status).json(outcome.body);
        }
        return res.status(outcome.status).json(outcome.body);
      } catch (err) {
        if (isCheckoutSessionError(err)) {
          return sendCheckoutSessionError(res, err);
        }
        const failedCheckoutId =
          err?.details?.checkoutId ||
          err?.checkoutId ||
          null;
        if (failedCheckoutId) {
          const issuedRecoveryToken =
            typeof err?.details?.recoveryToken === 'string' ? err.details.recoveryToken : null;
          return res.status(500).json({
            success: false,
            code: 'PAYMENT_PREPARATION_FAILED',
            message: process.env.NODE_ENV === 'development' ? err.message : 'Payment setup failed',
            details: {
              checkoutId: String(failedCheckoutId),
              ...(issuedRecoveryToken ? { recoveryToken: issuedRecoveryToken } : {})
            }
          });
        }
        throw err;
      }
    }

    if (voucherCode && !checkoutId) {
      return res.status(400).json({
        success: false,
        message: 'checkoutId is required when voucherCode is used',
        error: { code: 'CHECKOUT_ID_REQUIRED' }
      });
    }

    const result = await bookingQuoteService.buildPublicBookingQuote(req.body);
    if (!result.ok) {
      return res.status(result.status).json({
        success: false,
        message: result.message,
        ...(result.code ? { code: result.code } : {}),
        errors: result.errors
      });
    }

    const {
      totalPrice,
      subtotalPrice,
      discountAmount,
      entityType,
      checkInDate,
      checkOutDate,
      appliedPromoCode
    } = result;

    if (totalPrice < 0.5) {
      return res.status(400).json({
        success: false,
        message: 'Invalid price'
      });
    }

    const currency = (process.env.STRIPE_CURRENCY || 'eur').toLowerCase();
    const amountCents = Math.round(totalPrice * 100);
    const subtotalCents = Math.round(subtotalPrice * 100);
    const discountAmountCents = Math.round(discountAmount * 100);
    let voucherAppliedCents = 0;
    let stripeAmountCents = amountCents;
    let fullVoucherCoverage = false;
    let redemptionId = null;
    let giftVoucherId = null;
    let reservationKey = null;
    let replacedStalePaymentIntent = null;

    if (voucherCode) {
      const holdExpiry = new Date(Date.now() + 30 * 60 * 1000);
      const reservation = await reserveVoucherForCheckout({
        voucherCode,
        checkoutId,
        totalValueCents: amountCents,
        redemptionExpiresAt: holdExpiry,
        actor: 'guest'
      });
      voucherAppliedCents = reservation.voucherAppliedCents;
      stripeAmountCents = reservation.remainingDueCents;
      fullVoucherCoverage = reservation.fullVoucherCoverage;
      redemptionId = reservation.redemptionId;
      giftVoucherId = reservation.giftVoucherId;
      reservationKey = reservation.reservationKey;
      if (reservation.paymentIntentId) {
        const existingPi = await stripe.paymentIntents.retrieve(reservation.paymentIntentId);
        const quoteForPiMatch = {
          subtotalPrice,
          discountAmount,
          totalPrice,
          appliedPromoCode
        };
        const piMatch = bookingQuoteService.paymentIntentMatchesVoucherCheckout(existingPi, {
          quote: quoteForPiMatch,
          stripeAmountCents,
          voucherAppliedCents,
          redemptionId
        });
        if (piMatch.ok) {
          const replayStripeCents = Number(existingPi.amount);
          return res.json({
            success: true,
            idempotentReplay: true,
            clientSecret: existingPi.client_secret,
            paymentIntentId: existingPi.id,
            redemptionId,
            fullVoucherCoverage,
            voucherAppliedCents,
            stripeAmountCents: replayStripeCents,
            subtotalCents,
            discountAmountCents,
            totalValueCents: amountCents
          });
        }
        replacedStalePaymentIntent = {
          id: String(existingPi.id),
          amountCents: Number(existingPi.amount)
        };
        await tryCancelStalePaymentIntent(existingPi.id, existingPi);
      }
      if (fullVoucherCoverage) {
        return res.json({
          success: true,
          fullVoucherCoverage: true,
          redemptionId,
          voucherAppliedCents,
          stripeAmountCents: 0,
          subtotalCents,
          discountAmountCents,
          totalValueCents: amountCents
        });
      }
    }

    if (!stripe) {
      return res.status(503).json({
        success: false,
        message: 'Payment is not configured'
      });
    }

    let paymentIntent;
    try {
      paymentIntent = await stripe.paymentIntents.create({
        amount: stripeAmountCents,
        currency,
        automatic_payment_methods: { enabled: true },
        metadata: buildBookingPaymentIntentMetadata({
          entityType,
          cabinId,
          cabinTypeId,
          checkInDate,
          checkOutDate,
          stripeAmountCents,
          experienceKeys,
          transportMethod: req.body.transportMethod,
          romanticSetup: req.body.romanticSetup,
          appliedPromoCode,
          subtotalCents,
          discountAmountCents,
          amountCents,
          voucherAppliedCents,
          checkoutId,
          redemptionId,
          giftVoucherId,
          reservationKey,
          attribution
        })
      });
      if (replacedStalePaymentIntent) {
        console.info(JSON.stringify({
          source: 'booking-payment-intent',
          phase: 'stale_voucher_payment_intent_replaced',
          oldPaymentIntentId: replacedStalePaymentIntent.id,
          newPaymentIntentId: String(paymentIntent.id),
          oldAmountCents: replacedStalePaymentIntent.amountCents,
          newAmountCents: Number(paymentIntent.amount),
          promoCode: appliedPromoCode || null,
          redemptionId: redemptionId || null
        }));
      }
    } catch (piErr) {
      if (redemptionId) {
        try {
          await releaseVoucherReservation({
            redemptionId,
            reason: 'payment_intent_create_failed',
            actor: 'system',
            note: 'release voucher after payment intent initialization failure'
          });
        } catch (releaseErr) {
          console.error('[booking-voucher] failed to release voucher after PI create failure', {
            redemptionId,
            error: releaseErr.message
          });
        }
      }
      throw piErr;
    }

    if (redemptionId) {
      await attachPaymentIntentToReservation({ redemptionId, paymentIntentId: paymentIntent.id });
    }

    const piAmountCents = Number(paymentIntent.amount);
    const responseStripeCents = Number.isFinite(piAmountCents) ? piAmountCents : stripeAmountCents;
    return res.json({
      success: true,
      clientSecret: paymentIntent.client_secret,
      paymentIntentId: paymentIntent.id,
      redemptionId,
      fullVoucherCoverage: false,
      voucherAppliedCents,
      stripeAmountCents: responseStripeCents,
      subtotalCents,
      discountAmountCents,
      totalValueCents: amountCents
    });
  } catch (err) {
    if (err?.code === 'CHECKOUT_ID_CONFLICT') {
      return res.status(409).json({ success: false, message: err.message, error: { code: err.code } });
    }
    if (isGuestSafeVoucherFailureCode(err?.code)) {
      console.warn('[booking-voucher] create-payment-intent voucher validation failed', {
        internalCode: err.code,
        checkoutId: normalizeCheckoutId(req.body?.checkoutId)
      });
      return res.status(400).json({ success: false, message: PUBLIC_VOUCHER_ERROR_MESSAGE });
    }
    console.error('Create payment intent error:', err);
    return res.status(500).json({
      success: false,
      message: process.env.NODE_ENV === 'development' ? err.message : 'Payment setup failed'
    });
  }
});

// POST /api/bookings - Create a new booking
// Supports both legacy single-cabin bookings (cabinId) and multi-unit cabin type bookings (cabinTypeId)
router.post('/', bookingCreateLimiter, [
  body('cabinId').optional().isMongoId().withMessage('Valid cabin ID is required if provided'),
  body('cabinTypeId').optional().isMongoId().withMessage('Valid cabin type ID is required if provided'),
  body('unitId').optional().isMongoId().withMessage('Valid unit ID is required if provided'),
  body('checkIn').isISO8601().withMessage('Valid check-in date is required'),
  body('checkOut').isISO8601().withMessage('Valid check-out date is required'),
  body('adults').isInt({ min: 1, max: 10 }).withMessage('Adults must be between 1 and 10'),
  body('children').optional().isInt({ min: 0, max: 10 }).withMessage('Children must be between 0 and 10'),
  body('guestInfo.firstName').trim().isLength({ min: 1, max: 50 }).withMessage('First name is required (max 50 characters)'),
  body('guestInfo.lastName').trim().isLength({ min: 1, max: 50 }).withMessage('Last name is required (max 50 characters)'),
  body('guestInfo.email').isEmail().normalizeEmail().withMessage('Valid email is required'),
  body('guestInfo.phone').trim().isLength({ min: 1 }).withMessage('Phone number is required'),
  body('legalAcceptance').isObject().withMessage('legalAcceptance is required'),
  body('legalAcceptance.acceptedTermsAndCancellation')
    .custom((value) => value === true)
    .withMessage('Terms and cancellation acceptance is required'),
  body('legalAcceptance.acceptedActivityRisk')
    .custom((value) => value === true)
    .withMessage('Activity risk acceptance is required'),
  body('legalAcceptance.termsVersion')
    .equals(LEGAL_ACCEPTANCE_TERMS_VERSION)
    .withMessage('Invalid terms version'),
  body('legalAcceptance.activityRiskVersion')
    .equals(LEGAL_ACCEPTANCE_ACTIVITY_RISK_VERSION)
    .withMessage('Invalid activity risk version'),
  body('legalAcceptance.checkbox1TextSnapshot')
    .custom((value) => isApprovedCheckbox1TextSnapshot(value))
    .withMessage('Invalid checkbox 1 text'),
  body('legalAcceptance.checkbox2TextSnapshot')
    .equals(LEGAL_ACCEPTANCE_CHECKBOX_2_TEXT)
    .withMessage('Invalid checkbox 2 text'),
  body('legalAcceptance.locale').optional().isString().isLength({ max: 50 }).withMessage('locale is too long'),
  body('specialRequests').optional().isLength({ max: 500 }).withMessage('Special requests cannot exceed 500 characters'),
  body('promoCode').optional().isString().isLength({ max: 40 }).withMessage('promoCode is too long'),
  body('checkoutId').optional().isString().isLength({ min: 8, max: 128 }).withMessage('checkoutId is invalid'),
  body('voucherCode').optional().isString().isLength({ max: 64 }).withMessage('voucherCode is too long'),
  body('voucherRedemptionId').optional().isMongoId().withMessage('voucherRedemptionId is invalid'),
  body('funnelSessionKey').optional().isString().isLength({ max: 120 }),
  body('funnelVisitorKey').optional().isString().isLength({ max: 120 })
], async (req, res) => {
  let stripePaymentVerified = false;
  let verifiedPaymentIntent = null;
  let checkInDate = null;
  let checkOutDate = null;
  let bookingAttemptContext = null;
  let sanitizedAttribution = null;
  let paymentIntentIdForReview = null;
  let voucherReservationContext = null;
  let useCheckoutSessionV2Finalize = false;

  const handlePaidBookingFailure = async ({
    issueType,
    errorCode,
    errorSummary,
    finalizationStage = null,
    bookingId = null,
    sourceError = null
  }) => {
    if (!stripePaymentVerified || !paymentIntentIdForReview) return false;
    const stage =
      finalizationStage ||
      sourceError?.finalizationStage ||
      (sourceError ? mapV2FinalizeErrorToStage(sourceError) : PAID_BOOKING_FINALIZATION_STAGES.UNKNOWN);
    const checkoutIdForIssue =
      (typeof req.body?.checkoutId === 'string' && req.body.checkoutId.trim()) ||
      bookingAttemptContext?.checkoutId ||
      null;
    // Worker may already have recorded exact cause — do not double-count occurrenceCount.
    if (!sourceError?.observabilityRecorded) {
      await recordPaidBookingResolutionIssueSafe({
        issueType,
        errorCode,
        errorSummary,
        paymentIntentId: paymentIntentIdForReview,
        paymentIntent: verifiedPaymentIntent,
        bookingAttempt: bookingAttemptContext,
        attribution: sanitizedAttribution,
        checkoutId: checkoutIdForIssue,
        finalizationStage: stage,
        failureSource: 'booking_route',
        stripePaymentVerified: true,
        bookingId
      });
    }
    const responsePayload = bookingNeedsReviewGuestResponse(paymentIntentIdForReview);
    res.status(409).json(responsePayload);
    return true;
  };

  const buildVoucherEvidence = ({
    subtotalCents = 0,
    discountAmountCents = 0,
    giftVoucherAppliedCents = 0,
    stripePaidAmountCents = 0,
    totalValueCents = 0
  } = {}) => ({
    checkoutId: voucherReservationContext?.checkoutId || null,
    paymentIntentId: paymentIntentIdForReview || null,
    redemptionId: voucherReservationContext?.redemptionId || null,
    giftVoucherId: voucherReservationContext?.giftVoucherId || null,
    subtotalCents,
    discountAmountCents,
    giftVoucherAppliedCents,
    stripePaidAmountCents,
    totalValueCents
  });

  const tryReleaseVoucherOnFailure = async ({ reason, note, paidCard = false, evidence = {} }) => {
    if (!voucherReservationContext?.redemptionId || voucherReservationContext?.confirmed) return { attempted: false };
    try {
      await releaseVoucherReservation({
        redemptionId: voucherReservationContext.redemptionId,
        reason,
        actor: 'system',
        note
      });
      voucherReservationContext.released = true;
      return { attempted: true, released: true };
    } catch (releaseErr) {
      const category = paidCard ? 'payment_finalization_failure' : 'gift_voucher_reservation_release_failed';
      await openManualReviewItem({
        category,
        severity: 'high',
        entityType: 'GiftVoucherRedemption',
        entityId: String(voucherReservationContext.redemptionId),
        title: 'Voucher reservation release failed after booking failure',
        details: note,
        provenance: {
          source: 'booking_route',
          sourceReference: voucherReservationContext.checkoutId || null
        },
        evidence: {
          ...buildVoucherEvidence(evidence),
          error: releaseErr.message
        }
      });
      return { attempted: true, released: false, error: releaseErr };
    }
  };

  /**
   * P1 B1 authoritative V2 finalization.
   * Runs BEFORE any legacy entity lookup, availability decision, or legacy quote
   * recomputation. finalizePaidCheckout verifies the canonical PaymentIntent
   * against the persisted quoteSnapshot/finalizeIntent and builds the Booking
   * solely from that stored commercial snapshot.
   */
  const executeV2BookingFinalize = async ({
    checkoutId,
    cabinId,
    cabinTypeId,
    guestInfo,
    legalAcceptance,
    specialRequests,
    checkInDate,
    checkOutDate,
    adults,
    children,
    paymentIntentId,
    attribution,
    metaClientContext
  }) => {
    paymentIntentIdForReview = paymentIntentId ? String(paymentIntentId).trim() : null;
    sanitizedAttribution = attribution;
    bookingAttemptContext = {
      entityType: cabinId ? 'cabin' : 'cabinType',
      cabinId: cabinId || null,
      cabinTypeId: cabinTypeId || null,
      checkInDate,
      checkOutDate,
      adults: parseInt(adults, 10),
      children: parseInt(children ?? 0, 10),
      guestInfo,
      promoCode: null
    };

    const finalizeWorkDependencies = {
      ...createDefaultDependencies(),
      stripe,
      recordPaidBookingResolutionIssue: (params) =>
        recordPaidBookingResolutionIssueSafe({
          ...params,
          paymentIntentId: params.paymentIntentId || paymentIntentIdForReview,
          paymentIntent: verifiedPaymentIntent,
          bookingAttempt: params.bookingAttempt || bookingAttemptContext,
          attribution: sanitizedAttribution,
          checkoutId: params.checkoutId || checkoutId,
          finalizationStage: params.finalizationStage || PAID_BOOKING_FINALIZATION_STAGES.UNKNOWN,
          failureSource: 'booking_finalize_frontend',
          stripePaymentVerified: true
        }),
      openManualReviewItem
    };

    const scheduleV2PostFinalizeWork = async ({ booking, orchResult, idempotentReplay }) => {
      if (idempotentReplay) return;
      let entityForEmail = null;
      try {
        entityForEmail = cabinId
          ? await Cabin.findById(cabinId)
          : cabinTypeId
            ? await CabinType.findById(cabinTypeId)
            : null;
      } catch (entityErr) {
        console.error(JSON.stringify({
          source: 'booking-email',
          phase: 'resolve_entity_for_email',
          bookingId: String(booking._id),
          error: entityErr?.message || String(entityErr)
        }));
      }
      const initialStatus = booking.status;
      let runSecondarySideEffects = false;

      if (featureFlags.isFinalizeSideEffectsEnabled()) {
        runSecondarySideEffects = true;
        void (async () => {
          try {
            await runCheckoutFinalizeSideEffects({
              booking,
              session: orchResult.session || null,
              source: 'frontend',
              adoptedExisting: orchResult.adoptedExisting === true,
              sendConfirmation: true,
              workerId: `frontend#${process.pid}`,
              entity: entityForEmail,
              now: new Date()
            });
            const internalOutcome =
              await bookingLifecycleEmailService.sendInternalNewBookingNotification({
                booking,
                entity: entityForEmail,
                lifecycleSource: 'automatic'
              });
            if (!internalOutcome.success) {
              console.error('[booking-email] Internal notification not sent:', {
                bookingId: String(booking._id),
                method: internalOutcome.sendResult?.method,
                error: internalOutcome.sendResult?.error
              });
            }
            await sendLegalAcceptanceConfirmationWithRetry(booking);
          } catch (emailError) {
            console.error('[booking-email] Async delivery error (side-effects path):', emailError);
          }
        })();
        void (async () => {
          try {
            const { syncGuestContactPreferencesForBooking } = require('../services/messaging/guestContactPreferenceSync');
            await syncGuestContactPreferencesForBooking(booking);
          } catch (err) {
            console.error(JSON.stringify({
              source: 'guestContactPreferenceSync',
              phase: 'booking_create',
              bookingId: String(booking._id),
              error: err?.message || String(err)
            }));
          }
        })();
      } else {
        const claimResult = await claimBookingConfirmationSideEffectsOnceImpl({
          bookingId: booking._id,
          checkoutSessionId: booking.checkoutSessionId || orchResult.session?._id || null,
          now: new Date()
        });
        if (claimResult.claimed) {
          runSecondarySideEffects = true;
          void (async () => {
            try {
              const guestTemplateKey =
                initialStatus === 'confirmed'
                  ? bookingLifecycleEmailService.TEMPLATE_KEYS.BOOKING_CONFIRMED
                  : bookingLifecycleEmailService.TEMPLATE_KEYS.BOOKING_RECEIVED;
              const guestOutcome = await bookingLifecycleEmailService.sendBookingLifecycleEmail({
                booking,
                templateKey: guestTemplateKey,
                overrideRecipient: null,
                lifecycleSource: 'automatic',
                actorContext: null,
                entity: entityForEmail
              });
              if (!guestOutcome.success) {
                console.error(
                  initialStatus === 'confirmed'
                    ? '[booking-email] Guest booking_confirmed not sent:'
                    : '[booking-email] Guest booking_received not sent:',
                  {
                    bookingId: String(booking._id),
                    method: guestOutcome.sendResult?.method,
                    error: guestOutcome.sendResult?.error
                  }
                );
              }
              const internalOutcome =
                await bookingLifecycleEmailService.sendInternalNewBookingNotification({
                  booking,
                  entity: entityForEmail,
                  lifecycleSource: 'automatic'
                });
              if (!internalOutcome.success) {
                console.error('[booking-email] Internal notification not sent:', {
                  bookingId: String(booking._id),
                  method: internalOutcome.sendResult?.method,
                  error: internalOutcome.sendResult?.error
                });
              }
              await sendLegalAcceptanceConfirmationWithRetry(booking);
            } catch (emailError) {
              console.error('[booking-email] Async delivery error:', emailError);
            }
          })();
          void (async () => {
            try {
              const { syncGuestContactPreferencesForBooking } = require('../services/messaging/guestContactPreferenceSync');
              await syncGuestContactPreferencesForBooking(booking);
            } catch (err) {
              console.error(JSON.stringify({
                source: 'guestContactPreferenceSync',
                phase: 'booking_create',
                bookingId: String(booking._id),
                error: err?.message || String(err)
              }));
            }
          })();
        }
      }

      if (!runSecondarySideEffects) return;
      if (initialStatus === 'confirmed') {
        void processMetaPurchaseAfterConfirm(String(booking._id), req).catch((err) => {
          console.error('[meta-purchase] Post-confirm CAPI error:', err);
        });
      }
      void (async () => {
        try {
          const { notifyBookingCreated } = require('../services/messaging/messageOrchestrator');
          await notifyBookingCreated({ bookingId: booking._id });
        } catch (err) {
          console.error(JSON.stringify({
            source: 'message-orchestrator',
            phase: 'booking_create_hook_error',
            bookingId: String(booking._id),
            error: err?.message || String(err)
          }));
        }
      })();
      void (async () => {
        try {
          const { notifyOpsPushBookingCreated } = require('../services/ops/push/opsPushEventNotifications');
          await notifyOpsPushBookingCreated({ bookingId: booking._id });
        } catch (err) {
          console.error(JSON.stringify({
            source: 'ops-push',
            phase: 'booking_create_hook_error',
            bookingId: String(booking._id),
            error: err?.message || String(err)
          }));
        }
      })();
      void (async () => {
        try {
          const { scheduleOpsPushForBooking } = require('../services/ops/push/opsPushScheduleOrchestrator');
          await scheduleOpsPushForBooking({ bookingId: booking._id });
        } catch (err) {
          console.error(JSON.stringify({
            source: 'ops-push-scheduler',
            phase: 'booking_create_schedule_error',
            bookingId: String(booking._id),
            error: err?.message || String(err)
          }));
        }
      })();
      scheduleBookingFunnelConversion(booking, req, { idempotentReplay: false });
    };

    try {
      const orchResult = await finalizePaidCheckout({
        checkoutId,
        paymentIntentId: paymentIntentIdForReview,
        source: 'frontend',
        confirmBody: {
          guestInfo,
          legalAcceptance,
          specialRequests,
          cabinId: cabinId || null,
          cabinTypeId: cabinTypeId || null,
          checkIn: checkInDate,
          checkOut: checkOutDate,
          adults: parseInt(adults, 10),
          children: parseInt(children ?? 0, 10),
          tripType: req.body.tripType,
          transportMethod: req.body.transportMethod,
          romanticSetup: req.body.romanticSetup,
          customTripType: req.body.customTripType,
          totalPrice: req.body.totalPrice,
          subtotalPrice: req.body.subtotalPrice,
          discountAmount: req.body.discountAmount,
          currency: req.body.currency,
          ratePlan: req.body.ratePlan,
          attribution,
          metaClientContext
        },
        dependencies: finalizeWorkDependencies
      });

      const httpMap = mapFinalizeOrchestrationResultToHttp(orchResult);
      let booking =
        orchResult.booking ||
        (orchResult.bookingId ? await Booking.findById(orchResult.bookingId) : null);
      if (!booking) {
        return res.status(500).json({
          success: false,
          message: 'Booking not found after checkout finalization'
        });
      }

      if (cabinId) {
        await booking.populate(
          'cabinId',
          'name description imageUrl location meetingPoint packingList arrivalGuideUrl safetyNotes emergencyContact arrivalWindowDefault transportCutoffs'
        );
      } else if (cabinTypeId) {
        await booking.populate(
          'cabinTypeId',
          'name description imageUrl location meetingPoint packingList arrivalGuideUrl safetyNotes emergencyContact arrivalWindowDefault transportCutoffs'
        );
        await booking.populate('unitId', 'unitNumber displayName');
      }

      const idempotentReplay = httpMap.idempotentReplay === true;
      res.status(httpMap.statusCode).json(
        buildCreateBookingSuccessPayload({
          booking,
          checkInDate,
          checkOutDate,
          totalPrice: booking.totalPrice,
          idempotentReplay
        })
      );

      void scheduleV2PostFinalizeWork({ booking, orchResult, idempotentReplay }).catch((scheduleErr) => {
        console.error(JSON.stringify({
          source: 'booking-email',
          phase: 'v2_post_finalize_schedule_error',
          bookingId: String(booking._id),
          error: scheduleErr?.message || String(scheduleErr)
        }));
      });
      return;
    } catch (v2Err) {
      if (isFinalizeReplayError(v2Err)) {
        const replay = getFinalizeReplayFromError(v2Err);
        const replayBooking = replay?.bookingId
          ? await Booking.findById(replay.bookingId)
          : null;
        if (!replayBooking) {
          return res.status(500).json({
            success: false,
            message: 'Booking not found for checkout replay'
          });
        }
        if (cabinId) {
          await replayBooking.populate(
            'cabinId',
            'name description imageUrl location meetingPoint packingList arrivalGuideUrl safetyNotes emergencyContact arrivalWindowDefault transportCutoffs'
          );
        } else if (cabinTypeId) {
          await replayBooking.populate(
            'cabinTypeId',
            'name description imageUrl location meetingPoint packingList arrivalGuideUrl safetyNotes emergencyContact arrivalWindowDefault transportCutoffs'
          );
          await replayBooking.populate('unitId', 'unitNumber displayName');
        }
        return res.status(200).json(
          buildCreateBookingSuccessPayload({
            booking: replayBooking,
            checkInDate,
            checkOutDate,
            totalPrice: replayBooking.totalPrice,
            idempotentReplay: true
          })
        );
      }

      if (v2Err?.paymentNotCaptured) {
        return res.status(409).json({
          success: false,
          code: v2Err.ambiguousPayment ? 'PAYMENT_PROCESSING' : 'PAYMENT_NOT_CAPTURED',
          message: v2Err.ambiguousPayment
            ? 'We are still confirming your payment. Please do not pay again; we will show the status here.'
            : 'Your payment was not captured. No completed charge was recorded for this attempt.',
          checkoutId,
          canRetryPayment: false
        });
      }

      const permanentPaidReview =
        paymentIntentIdForReview &&
        (v2Err?.needsReview === true ||
          v2Err?.requiresManualReview === true ||
          v2Err?.details?.permanent === true);

      if (permanentPaidReview) {
        const errorCode =
          v2Err?.details?.verificationErrorCode ||
          v2Err?.errorCode ||
          v2Err?.code ||
          'PAID_FINALIZE_REVIEW_REQUIRED';
        const stage = mapV2FinalizeErrorToStage(v2Err);
        try {
          const currentSession = await CheckoutSession.findOne({ checkoutId })
            .select('finalizeStatus')
            .lean();
          if (currentSession && currentSession.finalizeStatus !== 'finalized') {
            await markFinalizeNeedsReview({
              checkoutId,
              reason: errorCode,
              details: v2Err?.details || { message: v2Err?.message || null }
            });
          }
        } catch (markErr) {
          console.error('[booking-v2] markFinalizeNeedsReview failed', {
            checkoutId,
            errorCode,
            error: markErr?.message || String(markErr)
          });
        }
        if (!v2Err.observabilityRecorded) {
          await recordPaidBookingResolutionIssueSafe({
            issueType:
              errorCode === 'AMOUNT_MISMATCH' ||
              errorCode === 'CURRENCY_MISMATCH' ||
              errorCode === 'DATE_MISMATCH' ||
              errorCode === 'ENTITY_MISMATCH' ||
              errorCode === 'QUOTE_SNAPSHOT_HASH_MISMATCH' ||
              errorCode === 'FINALIZE_INTENT_HASH_MISMATCH' ||
              errorCode === 'SUPERSEDED_PAYMENT_INTENT' ||
              errorCode === 'NONCANONICAL_PAYMENT_INTENT' ||
              errorCode === 'DUPLICATE_STAY_CONFLICT' ||
              errorCode === 'CONFIRM_BODY_MISMATCH'
                ? 'paid_booking_conflict'
                : 'paid_booking_unknown_failure',
            errorCode,
            errorSummary: summarizeError(v2Err),
            paymentIntentId: paymentIntentIdForReview,
            paymentIntent: verifiedPaymentIntent,
            bookingAttempt: bookingAttemptContext,
            attribution: sanitizedAttribution,
            checkoutId,
            finalizationStage: stage,
            failureSource: 'booking_route',
            stripePaymentVerified: true
          });
        }
        return res.status(409).json(bookingNeedsReviewGuestResponse(paymentIntentIdForReview));
      }

      if (isCheckoutSessionError(v2Err)) {
        return sendCheckoutSessionError(res, v2Err);
      }
      if (v2Err?.code === 'CHECKOUT_ID_CONFLICT' || v2Err?.code === 'PAYMENT_INTENT_ALREADY_USED') {
        return res.status(409).json({
          success: false,
          message: v2Err.message,
          error: { code: v2Err.code },
          ...(v2Err.bookingId ? { bookingId: String(v2Err.bookingId) } : {})
        });
      }
      if (v2Err?.guestPayload) {
        return res.status(409).json(v2Err.guestPayload);
      }
      throw v2Err;
    }
  };

  try {
    // Check for validation errors
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({
        success: false,
        message: 'Validation failed',
        errors: errors.array()
      });
    }

    const { cabinId, cabinTypeId, unitId, checkIn, checkOut, adults, children = 0, guestInfo, specialRequests, paymentIntentId, legalAcceptance } = req.body;
    const voucherRedemptionIdInput = req.body.voucherRedemptionId ? String(req.body.voucherRedemptionId) : null;
    const checkoutId = normalizeCheckoutId(req.body.checkoutId);

    // Validate: must have either cabinId OR cabinTypeId, not both
    if (!cabinId && !cabinTypeId) {
      return res.status(400).json({
        success: false,
        message: 'Either cabinId or cabinTypeId is required'
      });
    }

    if (cabinId && cabinTypeId) {
      return res.status(400).json({
        success: false,
        message: 'Cannot specify both cabinId and cabinTypeId'
      });
    }

    try {
      const n = normalizeGuestStayRange(checkIn, checkOut);
      checkInDate = n.startDate;
      checkOutDate = n.endDate;
    } catch (e) {
      return res.status(400).json({
        success: false,
        message: 'Please provide a valid stay range (check-out must be after check-in)'
      });
    }

    if (checkInDate < normalizeDateToSofiaDayStart(new Date())) {
      return res.status(400).json({
        success: false,
        message: 'Check-in date cannot be in the past'
      });
    }

    // B1: V2 finalization must not run legacy pricing or PI verification.
    // Branch here, before any Cabin/CabinType lookup or legacy quote compute.
    if (checkoutId && isValidCheckoutId(checkoutId)) {
      const isV2FinalizeRequest = await shouldUseCheckoutSessionV2(checkoutId);
      if (isV2FinalizeRequest) {
        try {
          await assertPublicCheckoutSessionAccess(req, checkoutId, {
            legacyPaymentIntentId: paymentIntentId
          });
        } catch (accessErr) {
          if (isCheckoutSessionError(accessErr)) return sendCheckoutSessionError(res, accessErr);
          throw accessErr;
        }
        return await executeV2BookingFinalize({
          checkoutId,
          cabinId,
          cabinTypeId,
          guestInfo,
          legalAcceptance,
          specialRequests,
          checkInDate,
          checkOutDate,
          adults,
          children,
          paymentIntentId,
          attribution: sanitizeAttribution(req.body.attribution),
          metaClientContext: sanitizeMetaClientContext(req.body.metaClientContext) || null
        });
      }
    }

    if (checkoutId && isValidCheckoutId(checkoutId)) {
      useCheckoutSessionV2Finalize = await shouldUseCheckoutSessionV2(checkoutId);
      if (useCheckoutSessionV2Finalize) {
        const finalizedSession = await CheckoutSession.findOne({ checkoutId })
          .select('finalizeStatus bookingId')
          .lean();
        if (finalizedSession?.finalizeStatus === 'finalized' && finalizedSession.bookingId) {
          const replayBooking = await Booking.findById(finalizedSession.bookingId);
          const earlyCheckoutFingerprint = {
            cabinId: cabinId || null,
            cabinTypeId: cabinTypeId || null,
            checkInDate,
            checkOutDate,
            adults: parseInt(adults, 10),
            children: parseInt(children ?? 0, 10),
            paymentIntentId: paymentIntentId ? String(paymentIntentId).trim() : null
          };
          if (replayBooking && bookingMatchesCheckoutFingerprint(replayBooking, earlyCheckoutFingerprint)) {
            try {
              await assertPublicCheckoutSessionAccess(req, checkoutId, {
                legacyPaymentIntentId: paymentIntentId
              });
            } catch (accessErr) {
              if (isCheckoutSessionError(accessErr)) return sendCheckoutSessionError(res, accessErr);
              throw accessErr;
            }
            return res.status(200).json(
              buildCreateBookingSuccessPayload({
                booking: replayBooking,
                checkInDate,
                checkOutDate,
                totalPrice: replayBooking.totalPrice,
                idempotentReplay: true
              })
            );
          }
        }
      }
    }

    const totalGuests = parseInt(adults) + parseInt(children);
    let cabin = null;
    let cabinType = null;
    let assignedUnitId = unitId || null;
    let parentCabinForUnit = null;
    let pricePerNight = 0;
    let pricingModel = 'per_night';
    let minGuests = 1;
    let transportOptions = [];

    // Handle legacy single-cabin booking
    if (cabinId) {
      cabin = await Cabin.findById(cabinId);
      if (!cabin || !cabin.isActive) {
        return res.status(404).json({
          success: false,
          message: 'Cabin not found or not available'
        });
      }

      if (totalGuests > cabin.capacity) {
        return res.status(400).json({
          success: false,
          message: `This cabin can only accommodate ${cabin.capacity} guests`
        });
      }
      if (totalGuests < (cabin.minGuests || 1)) {
        return res.status(400).json({
          success: false,
          message: `This cabin requires at least ${cabin.minGuests || 1} guests`
        });
      }

      const totalNightsCabin = moment(checkOutDate).diff(moment(checkInDate), 'days');
      if (totalNightsCabin < (cabin.minNights || 1)) {
        return res.status(400).json({
          success: false,
          message: `This cabin requires a minimum stay of ${cabin.minNights || 1} night${(cabin.minNights || 1) !== 1 ? 's' : ''}`
        });
      }

      if (!useCheckoutSessionV2Finalize) {
        try {
          await assertSingleCabinGuestStayAvailableOrThrow(cabin, checkIn, checkOut);
        } catch (e) {
          if (e.code === 'NOT_AVAILABLE') {
            return res.status(409).json({
              success: false,
              message: 'This cabin is not available for the selected dates'
            });
          }
          throw e;
        }
      }

      pricePerNight = cabin.pricePerNight;
      pricingModel = cabin.pricingModel || 'per_night';
      minGuests = cabin.minGuests || 1;
      transportOptions = cabin.transportOptions || [];
    } 
    // Handle multi-unit cabin booking
    else if (cabinTypeId) {
      cabinType = await CabinType.findById(cabinTypeId);
      if (!cabinType || !cabinType.isActive) {
        return res.status(404).json({
          success: false,
          message: 'Cabin type not found or not available'
        });
      }

      if (!featureFlags.isMultiUnitGloballyEnabled()) {
        return res.status(403).json({
          success: false,
          message: 'Multi-unit cabins feature is disabled'
        });
      }

      if (!featureFlags.isMultiUnitType(cabinType.slug)) {
        return res.status(400).json({
          success: false,
          message: 'This cabin type is not configured for multi-unit bookings'
        });
      }

      if (totalGuests > cabinType.capacity) {
        return res.status(400).json({
          success: false,
          message: `This cabin type can only accommodate ${cabinType.capacity} guests`
        });
      }
      if (totalGuests < (cabinType.minGuests || 1)) {
        return res.status(400).json({
          success: false,
          message: `This cabin type requires at least ${cabinType.minGuests || 1} guests`
        });
      }

      const totalNightsType = moment(checkOutDate).diff(moment(checkInDate), 'days');
      if (totalNightsType < (cabinType.minNights || 1)) {
        return res.status(400).json({
          success: false,
          message: `This cabin type requires a minimum stay of ${cabinType.minNights || 1} night${(cabinType.minNights || 1) !== 1 ? 's' : ''}`
        });
      }

      if (!useCheckoutSessionV2Finalize) {
        // If specific unit requested, verify it's available
        if (unitId) {
          const validation = await AssignmentEngine.validateUnitForCabinTypeBooking(
            unitId,
            cabinTypeId,
            checkInDate,
            checkOutDate
          );
          if (!validation.ok) {
            const message =
              validation.code === 'UNIT_CABIN_TYPE_MISMATCH'
                ? 'The requested unit does not belong to this stay type'
                : validation.code === 'UNIT_NOT_FOUND_OR_INACTIVE'
                  ? 'The requested unit is not active or does not exist'
                  : 'The requested unit is not available for the selected dates';
            return res.status(409).json({ success: false, message });
          }
          assignedUnitId = unitId;
        } else {
          // Auto-assign best available unit
          const assignedUnit = await AssignmentEngine.assignUnit(cabinTypeId, checkInDate, checkOutDate);
          if (!assignedUnit) {
            return res.status(409).json({
              success: false,
              message: 'No units available for the selected dates'
            });
          }
          assignedUnitId = assignedUnit._id;
        }
      } else if (unitId) {
        assignedUnitId = unitId;
      }

      pricePerNight = cabinType.pricePerNight;
      pricingModel = cabinType.pricingModel || 'per_night';
      minGuests = cabinType.minGuests || 1;
      transportOptions = cabinType.transportOptions || [];

      parentCabinForUnit = await findParentCabinForCabinType(cabinTypeId);
    }

    // Price + promo via bookingQuoteService (must match PI if paymentIntentId provided).
    // `quote` must remain in enclosing scope for verifyPaymentIntentPromoMetadata below.
    const entity = cabin || cabinType;
    const experienceKeys = Array.isArray(req.body.experienceKeys) ? req.body.experienceKeys : [];
    let quote;
    let subtotalPrice;
    let discountAmount;
    let totalPrice;
    let promoSnapshot;
    let appliedPromoCode;

    quote = await bookingQuoteService.computeQuoteFromEntity(
      entity,
      checkInDate,
      checkOutDate,
      parseInt(adults, 10),
      parseInt(children, 10),
      experienceKeys,
      req.body.transportMethod,
      req.body.romanticSetup,
      req.body.promoCode
    );
    subtotalPrice = quote.subtotalPrice;
    discountAmount = quote.discountAmount;
    totalPrice = quote.totalPrice;
    promoSnapshot = quote.promoSnapshot;
    appliedPromoCode = quote.appliedPromoCode;

    if (appliedPromoCode) {
      const pv = await promoService.resolvePromoDocument(appliedPromoCode);
      if (!pv.doc || pv.invalidReason) {
        return res.status(400).json({
          success: false,
          message: pv.invalidReason || 'Promo code is no longer valid.'
        });
      }
    }

    paymentIntentIdForReview = paymentIntentId ? String(paymentIntentId).trim() : null;
    const requiresCheckoutId = Boolean(paymentIntentIdForReview || voucherRedemptionIdInput);
    if (requiresCheckoutId && !checkoutId) {
      return res.status(400).json({
        success: false,
        message: 'checkoutId is required for paid booking confirmation',
        error: { code: 'CHECKOUT_ID_REQUIRED' }
      });
    }
    if (checkoutId && !isValidCheckoutId(checkoutId)) {
      return res.status(400).json({
        success: false,
        message: 'checkoutId is invalid',
        error: { code: 'INVALID_CHECKOUT_ID' }
      });
    }

    if (checkoutId) {
      if (!useCheckoutSessionV2Finalize) {
        useCheckoutSessionV2Finalize = await shouldUseCheckoutSessionV2(checkoutId);
      }
      if (!useCheckoutSessionV2Finalize) {
        try {
          await assertV2CheckoutSessionCanFinalize({
            checkoutId,
            paymentIntentId: paymentIntentIdForReview
          });
        } catch (err) {
          if (isCheckoutSessionError(err)) {
            return sendCheckoutSessionError(res, err);
          }
          throw err;
        }
      }
    }

    // Verify Stripe payment if paymentIntentId is provided
    if (paymentIntentId && stripe) {
      try {
        const pi = await stripe.paymentIntents.retrieve(paymentIntentId);
        if (pi.status !== 'succeeded') {
          return res.status(402).json({
            success: false,
            message: `Payment not completed (status: ${pi.status})`
          });
        }
        const meta = pi.metadata || {};
        const metaCabinId = meta.cabinId;
        const metaCabinTypeId = meta.cabinTypeId;
        const metaCheckIn = meta.checkIn;
        const metaCheckOut = meta.checkOut;
        if (cabinId && (!metaCabinId || metaCabinId !== cabinId.toString())) {
          return res.status(400).json({ success: false, message: 'Payment was not created for this cabin' });
        }
        if (cabinTypeId && (!metaCabinTypeId || metaCabinTypeId !== cabinTypeId.toString())) {
          return res.status(400).json({ success: false, message: 'Payment was not created for this stay type' });
        }
        if (metaCheckIn && metaCheckIn !== checkInDate.toISOString()) {
          return res.status(400).json({ success: false, message: 'Payment dates do not match' });
        }
        if (metaCheckOut && metaCheckOut !== checkOutDate.toISOString()) {
          return res.status(400).json({ success: false, message: 'Payment dates do not match' });
        }
        const promoVerify = bookingQuoteService.verifyPaymentIntentPromoMetadata(pi, quote);
        if (!promoVerify.ok) {
          return res.status(400).json({ success: false, message: promoVerify.message });
        }
        stripePaymentVerified = true;
        verifiedPaymentIntent = pi;
      } catch (stripeErr) {
        return res.status(400).json({
          success: false,
          message: 'Could not verify payment'
        });
      }
    }

    const subtotalCents = Math.round(subtotalPrice * 100);
    const discountAmountCents = Math.round((discountAmount || 0) * 100);
    const totalValueCents = Math.round(totalPrice * 100);
    const voucherRedemptionId = voucherRedemptionIdInput;
    let giftVoucherAppliedCents = 0;
    let stripePaidAmountCents = totalValueCents;
    let paymentMethod = stripePaymentVerified ? 'stripe' : 'stripe';

    if (voucherRedemptionId) {
      try {
        const validatedRedemption = await validateReservedRedemptionForBooking({
          redemptionId: voucherRedemptionId,
          checkoutId,
          totalValueCents,
          paymentIntentId: paymentIntentIdForReview || null
        });
        giftVoucherAppliedCents = Number(validatedRedemption.amountAppliedCents || 0);
        stripePaidAmountCents = Math.max(0, totalValueCents - giftVoucherAppliedCents);
        paymentMethod =
          giftVoucherAppliedCents >= totalValueCents
            ? 'gift_voucher'
            : (giftVoucherAppliedCents > 0 ? 'stripe_plus_gift_voucher' : 'stripe');
        voucherReservationContext = {
          checkoutId,
          redemptionId: String(validatedRedemption._id),
          giftVoucherId: String(validatedRedemption.giftVoucherId),
          confirmed: false,
          released: false
        };
      } catch (voucherErr) {
        if (paymentIntentIdForReview) {
          await openManualReviewItem({
            category: 'payment_finalization_failure',
            severity: 'high',
            entityType: 'GiftVoucherRedemption',
            entityId: voucherRedemptionId,
            title: 'Paid booking could not use reserved voucher',
            details: 'Voucher reservation was missing, expired, or invalid at booking finalization',
            provenance: {
              source: 'booking_route',
              sourceReference: checkoutId || paymentIntentIdForReview
            },
            evidence: buildVoucherEvidence({
              subtotalCents,
              discountAmountCents,
              giftVoucherAppliedCents: 0,
              stripePaidAmountCents: totalValueCents,
              totalValueCents
            })
          });
          return res.status(409).json(bookingNeedsReviewGuestResponse(paymentIntentIdForReview));
        }
        return res.status(409).json({
          success: false,
          message: 'The voucher reservation is no longer valid.',
          error: { code: voucherErr.code || 'INVALID_VOUCHER_REDEMPTION' }
        });
      }
    }

    if (stripePaymentVerified && paymentIntentIdForReview && voucherReservationContext?.redemptionId) {
      const alignment = diagnoseVoucherPaymentIntentAlignment({
        paymentIntent: verifiedPaymentIntent,
        checkoutId,
        redemptionId: voucherReservationContext.redemptionId,
        giftVoucherAppliedCents,
        stripePaidAmountCents
      });
      if (!alignment.aligned) {
        const piMeta = verifiedPaymentIntent?.metadata || {};
        await openManualReviewItem({
          category: 'payment_finalization_failure',
          severity: 'high',
          entityType: 'GiftVoucherRedemption',
          entityId: String(voucherReservationContext.redemptionId),
          title: 'Paid booking payment metadata mismatches voucher reservation',
          details: 'Stripe PaymentIntent metadata or amount does not align with voucher reservation at booking finalization',
          provenance: {
            source: 'booking_route',
            sourceReference: checkoutId || paymentIntentIdForReview
          },
          evidence: {
            ...buildVoucherEvidence({
              subtotalCents,
              discountAmountCents,
              giftVoucherAppliedCents,
              stripePaidAmountCents,
              totalValueCents
            }),
            correlationId: checkoutId || paymentIntentIdForReview,
            failedInvariant: alignment.primaryMismatchField,
            mismatchedFields: alignment.mismatchedFields,
            alignmentFields: alignment.fields,
            paymentIntentAmountCents: Number(verifiedPaymentIntent?.amount || 0),
            paymentIntentMetadata: {
              redemptionId: piMeta.redemptionId || null,
              checkoutId: piMeta.checkoutId || null,
              voucherAppliedCents: piMeta.voucherAppliedCents || null,
              giftVoucherId: piMeta.giftVoucherId || null,
              reservationKey: piMeta.reservationKey || null,
              quoteSnapshotHash: piMeta.quoteSnapshotHash || null,
              finalizeIntentHash: piMeta.finalizeIntentHash || null
            }
          }
        });
        return res.status(409).json(bookingNeedsReviewGuestResponse(paymentIntentIdForReview));
      }
    }

    const attribution = sanitizeAttribution(req.body.attribution);
    sanitizedAttribution = attribution;
    const metaClientContext = sanitizeMetaClientContext(req.body.metaClientContext);

    bookingAttemptContext = {
      entityType: cabinId ? 'cabin' : 'cabinType',
      cabinId,
      cabinTypeId,
      checkInDate,
      checkOutDate,
      adults: parseInt(adults, 10),
      children: parseInt(children, 10),
      guestInfo,
      promoCode: appliedPromoCode || null
    };

    const checkoutFingerprint = {
      cabinId: cabinId || null,
      cabinTypeId: cabinTypeId || null,
      checkInDate,
      checkOutDate,
      adults: parseInt(adults, 10),
      children: parseInt(children, 10),
      paymentIntentId: paymentIntentIdForReview || null
    };

    if (checkoutId) {
      const existingByCheckoutId = await Booking.findOne({ checkoutId });
      if (existingByCheckoutId) {
        if (bookingMatchesCheckoutFingerprint(existingByCheckoutId, checkoutFingerprint)) {
          await ensureLegacyBookingShadowClaims(existingByCheckoutId, {
            paymentIntentId: paymentIntentIdForReview,
            checkoutId,
            stripePaymentVerified
          });
          return res.status(200).json(
            buildCreateBookingSuccessPayload({
              booking: existingByCheckoutId,
              checkInDate,
              checkOutDate,
              totalPrice: existingByCheckoutId.totalPrice,
              idempotentReplay: true
            })
          );
        }
        return res.status(409).json({
          success: false,
          message: 'This checkout attempt conflicts with an existing booking request',
          error: { code: 'CHECKOUT_ID_CONFLICT' }
        });
      }
    }

    if (stripePaymentVerified && paymentIntentIdForReview) {
      const existingByPaymentIntent = await Booking.findOne({ stripePaymentIntentId: paymentIntentIdForReview });
      if (existingByPaymentIntent) {
        const checkoutMatches = checkoutId
          && existingByPaymentIntent.checkoutId
          && String(existingByPaymentIntent.checkoutId) === String(checkoutId);
        if (checkoutMatches && bookingMatchesCheckoutFingerprint(existingByPaymentIntent, checkoutFingerprint)) {
          await ensureLegacyBookingShadowClaims(existingByPaymentIntent, {
            paymentIntentId: paymentIntentIdForReview,
            checkoutId,
            stripePaymentVerified
          });
          return res.status(200).json(
            buildCreateBookingSuccessPayload({
              booking: existingByPaymentIntent,
              checkInDate,
              checkOutDate,
              totalPrice: existingByPaymentIntent.totalPrice,
              idempotentReplay: true
            })
          );
        }
        return res.status(409).json({
          success: false,
          message: 'This payment has already been used to create a booking.',
          error: { code: 'PAYMENT_INTENT_ALREADY_USED' },
          bookingId: existingByPaymentIntent?._id ? String(existingByPaymentIntent._id) : undefined
        });
      }
    }

    let initialStatus = 'pending';
    if (stripePaymentVerified) {
      initialStatus = 'confirmed';
    } else if (voucherReservationContext && stripePaidAmountCents === 0 && giftVoucherAppliedCents > 0) {
      initialStatus = 'confirmed';
    } else if (!paymentIntentId && process.env.BOOKING_CONFIRM_WITHOUT_STRIPE === '1') {
      initialStatus = 'confirmed';
    }

    // Create booking
    const bookingData = {
      checkIn: checkInDate,
      checkOut: checkOutDate,
      adults: parseInt(adults),
      children: parseInt(children),
      guestInfo,
      specialRequests,
      totalPrice,
      subtotalPrice,
      discountAmount: discountAmount || 0,
      subtotalCents,
      discountAmountCents,
      giftVoucherAppliedCents,
      stripePaidAmountCents,
      totalValueCents,
      giftVoucherRedemptionId: voucherReservationContext?.redemptionId || null,
      paymentMethod,
      promoCode: appliedPromoCode || null,
      promoSnapshot: promoSnapshot || null,
      tripType: typeof req.body.tripType === 'string' ? req.body.tripType.trim().slice(0, 50) : undefined,
      transportMethod: validateTransportMethod(req.body.transportMethod, transportOptions),
      romanticSetup: !!req.body.romanticSetup,
      craft: {
        version: 1,
        tripType: typeof req.body.tripType === 'string' ? req.body.tripType.trim().slice(0, 50) : '',
        transportMethod: validateTransportMethod(req.body.transportMethod, transportOptions) || '',
        extras: {
          romanticSetup: !!req.body.romanticSetup,
          customTripType: typeof req.body.customTripType === 'string' ? req.body.customTripType.trim().slice(0, 100) : '',
          specialRequests: typeof req.body.specialRequests === 'string' ? req.body.specialRequests.trim().slice(0, 500) : ''
        }
      },
      status: initialStatus,
      isProductionSafe: true,
      isTest: false,
      stripePaymentIntentId: stripePaymentVerified ? String(paymentIntentId).trim() : null,
      checkoutId: checkoutId || null,
      provenance: {
        source: 'guest_portal',
        intakeRevision: 1,
        createdByRoute: 'POST /api/bookings'
      },
      legalAcceptance: {
        termsVersion: legalAcceptance.termsVersion,
        activityRiskVersion: legalAcceptance.activityRiskVersion,
        cancellationPolicyCode: legalAcceptance.cancellationPolicyCode,
        cancellationPolicyVersion: legalAcceptance.cancellationPolicyVersion,
        cancellationPolicyUrl: legalAcceptance.cancellationPolicyUrl,
        acceptedAt: new Date(),
        firstName: String(guestInfo.firstName || '').trim(),
        lastName: String(guestInfo.lastName || '').trim(),
        ip: String(req.ip || '').trim() || null,
        userAgent: String(req.get('user-agent') || '').trim() || null,
        locale: typeof legalAcceptance.locale === 'string' && legalAcceptance.locale.trim()
          ? legalAcceptance.locale.trim().slice(0, 50)
          : (typeof req.get('accept-language') === 'string' && req.get('accept-language').trim()
            ? req.get('accept-language').trim().slice(0, 50)
            : null),
        checkbox1TextSnapshot: legalAcceptance.checkbox1TextSnapshot,
        checkbox2TextSnapshot: legalAcceptance.checkbox2TextSnapshot
      }
    };

    if (attribution) {
      bookingData.attribution = attribution;
    }
    if (metaClientContext) {
      bookingData.metaClientContext = metaClientContext;
    }

    // Add appropriate ID fields based on booking type
    if (cabinId) {
      bookingData.cabinId = cabinId;
    } else if (cabinTypeId) {
      bookingData.cabinTypeId = cabinTypeId;
      if (assignedUnitId) {
        bookingData.unitId = assignedUnitId;
      }
    }
    if (
      bookingData.cabinTypeId &&
      (bookingData.status === 'confirmed' || bookingData.status === 'in_house') &&
      !bookingData.unitId
    ) {
      if (stripePaymentVerified && paymentIntentIdForReview) {
        const handled = await handlePaidBookingFailure({
          issueType: 'paid_booking_save_failed',
          errorCode: 'CABIN_TYPE_UNIT_REQUIRED',
          errorSummary: 'Multi-unit booking cannot be confirmed without an assigned unit',
          finalizationStage: PAID_BOOKING_FINALIZATION_STAGES.UNIT_ASSIGNMENT
        });
        if (handled) return;
      }
      return res.status(409).json({
        success: false,
        message: 'Multi-unit booking cannot be confirmed without an assigned unit',
        error: { code: 'CABIN_TYPE_UNIT_REQUIRED' }
      });
    }

    // I6: mint Booking _id and acquire ALL UnitNightClaims before allocated Booking persistence.
    let preClaimAttempt = null;
    const needsPreClaim = Boolean(
      bookingData.cabinTypeId &&
        bookingData.unitId &&
        BLOCKING_BOOKING_STATUSES.includes(bookingData.status)
    );
    if (needsPreClaim) {
      if (!bookingData._id) {
        bookingData._id = new mongoose.Types.ObjectId();
      }
      try {
        preClaimAttempt = await unitNightClaimService.claimUnitNights({
          bookingId: bookingData._id,
          unitId: bookingData.unitId,
          checkIn: bookingData.checkIn,
          checkOut: bookingData.checkOut,
          source: 'legacy_create'
        });
      } catch (claimErr) {
        await tryReleaseVoucherOnFailure({
          reason: 'unit_night_claim_failed',
          note: 'release voucher reservation after legacy claim-before-save conflict',
          paidCard: Boolean(paymentIntentIdForReview),
          evidence: {
            subtotalCents,
            discountAmountCents,
            giftVoucherAppliedCents,
            stripePaidAmountCents,
            totalValueCents
          }
        });
        if (claimErr?.code === CLAIM_ERR.FOREIGN_OWNER || claimErr?.code === CLAIM_ERR.INDEX_MISSING) {
          const errorCode =
            claimErr.code === CLAIM_ERR.INDEX_MISSING ? 'INVENTORY_INDEX_UNAVAILABLE' : 'NOT_AVAILABLE';
          const message =
            claimErr.code === CLAIM_ERR.INDEX_MISSING
              ? 'Inventory exclusivity is not available; try again later'
              : 'This unit was just booked by another guest. Please choose different dates.';
          const handled = await handlePaidBookingFailure({
            issueType: 'paid_booking_conflict',
            errorCode,
            errorSummary: summarizeError(claimErr),
            finalizationStage: PAID_BOOKING_FINALIZATION_STAGES.UNIT_NIGHT_CLAIM_SHADOW
          });
          if (handled) return;
          return res.status(409).json({
            success: false,
            message,
            error: {
              code: errorCode,
              ...(claimErr.details ? { details: claimErr.details } : {})
            }
          });
        }
        throw claimErr;
      }
    }

    // S1.7: mint Booking _id and acquire CabinNightClaims before single-cabin persistence.
    let cabinPreClaimAttempt = null;
    const needsCabinPreClaim = Boolean(
      !needsPreClaim &&
        bookingData.cabinId &&
        isValidSingleCabinCommercialShape(bookingData) &&
        BLOCKING_BOOKING_STATUSES.includes(bookingData.status)
    );
    if (needsCabinPreClaim) {
      if (!bookingData._id) {
        bookingData._id = new mongoose.Types.ObjectId();
      }
      try {
        cabinPreClaimAttempt = await preAcquireCabinNightsForCreate({
          bookingId: bookingData._id,
          cabinId: bookingData.cabinId,
          checkIn: bookingData.checkIn,
          checkOut: bookingData.checkOut,
          source: CABIN_S1_SOURCES.LEGACY_CREATE
        });
      } catch (claimErr) {
        await tryReleaseVoucherOnFailure({
          reason: 'cabin_night_claim_failed',
          note: 'release voucher reservation after legacy cabin claim-before-save conflict',
          paidCard: Boolean(paymentIntentIdForReview),
          evidence: {
            subtotalCents,
            discountAmountCents,
            giftVoucherAppliedCents,
            stripePaidAmountCents,
            totalValueCents
          }
        });
        const isConflict = claimErr?.code === CABIN_CLAIM_ERR.FOREIGN_OWNER;
        const isIndexFailure =
          claimErr?.code === CABIN_CLAIM_ERR.INDEX_MISSING ||
          claimErr?.code === CABIN_CLAIM_ERR.INDEX_WRONG;
        if (isConflict || isIndexFailure) {
          const errorCode = isConflict ? 'NOT_AVAILABLE' : 'INVENTORY_INDEX_UNAVAILABLE';
          const message = isConflict
            ? 'This cabin was just booked by another guest. Please choose different dates.'
            : 'Inventory exclusivity is not available; try again later';
          const handled = await handlePaidBookingFailure({
            issueType: isConflict ? 'paid_booking_conflict' : 'paid_booking_unknown_failure',
            errorCode,
            errorSummary: summarizeError(claimErr),
            finalizationStage: PAID_BOOKING_FINALIZATION_STAGES.OVERLAP_CHECK
          });
          if (handled) return;
          return res.status(409).json({
            success: false,
            message,
            error: {
              code: errorCode,
              ...(claimErr.details ? { details: claimErr.details } : {})
            }
          });
        }
        throw claimErr;
      }
    }

    let booking;
    try {
      booking = new Booking(bookingData);
      await booking.save();
    } catch (saveErr) {
      await compensateLegacyCreateClaimAttempt({
        bookingId: bookingData._id,
        unitId: bookingData.unitId,
        preClaimAttempt,
        needsPreClaim
      });
      await compensateLegacyCabinCreateClaimAttempt({
        bookingId: bookingData._id,
        cabinId: bookingData.cabinId,
        attempt: cabinPreClaimAttempt
      });
      await tryReleaseVoucherOnFailure({
        reason: 'booking_save_failed',
        note: 'release voucher reservation after booking save failure',
        paidCard: Boolean(paymentIntentIdForReview),
        evidence: {
          subtotalCents,
          discountAmountCents,
          giftVoucherAppliedCents,
          stripePaidAmountCents,
          totalValueCents
        }
      });
      if (saveErr?.code === 11000 && checkoutId) {
        const existingByCheckoutId = await Booking.findOne({ checkoutId });
        if (existingByCheckoutId) {
          if (bookingMatchesCheckoutFingerprint(existingByCheckoutId, checkoutFingerprint)) {
            await ensureLegacyBookingShadowClaims(existingByCheckoutId, {
              paymentIntentId: paymentIntentIdForReview,
              checkoutId,
              stripePaymentVerified
            });
            return res.status(200).json(
              buildCreateBookingSuccessPayload({
                booking: existingByCheckoutId,
                checkInDate,
                checkOutDate,
                totalPrice: existingByCheckoutId.totalPrice,
                idempotentReplay: true
              })
            );
          }
          return res.status(409).json({
            success: false,
            message: 'This checkout attempt conflicts with an existing booking request',
            error: { code: 'CHECKOUT_ID_CONFLICT' }
          });
        }
      }
      throw saveErr;
    }

    if (booking.stripePaymentIntentId) {
      try {
        const linkResult = await linkStripePaymentToBooking({
          booking,
          linkedBy: 'booking_create_reconciliation'
        });
        const logPayload = {
          source: 'booking-payment-link',
          bookingId: String(booking._id),
          stripePaymentIntentId: String(booking.stripePaymentIntentId),
          result: linkResult.status
        };
        if (linkResult.paymentId) logPayload.paymentId = linkResult.paymentId;
        if (linkResult.existingReservationId) logPayload.existingReservationId = linkResult.existingReservationId;
        if (linkResult.reason) logPayload.reason = linkResult.reason;
        const level = linkResult.status === 'conflict' ? 'warn' : 'info';
        console[level](JSON.stringify(logPayload));
      } catch (linkErr) {
        console.error(
          JSON.stringify({
            source: 'booking-payment-link',
            bookingId: String(booking._id),
            stripePaymentIntentId: String(booking.stripePaymentIntentId),
            result: 'error',
            error: linkErr?.message || String(linkErr)
          })
        );
      }
    }

    if (stripePaymentVerified && paymentIntentId && stripe) {
      try {
        const metadataPatch = {
          bookingId: String(booking._id),
          reservationId: String(booking._id)
        };
        if (booking.attribution?.referralCode) {
          metadataPatch.referralCode = booking.attribution.referralCode;
        }
        await stripe.paymentIntents.update(String(paymentIntentId).trim(), {
          metadata: metadataPatch
        });
      } catch (stripeMetaErr) {
        console.error('[booking-stripe-meta] failed to update payment intent metadata after booking save', {
          bookingId: String(booking._id),
          paymentIntentId: String(paymentIntentId).trim(),
          error: stripeMetaErr?.message || stripeMetaErr
        });
      }
    }

    // Race-condition guard: overlapping booking saved concurrently, or block created after our read
    if (cabinId) {
      const overlaps = await Booking.countDocuments({
        cabinId,
        _id: { $ne: booking._id },
        status: { $in: BLOCKING_BOOKING_STATUSES },
        checkIn: { $lt: checkOutDate },
        checkOut: { $gt: checkInDate }
      });
      const blockRace = await countBlockingBlocksForSingleCabin(cabinId, checkInDate, checkOutDate);
      if (overlaps > 0 || blockRace > 0) {
        await shadowReleaseBeforeLegacyBookingDelete(booking._id);
        await Booking.deleteOne({ _id: booking._id });
        await releaseCabinClaimsAfterLegacyBookingDelete(booking._id);
        await tryReleaseVoucherOnFailure({
          reason: 'booking_conflict_after_save',
          note: 'release voucher reservation after cabin overlap conflict',
          paidCard: Boolean(paymentIntentIdForReview),
          evidence: {
            subtotalCents,
            discountAmountCents,
            giftVoucherAppliedCents,
            stripePaidAmountCents,
            totalValueCents
          }
        });
        const handledPaidConflict = await handlePaidBookingFailure({
          issueType: 'paid_booking_conflict',
          errorCode: 'CABIN_OVERLAP_AFTER_SAVE',
          errorSummary: `overlaps=${overlaps}, blockRace=${blockRace}`,
          finalizationStage: PAID_BOOKING_FINALIZATION_STAGES.OVERLAP_CHECK,
          bookingId: booking?._id ? String(booking._id) : null
        });
        if (handledPaidConflict) return;
        return res.status(409).json({
          success: false,
          message: 'This cabin was just booked by another guest. Please choose different dates.'
        });
      }
    }
    if (assignedUnitId) {
      const overlapQuery = {
        unitId: assignedUnitId,
        status: { $in: BLOCKING_BOOKING_STATUSES },
        checkIn: { $lt: checkOutDate },
        checkOut: { $gt: checkInDate }
      };
      const overlaps = await Booking.countDocuments({
        ...overlapQuery,
        _id: { $ne: booking._id }
      });
      let blockRace = 0;
      if (parentCabinForUnit) {
        blockRace = await countBlockingBlocksForUnit(parentCabinForUnit._id, assignedUnitId, checkInDate, checkOutDate);
      }
      if (overlaps > 0 || blockRace > 0) {
        const oldestOverlap = overlaps > 0
          ? await Booking.findOne(overlapQuery).sort({ createdAt: 1, _id: 1 }).select('_id')
          : null;
        const lostUnitRace =
          oldestOverlap && String(oldestOverlap._id) !== String(booking._id);

        if (blockRace > 0 || lostUnitRace) {
          await shadowReleaseBeforeLegacyBookingDelete(booking._id);
          await Booking.deleteOne({ _id: booking._id });
          await releaseCabinClaimsAfterLegacyBookingDelete(booking._id);
          await tryReleaseVoucherOnFailure({
            reason: 'booking_conflict_after_save',
            note: 'release voucher reservation after unit overlap conflict',
            paidCard: Boolean(paymentIntentIdForReview),
            evidence: {
              subtotalCents,
              discountAmountCents,
              giftVoucherAppliedCents,
              stripePaidAmountCents,
              totalValueCents
            }
          });
          const handledPaidConflict = await handlePaidBookingFailure({
            issueType: 'paid_booking_conflict',
            errorCode: 'UNIT_OVERLAP_AFTER_SAVE',
            errorSummary: `overlaps=${overlaps}, blockRace=${blockRace}`,
            finalizationStage: PAID_BOOKING_FINALIZATION_STAGES.OVERLAP_CHECK,
            bookingId: booking?._id ? String(booking._id) : null
          });
          if (handledPaidConflict) return;
          return res.status(409).json({
            success: false,
            message: 'This unit was just booked by another guest. Please choose different dates.'
          });
        }
      }
    }

    if (initialStatus === 'confirmed' && quote.appliedPromoCode) {
      const inc = await PromoCode.updateOne(
        {
          code: quote.appliedPromoCode,
          $or: [
            { usageLimit: null },
            { usageLimit: { $exists: false } },
            { $expr: { $lt: [{ $ifNull: ['$usageCount', 0] }, '$usageLimit'] } }
          ]
        },
        { $inc: { usageCount: 1 } }
      );
      if (inc.matchedCount === 0) {
        await shadowReleaseBeforeLegacyBookingDelete(booking._id);
        await Booking.deleteOne({ _id: booking._id });
        await releaseCabinClaimsAfterLegacyBookingDelete(booking._id);
        await tryReleaseVoucherOnFailure({
          reason: 'promo_conflict_after_save',
          note: 'release voucher reservation after promo conflict',
          paidCard: Boolean(paymentIntentIdForReview),
          evidence: {
            subtotalCents,
            discountAmountCents,
            giftVoucherAppliedCents,
            stripePaidAmountCents,
            totalValueCents
          }
        });
        const handledPaidConflict = await handlePaidBookingFailure({
          issueType: 'paid_booking_conflict',
          errorCode: 'PROMO_USAGE_CONFLICT_AFTER_SAVE',
          errorSummary: 'Promo usage limit reached after booking save',
          finalizationStage: PAID_BOOKING_FINALIZATION_STAGES.BOOKING_SAVE,
          bookingId: booking?._id ? String(booking._id) : null
        });
        if (handledPaidConflict) return;
        return res.status(409).json({
          success: false,
          message: 'This promo code is no longer available for new bookings.'
        });
      }
    }

    if (voucherReservationContext?.redemptionId) {
      try {
        await confirmVoucherReservation({
          redemptionId: voucherReservationContext.redemptionId,
          actor: 'system',
          note: 'confirm voucher reservation after booking save success'
        });
        voucherReservationContext.confirmed = true;
      } catch (confirmErr) {
        await openManualReviewItem({
          category: paymentIntentIdForReview ? 'payment_finalization_failure' : 'gift_voucher_redemption_confirm_failed',
          severity: 'high',
          entityType: 'GiftVoucherRedemption',
          entityId: String(voucherReservationContext.redemptionId),
          title: 'Voucher reservation confirmation failed after booking save',
          details: 'Booking was saved but voucher redemption confirmation failed',
          provenance: {
            source: 'booking_route',
            sourceReference: checkoutId || null
          },
          evidence: {
            ...buildVoucherEvidence({
              subtotalCents,
              discountAmountCents,
              giftVoucherAppliedCents,
              stripePaidAmountCents,
              totalValueCents
            }),
            error: confirmErr.message
          }
        });
        // Surviving Booking must receive shadow claims before voucher-failure exit.
        await ensureLegacyBookingShadowClaims(booking, {
          paymentIntentId: paymentIntentIdForReview,
          checkoutId,
          stripePaymentVerified
        });
        if (paymentIntentIdForReview) {
          const handled = await handlePaidBookingFailure({
            issueType: 'paid_booking_unknown_failure',
            errorCode: 'VOUCHER_CONFIRM_FAILED',
            errorSummary: summarizeError(confirmErr),
            finalizationStage: PAID_BOOKING_FINALIZATION_STAGES.VOUCHER_CONFIRM,
            bookingId: booking?._id ? String(booking._id) : null
          });
          if (handled) return;
          return res.status(409).json(bookingNeedsReviewGuestResponse(paymentIntentIdForReview));
        }
        return res.status(500).json({
          success: false,
          message: 'Booking was saved but voucher finalization failed. Please contact support.'
        });
      }
    }

    // Authoritative claim repair before populate (populated refs are not ObjectIds).
    await ensureLegacyBookingShadowClaims(booking, {
      paymentIntentId: paymentIntentIdForReview,
      checkoutId,
      stripePaymentVerified
    });

    // Populate details for response
    if (cabinId) {
      await booking.populate('cabinId', 'name description imageUrl location meetingPoint packingList arrivalGuideUrl safetyNotes emergencyContact arrivalWindowDefault transportCutoffs');
    } else if (cabinTypeId) {
      await booking.populate('cabinTypeId', 'name description imageUrl location meetingPoint packingList arrivalGuideUrl safetyNotes emergencyContact arrivalWindowDefault transportCutoffs');
      await booking.populate('unitId', 'unitNumber displayName');
    }

    // Get the appropriate entity for email (cabin or cabinType)
    const entityForEmail = cabin || cabinType;

    res.status(201).json(
      buildCreateBookingSuccessPayload({
        booking,
        checkInDate,
        checkOutDate,
        totalPrice,
        idempotentReplay: false
      })
    );

    scheduleBookingFunnelConversion(booking, req, { idempotentReplay: false });

    // Decouple SMTP latency from the HTTP response; booking is already persisted.
    void (async () => {
      try {
        const guestTemplateKey =
          initialStatus === 'confirmed'
            ? bookingLifecycleEmailService.TEMPLATE_KEYS.BOOKING_CONFIRMED
            : bookingLifecycleEmailService.TEMPLATE_KEYS.BOOKING_RECEIVED;
        const guestOutcome = await bookingLifecycleEmailService.sendBookingLifecycleEmail({
          booking,
          templateKey: guestTemplateKey,
          overrideRecipient: null,
          lifecycleSource: 'automatic',
          actorContext: null,
          entity: entityForEmail
        });
        if (!guestOutcome.success) {
          console.error(
            initialStatus === 'confirmed'
              ? '[booking-email] Guest booking_confirmed not sent:'
              : '[booking-email] Guest booking_received not sent:',
            {
              bookingId: String(booking._id),
              method: guestOutcome.sendResult?.method,
              error: guestOutcome.sendResult?.error
            }
          );
        }

        const internalOutcome = await bookingLifecycleEmailService.sendInternalNewBookingNotification({
          booking,
          entity: entityForEmail,
          lifecycleSource: 'automatic'
        });
        if (!internalOutcome.success) {
          console.error('[booking-email] Internal notification not sent:', {
            bookingId: String(booking._id),
            method: internalOutcome.sendResult?.method,
            error: internalOutcome.sendResult?.error
          });
        }

        await sendLegalAcceptanceConfirmationWithRetry(booking);
      } catch (emailError) {
        console.error('[booking-email] Async delivery error:', emailError);
      }
    })();

    // Guest messaging prefs (phone/email → GuestContactPreference). Fire-and-forget;
    // never blocks the HTTP response. Gated by MESSAGE_GUEST_CONTACT_PREF_SYNC_ENABLED=1.
    void (async () => {
      try {
        const { syncGuestContactPreferencesForBooking } = require('../services/messaging/guestContactPreferenceSync');
        await syncGuestContactPreferencesForBooking(booking);
      } catch (err) {
        console.error(
          JSON.stringify({
            source: 'guestContactPreferenceSync',
            phase: 'booking_create',
            bookingId: String(booking._id),
            error: err?.message || String(err)
          })
        );
      }
    })();

    if (initialStatus === 'confirmed') {
      void processMetaPurchaseAfterConfirm(String(booking._id), req).catch((err) => {
        console.error('[meta-purchase] Post-confirm CAPI error:', err);
      });
    }

    // MessageOrchestrator hook (Batch 7). Default OFF
    // (MESSAGE_ORCHESTRATOR_ENABLED=1 to enable). Schedules
    // ScheduledMessageJob rows only; never sends; never blocks the
    // HTTP response; legacy lifecycle email IIFE above is untouched.
    void (async () => {
      try {
        const { notifyBookingCreated } = require('../services/messaging/messageOrchestrator');
        await notifyBookingCreated({ bookingId: booking._id });
      } catch (err) {
        console.error(
          JSON.stringify({
            source: 'message-orchestrator',
            phase: 'booking_create_hook_error',
            bookingId: String(booking._id),
            error: err?.message || String(err)
          })
        );
      }
    })();

    void (async () => {
      try {
        const { notifyOpsPushBookingCreated } = require('../services/ops/push/opsPushEventNotifications');
        await notifyOpsPushBookingCreated({ bookingId: booking._id });
      } catch (err) {
        console.error(
          JSON.stringify({
            source: 'ops-push',
            phase: 'booking_create_hook_error',
            bookingId: String(booking._id),
            error: err?.message || String(err)
          })
        );
      }
    })();

    void (async () => {
      try {
        const { scheduleOpsPushForBooking } = require('../services/ops/push/opsPushScheduleOrchestrator');
        await scheduleOpsPushForBooking({ bookingId: booking._id });
      } catch (err) {
        console.error(
          JSON.stringify({
            source: 'ops-push-scheduler',
            phase: 'booking_create_schedule_error',
            bookingId: String(booking._id),
            error: err?.message || String(err)
          })
        );
      }
    })();

  } catch (error) {
    await tryReleaseVoucherOnFailure({
      reason: 'booking_create_exception',
      note: 'release voucher reservation after booking create exception',
      paidCard: Boolean(paymentIntentIdForReview),
      evidence: {
        subtotalCents: 0,
        discountAmountCents: 0,
        giftVoucherAppliedCents: 0,
        stripePaidAmountCents: 0,
        totalValueCents: 0
      }
    });
    const mappedIssueType =
      error?.name === 'ValidationError' || error?.name === 'MongoServerError'
        ? 'paid_booking_save_failed'
        : 'paid_booking_unknown_failure';
    const paidFailureHandled = await handlePaidBookingFailure({
      issueType: mappedIssueType,
      errorCode: error?.name || 'BOOKING_CREATE_ERROR',
      errorSummary: summarizeError(error),
      finalizationStage: PAID_BOOKING_FINALIZATION_STAGES.BOOKING_SAVE,
      sourceError: error
    });
    if (paidFailureHandled) return;
    console.error('Booking creation error:', error);
    res.status(500).json({
      success: false,
      message: 'Error creating booking',
      error: process.env.NODE_ENV === 'development' ? error.message : 'Internal server error'
    });
  }
});

// GET /api/bookings/refund-status - Get refund status for a payment intent
router.get('/refund-status', async (req, res) => {
  try {
    const { paymentIntentId, email } = req.query;
    if (!paymentIntentId || !email) {
      return res.status(400).json({ success: false, message: 'paymentIntentId and email are required' });
    }
    const record = await PaymentFinalization.findOne({ paymentIntentId }).populate('cabinId', 'name');
    if (!record || record.guestEmail.toLowerCase() !== email.toLowerCase()) {
      return res.status(404).json({ success: false, message: 'Refund record not found' });
    }
    res.json({
      success: true,
      data: {
        status: record.status,
        amountCents: record.amountCents,
        currency: record.currency,
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
        checkInDateOnly: formatSofiaDateOnly(record.checkIn),
        checkOutDateOnly: formatSofiaDateOnly(record.checkOut),
        cabinName: record.cabinId?.name || null
      }
    });
  } catch (error) {
    console.error('Refund status error:', error);
    res.status(500).json({ success: false, message: 'Error retrieving refund status' });
  }
});

// POST /api/bookings/:id/purchase-tracking — verified guest only; browser payload + optional Meta CAPI retry (primary send is on booking confirm)
router.post('/:id/purchase-tracking', purchaseTrackingLimiter, validateId('id'), async (req, res) => {
  try {
    const email = (req.body?.email || '').trim().toLowerCase();
    if (!email) {
      return res.status(400).json({ success: false, message: 'email is required' });
    }

    const booking = await Booking.findById(req.params.id);
    if (!booking) {
      return res.status(404).json({ success: false, message: 'Booking not found' });
    }

    const bookingEmail = (booking.guestInfo?.email || '').trim().toLowerCase();
    if (!bookingEmail || bookingEmail !== email) {
      return res.status(403).json({ success: false, message: 'Email does not match this booking' });
    }

    if (booking.status !== 'confirmed') {
      return res.status(403).json({
        success: false,
        code: 'NOT_ELIGIBLE',
        message: 'Booking is not in a paid-confirmed state'
      });
    }

    await populateBookingForTracking(booking);
    const payload = buildPurchaseTrackingPayload(booking);

    if (booking.metaPurchaseSentAt) {
      return res.json({
        success: true,
        data: {
          ...payload,
          meta_capi_already_sent: true
        }
      });
    }

    const capi = await trySendMetaCapiPurchase(booking, {
      clientIp: req.ip,
      userAgent: req.get('user-agent')
    });

    if (!capi.skipped && !capi.ok) {
      console.error('[purchase-tracking] Meta CAPI failed', capi);
    }

    return res.json({
      success: true,
      data: {
        ...payload,
        meta_capi_sent: !capi.skipped && !!capi.ok,
        meta_capi_skipped: !!capi.skipped,
        meta_capi_will_retry: !capi.ok && !capi.skipped
      }
    });
  } catch (error) {
    console.error('Purchase tracking error:', error);
    res.status(500).json({
      success: false,
      message: 'Error processing purchase tracking',
      error: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
});

// GET /api/bookings/:id/confirmation — guest-facing confirmation read model (no raw cabinId assumptions)
router.get('/:id/confirmation', validateId('id'), async (req, res) => {
  try {
    const booking = await Booking.findById(req.params.id);

    if (!booking) {
      return res.status(404).json({
        success: false,
        message: 'Booking not found'
      });
    }

    if (booking.cabinId) {
      await booking.populate('cabinId', ENTITY_POPULATE_FIELDS);
    } else if (booking.cabinTypeId) {
      await booking.populate('cabinTypeId', ENTITY_POPULATE_FIELDS);
      await booking.populate('unitId', 'unitNumber displayName');
    }

    const confirmation = buildBookingConfirmation(booking, {
      queryEmail: req.query.email
    });

    res.json({
      success: true,
      data: { confirmation }
    });
  } catch (error) {
    console.error('Get booking confirmation error:', error);
    res.status(500).json({
      success: false,
      message: 'Error retrieving booking confirmation',
      error: process.env.NODE_ENV === 'development' ? error.message : 'Internal server error'
    });
  }
});

// GET /api/bookings/:id - Get booking details (requires guest email for PII access)
router.get('/:id', validateId('id'), async (req, res) => {
  try {
    const booking = await Booking.findById(req.params.id);

    if (!booking) {
      return res.status(404).json({
        success: false,
        message: 'Booking not found'
      });
    }

    if (booking.cabinId) {
      await booking.populate('cabinId', 'name description imageUrl location meetingPoint packingList arrivalGuideUrl safetyNotes emergencyContact arrivalWindowDefault transportCutoffs');
    } else if (booking.cabinTypeId) {
      await booking.populate('cabinTypeId', 'name description imageUrl location meetingPoint packingList arrivalGuideUrl safetyNotes emergencyContact arrivalWindowDefault transportCutoffs');
      await booking.populate('unitId', 'unitNumber displayName');
    }

    const bookingObj = booking.toObject();
    const { email } = req.query;
    const isOwner = email && email.toLowerCase() === (bookingObj.guestInfo?.email || '').toLowerCase();

    if (!isOwner && bookingObj.guestInfo) {
      const e = bookingObj.guestInfo.email || '';
      const [local, domain] = e.split('@');
      bookingObj.guestInfo.email = local ? `${local.slice(0, 3)}***@${domain || ''}` : '';
      const p = bookingObj.guestInfo.phone || '';
      bookingObj.guestInfo.phone = p.length > 4 ? `***${p.slice(-4)}` : '****';
    }

    if (bookingObj.checkIn) {
      bookingObj.checkInDateOnly = formatSofiaDateOnly(bookingObj.checkIn);
    }
    if (bookingObj.checkOut) {
      bookingObj.checkOutDateOnly = formatSofiaDateOnly(bookingObj.checkOut);
    }

    res.json({
      success: true,
      data: { booking: bookingObj }
    });

  } catch (error) {
    console.error('Get booking error:', error);
    res.status(500).json({
      success: false,
      message: 'Error retrieving booking',
      error: process.env.NODE_ENV === 'development' ? error.message : 'Internal server error'
    });
  }
});

// POST /api/bookings/:id/addon-request - Submit add-on request (Jeep/ATV/Horse/Guide)
router.post('/:id/addon-request', validateId('id'), [
  body('email').isEmail().normalizeEmail().withMessage('Valid email is required to verify booking ownership'),
  body('type').isIn(['jeep', 'atv', 'horse', 'guide']).withMessage('Valid add-on type is required'),
  body('date').optional().isISO8601().withMessage('Valid date is required'),
  body('timeWindow').optional().isString().withMessage('Time window must be a string'),
  body('pax').optional().isInt({ min: 1 }).withMessage('Number of people must be at least 1'),
  body('notes').optional().isLength({ max: 500 }).withMessage('Notes cannot exceed 500 characters')
], async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({
        success: false,
        message: 'Validation failed',
        errors: errors.array()
      });
    }

    const booking = await Booking.findById(req.params.id);
    if (!booking) {
      return res.status(404).json({
        success: false,
        message: 'Booking not found'
      });
    }

    const providedEmail = (req.body.email || '').toLowerCase();
    const bookingEmail = (booking.guestInfo?.email || '').toLowerCase();
    if (providedEmail !== bookingEmail) {
      return res.status(403).json({
        success: false,
        message: 'Email does not match this booking'
      });
    }

    const { type, date, pax, notes } = req.body;

    if (process.env.NODE_ENV === 'development') {
      console.log('Add-on request received:', { bookingId: booking._id, type, date, pax, notes });
    }

    // TODO: Store in database (could add addonRequests array to Booking model)
    // For now, just return success - admin can check logs or we can add email notification

    res.json({
      success: true,
      message: 'Add-on request submitted successfully. We will contact you soon.',
      data: {
        bookingId: booking._id,
        type,
        date,
        pax,
        notes
      }
    });

  } catch (error) {
    console.error('Add-on request error:', error);
    res.status(500).json({
      success: false,
      message: 'Error submitting add-on request',
      error: process.env.NODE_ENV === 'development' ? error.message : 'Internal server error'
    });
  }
});

module.exports = router;
module.exports.__setStripeClientForTesting = (client) => {
  stripe = client;
};
module.exports.__resetStripeClientForTesting = () => {
  stripe = createStripeClient();
};
module.exports.__setClaimBookingConfirmationSideEffectsForTesting = (fn) => {
  claimBookingConfirmationSideEffectsOnceImpl =
    typeof fn === 'function' ? fn : claimBookingConfirmationSideEffectsOnce;
};
module.exports.__resetClaimBookingConfirmationSideEffectsForTesting = () => {
  claimBookingConfirmationSideEffectsOnceImpl = claimBookingConfirmationSideEffectsOnce;
};
