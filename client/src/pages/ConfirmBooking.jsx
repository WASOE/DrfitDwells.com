import { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { useParams, useNavigate, useLocation, useSearchParams, Link } from 'react-router-dom';
import { X } from 'lucide-react';
import { getStripePromise } from '../lib/stripeClient';
import { Elements, PaymentElement, useStripe, useElements } from '@stripe/react-stripe-js';
import { cabinAPI, cabinTypeAPI, bookingAPI, stayAPI } from '../services/api';
import { CONFIRM_BOOKING_SIMPLE_KEY } from '../hooks/useBookingNavigation';
import ChangeDatesModal from '../components/booking/ChangeDatesModal';
import ChangeGuestsModal from '../components/booking/ChangeGuestsModal';
import PriceDetailsModal from '../components/booking/PriceDetailsModal';
import Seo from '../components/Seo';
import { daysBetweenDateOnly, formatDateOnlyLocal, parseDateOnlyLocal } from '../utils/dateOnly';
import { getAttributionPayload } from '../tracking/attribution';
import { trackFunnelEvent } from '../tracking/funnel';
import { getMetaClientContextPayload } from '../tracking/metaClientContext';
import { readGuestPromo, writeGuestPromo } from '../utils/guestPromo';
import { useSiteLanguage } from '../hooks/useSiteLanguage';
import { formatStayDayLong } from '../utils/localeDates';
import {
  LEGAL_ACCEPTANCE_ACTIVITY_RISK_VERSION,
  LEGAL_ACCEPTANCE_CANCELLATION_POLICY_CODE,
  LEGAL_ACCEPTANCE_CANCELLATION_POLICY_URL,
  LEGAL_ACCEPTANCE_CANCELLATION_POLICY_VERSION,
  LEGAL_ACCEPTANCE_CHECKBOX_2_TEXT,
  LEGAL_ACCEPTANCE_TERMS_VERSION
} from '../constants/legalAcceptance';
import enBookingLocale from '../i18n/locales/en/booking.json';
import bgBookingLocale from '../i18n/locales/bg/booking.json';
import { getListingCoverImage } from '../utils/listingGalleryUtils';
import { resolveAllowPets } from '../utils/stayPageContent';
import { calculateBaseLodgingPrice } from '../utils/lodgingPrice';
import { isCheckoutSessionV2Enabled } from '../utils/checkoutSessionV2Flags';
import {
  isFinalizeIntentPersistEnabled,
  isFinalizeIntentRequiredForPiEnabled
} from '../utils/finalizeIntentFlags';
import {
  evaluateCheckoutCapabilityCompatibility,
  getClientCheckoutCapabilitySnapshot,
  customerMessageForCheckoutCapability
} from '../utils/checkoutCapabilityHandshake';
import { attemptCheckoutStaleClientRecovery } from '../utils/appReleaseUpdate';
import {
  entityFromStayResolve,
  initialConfirmBookingEntity
} from '../utils/confirmBookingEntity';
import { isCheckoutRecoveryUxEnabled } from '../utils/checkoutRecoveryUxFlags';
import {
  readCheckoutRecoveryState,
  writeCheckoutRecoveryState,
  clearCheckoutRecoveryState
} from '../utils/checkoutRecoveryStorage';
import {
  isAmbiguousStripeConfirmation,
  mapStatusToPanelPhase,
  shouldHidePaymentControls,
  shouldStartPollingAfterBookingCreateFailure
} from '../utils/checkoutRecoveryFlow';
import { useCheckoutRecoveryPolling } from '../hooks/useCheckoutRecoveryPolling';
import CheckoutRecoveryPanel from '../components/booking/CheckoutRecoveryPanel';
import {
  buildCheckoutSessionV2BoundaryKey,
  clearCheckoutSessionV2Storage,
  getStoredCheckoutRecoveryToken,
  isSameCheckoutSessionV2Identity,
  readCheckoutSessionV2Storage,
  writeCheckoutSessionV2Storage
} from '../utils/checkoutSessionV2Storage';

const CHECKOUT_SESSION_KEY = 'confirm-booking-checkout-session';
const checkoutSessionV2Enabled = isCheckoutSessionV2Enabled();
const checkoutRecoveryUxEnabled = isCheckoutRecoveryUxEnabled();
const finalizeIntentPersistEnabled = isFinalizeIntentPersistEnabled();
const finalizeIntentRequiredForPiEnabled = isFinalizeIntentRequiredForPiEnabled();

export function resolveBookingPaymentState({
  recovering,
  skipCardPaymentUi,
  stripeEnabled,
  stripeAvailable,
  appliedVoucherCode,
  clientSecret,
  checkoutInitLoading,
  checkoutInitError
}) {
  if (recovering) return { kind: 'recovering', preparationError: checkoutInitError };
  if (checkoutInitError) {
    return {
      kind: 'preparation-failed',
      message: checkoutInitError,
      cardUnavailable: stripeEnabled === 'error' || (stripeEnabled === false && Boolean(clientSecret)) ||
        (stripeEnabled === true && !stripeAvailable)
    };
  }
  if (skipCardPaymentUi) return { kind: 'no-card-required' };
  if (stripeEnabled === null) return { kind: 'checking-capability' };
  if (stripeEnabled === 'error') return { kind: 'unavailable' };
  if (stripeEnabled === false) {
    if (clientSecret) return { kind: 'unavailable' };
    return { kind: appliedVoucherCode ? 'awaiting-initiation' : 'pay-on-arrival' };
  }
  if (stripeEnabled !== true || !stripeAvailable) return { kind: 'unavailable' };
  if (clientSecret) return { kind: 'collecting-payment' };
  return { kind: checkoutInitLoading ? 'preparing' : 'awaiting-initiation' };
}

/**
 * RP6A Correction 2/3 — concise checkout consent (links only; no detailed schedule).
 * Copy lives in locales/en|bg/booking.json — not hardcoded English.
 * Correction 3: checkbox1TextSnapshot is the same plain-text sentence for the active locale.
 */

/** Server-authoritative checkout policy identity; falls back to legacy v2 constants. */
export function resolveCheckoutCancellationPolicy(policy) {
  return {
    code: policy?.code || LEGAL_ACCEPTANCE_CANCELLATION_POLICY_CODE,
    version: policy?.version || LEGAL_ACCEPTANCE_CANCELLATION_POLICY_VERSION,
    url: policy?.url || LEGAL_ACCEPTANCE_CANCELLATION_POLICY_URL
  };
}

export const CONFIRM_TERMS_PATH = '/terms';
export const CONFIRM_CANCELLATION_POLICY_PATH = '/cancellation-policy';
export const CONFIRM_BOOKING_CONSENT_BEFORE_KEY = 'confirm.bookingConsentBefore';
export const CONFIRM_BOOKING_CONSENT_MIDDLE_KEY = 'confirm.bookingConsentMiddle';
export const CONFIRM_BOOKING_CONSENT_AFTER_KEY = 'confirm.bookingConsentAfter';
export const CONFIRM_TERMS_LINK_KEY = 'confirm.termsLink';
export const CONFIRM_CANCELLATION_POLICY_LINK_KEY = 'confirm.cancellationPolicyLink';

/**
 * Plain-text Terms/Cancellation consent for the active locale (no anchor markup).
 * Built from the same confirm.* fragments as the visible checkout sentence.
 * The shared legalAcceptance checkbox-1 constant is intentionally unused for this payload.
 */
export function buildTermsConsentPlainText(language) {
  const confirm =
    language === 'bg' ? bgBookingLocale.confirm : enBookingLocale.confirm;
  return (
    confirm.bookingConsentBefore +
    confirm.termsLink +
    confirm.bookingConsentMiddle +
    confirm.cancellationPolicyLink +
    confirm.bookingConsentAfter
  );
}

/** Same sentence via live i18n `t` (must match buildTermsConsentPlainText for the active lng). */
export function buildTermsConsentPlainTextFromT(t) {
  return (
    t(CONFIRM_BOOKING_CONSENT_BEFORE_KEY) +
    t(CONFIRM_TERMS_LINK_KEY) +
    t(CONFIRM_BOOKING_CONSENT_MIDDLE_KEY) +
    t(CONFIRM_CANCELLATION_POLICY_LINK_KEY) +
    t(CONFIRM_BOOKING_CONSENT_AFTER_KEY)
  );
}

export const V2_CHECKOUT_CONFIG_MISMATCH_MESSAGE =
  'Checkout is misconfigured (server did not return a checkout session). Please refresh or contact support.';

export const V2_CHECKOUT_RETRY_PAYMENT_MESSAGE =
  'Your payment session was refreshed. Please tap Continue to secure payment again.';

export const V2_CHECKOUT_RESTART_MESSAGE =
  'Your checkout session expired or changed. Please tap Continue to secure payment to start again.';

const V2_CHECKOUT_RESTART_ERROR_CODES = new Set([
  'CHECKOUT_SESSION_EXPIRED',
  'CHECKOUT_SESSION_SUPERSEDED',
  'COMMERCIAL_BOUNDARY_CHANGED',
  // These two codes tell the guest (via mapPaymentPreparationErrorMessage) to
  // refresh/start a new checkout, but without this classification the client
  // kept retrying with the same stale checkoutId/sessionVersion and looped on
  // 409s forever with no working "Continue to secure payment" recovery path.
  'FINALIZE_INTENT_IMMUTABLE',
  'FINALIZE_INTENT_SESSION_VERSION_CONFLICT',
  // A checkoutId the client is holding (e.g. restored from localStorage after
  // the server-side session expired/was purged, or otherwise no longer valid)
  // can never succeed again with the same identity. Without restarting here,
  // every subsequent click resubmits the same dead checkoutId and reproduces
  // the exact same "Continue to secure payment" dead-CTA failure class as
  // FINALIZE_INTENT_IMMUTABLE/SESSION_VERSION_CONFLICT above.
  'CHECKOUT_SESSION_NOT_FOUND',
  'INVALID_CHECKOUT_ID'
]);

const V2_CHECKOUT_CLEAR_PAYMENT_KEEP_SESSION_CODES = new Set([
  'STALE_CLIENT_SECRET',
  'SUPERSEDED_PAYMENT_INTENT',
  'CANONICAL_PAYMENT_INTENT_MISMATCH'
]);

const V2_CHECKOUT_CLEAR_SECRET_KEEP_CHECKOUT_CODES = new Set([
  'CHECKOUT_SESSION_CONCURRENCY_CONFLICT',
  'VOUCHER_PAYMENT_INTENT_ATTACH_FAILED',
  'CHECKOUT_SESSION_NOT_USABLE'
]);

function createCheckoutId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `chk_${Date.now()}_${Math.random().toString(36).slice(2, 12)}`;
}

function buildCheckoutAttemptKey({ bookingEntityType, bookingEntityId, checkIn, checkOut, adults, children }) {
  const inDate = checkIn ? formatDateOnlyLocal(checkIn) : '';
  const outDate = checkOut ? formatDateOnlyLocal(checkOut) : '';
  return [bookingEntityType || '', bookingEntityId || '', inDate, outDate, adults ?? '', children ?? ''].join('|');
}

export function readLegacyCheckoutSession(attemptKey) {
  if (!attemptKey) return null;
  try {
    const raw = sessionStorage.getItem(CHECKOUT_SESSION_KEY);
    const parsed = raw ? JSON.parse(raw) : null;
    if (
      parsed &&
      parsed.attemptKey === attemptKey &&
      typeof parsed.checkoutId === 'string' &&
      parsed.checkoutId.trim().length > 0
    ) {
      return parsed.checkoutId.trim();
    }
  } catch {
    // ignore storage parse errors
  }
  return null;
}

export function validateV2CreatePaymentIntentResponse(data) {
  if (!data || data.flowVersion !== 'v2') {
    return { ok: false, error: V2_CHECKOUT_CONFIG_MISMATCH_MESSAGE };
  }
  const checkoutId = typeof data.checkoutId === 'string' ? data.checkoutId.trim() : '';
  if (!checkoutId) {
    return { ok: false, error: V2_CHECKOUT_CONFIG_MISMATCH_MESSAGE };
  }
  const recoveryToken =
    typeof data.recoveryToken === 'string' && data.recoveryToken.trim()
      ? data.recoveryToken.trim()
      : null;
  return recoveryToken
    ? { ok: true, checkoutId, recoveryToken }
    : { ok: true, checkoutId };
}

export function buildV2StorageRecordFromPaymentResponse(data, commercialBoundaryKey) {
  const noPaymentRequired = Boolean(data.noPaymentRequired);
  const record = {
    checkoutId: String(data.checkoutId).trim(),
    commercialBoundaryKey,
    quoteSnapshotHash: String(data.quoteSnapshotHash || '').trim(),
    sessionVersion: Number(data.sessionVersion) || 1,
    canonicalPaymentIntentId: data.canonicalPaymentIntentId || null,
    clientSecretPresent: Boolean(data.clientSecret) && !noPaymentRequired,
    voucherRedemptionId: data.voucherRedemptionId || data.redemptionId || null,
    stripeAmountCents: Number(data.stripeAmountCents) || 0,
    noPaymentRequired
  };
  if (typeof data.recoveryToken === 'string' && data.recoveryToken.trim()) {
    record.recoveryToken = data.recoveryToken.trim();
  }
  return record;
}

export function shouldBlockCardPaymentPrecheck(
  serverQuote,
  { noPaymentRequired, fullVoucherCoverage, checkoutSessionV2Enabled: v2Enabled = checkoutSessionV2Enabled }
) {
  if (!serverQuote) return true;
  if (v2Enabled && (noPaymentRequired || fullVoucherCoverage)) {
    return false;
  }
  return serverQuote.totalPrice < 0.5;
}

/**
 * Normalized pricing outcome from POST /bookings/quote (used for dedupe + display helpers).
 */
export function normalizeBookingQuoteOutcome(quote) {
  if (!quote || typeof quote !== 'object') return null;

  const totalPrice = Number(quote.totalPrice);
  const subtotalPrice = Number(quote.subtotalPrice);
  const discountAmount = Number(quote.discountAmount ?? 0);
  const voucherAppliedCents = Number(quote.voucherAppliedCents ?? 0);
  const remainingDueCents =
    quote.remainingDueCents != null && Number.isFinite(Number(quote.remainingDueCents))
      ? Number(quote.remainingDueCents)
      : Math.round((Number.isFinite(totalPrice) ? totalPrice : 0) * 100);

  return {
    subtotalPrice: Number.isFinite(subtotalPrice) ? subtotalPrice : null,
    discountAmount: Number.isFinite(discountAmount) ? discountAmount : 0,
    totalPrice: Number.isFinite(totalPrice) ? totalPrice : null,
    promoApplied: Boolean(quote.promo?.applied),
    promoInvalidReason: quote.promo?.invalidReason || null,
    voucherAppliedCents: Number.isFinite(voucherAppliedCents) ? voucherAppliedCents : 0,
    remainingDueCents,
    fullVoucherCoverage: Boolean(quote.fullVoucherCoverage),
    voucherMessage: quote.voucherMessage || null
  };
}

export function isSameBookingQuoteOutcome(prev, next) {
  if (prev === next) return true;
  if (!prev || !next) return false;

  const a = normalizeBookingQuoteOutcome(prev);
  const b = normalizeBookingQuoteOutcome(next);
  if (!a || !b) return false;

  return (
    a.subtotalPrice === b.subtotalPrice &&
    a.discountAmount === b.discountAmount &&
    a.totalPrice === b.totalPrice &&
    a.promoApplied === b.promoApplied &&
    a.promoInvalidReason === b.promoInvalidReason &&
    a.voucherAppliedCents === b.voucherAppliedCents &&
    a.remainingDueCents === b.remainingDueCents &&
    a.fullVoucherCoverage === b.fullVoucherCoverage &&
    a.voucherMessage === b.voucherMessage
  );
}

export function mergeServerQuoteUpdate(prev, next) {
  if (!next) return next;
  if (prev && isSameBookingQuoteOutcome(prev, next)) return prev;
  return next;
}

export function resolveAmountDueTodayCents(serverQuote, fallbackTotalEuros = 0) {
  if (!serverQuote) {
    return Math.max(0, Math.round(Number(fallbackTotalEuros || 0) * 100));
  }
  if (serverQuote.remainingDueCents != null && Number.isFinite(Number(serverQuote.remainingDueCents))) {
    return Math.max(0, Number(serverQuote.remainingDueCents));
  }
  const total = Number(serverQuote.totalPrice ?? fallbackTotalEuros ?? 0);
  return Math.max(0, Math.round((Number.isFinite(total) ? total : 0) * 100));
}

export function extractCheckoutApiErrorCode(err) {
  return err?.response?.data?.code || err?.response?.data?.error?.code || err?.code || null;
}

export function classifyV2CheckoutInitError(code) {
  if (!code) {
    return { kind: 'unknown' };
  }
  if (V2_CHECKOUT_RESTART_ERROR_CODES.has(code)) {
    return { kind: 'restart' };
  }
  if (V2_CHECKOUT_CLEAR_PAYMENT_KEEP_SESSION_CODES.has(code)) {
    return { kind: 'clearPaymentKeepCheckout' };
  }
  if (V2_CHECKOUT_CLEAR_SECRET_KEEP_CHECKOUT_CODES.has(code)) {
    return { kind: 'clearSecretKeepCheckout' };
  }
  return { kind: 'unknown' };
}

export function getV2CheckoutInitErrorHandling(code) {
  const { kind } = classifyV2CheckoutInitError(code);
  if (kind === 'restart') {
    return {
      kind,
      message: V2_CHECKOUT_RESTART_MESSAGE,
      clearAll: true,
      clearPaymentIdentity: true,
      clearClientSecret: true
    };
  }
  if (kind === 'clearPaymentKeepCheckout') {
    return {
      kind,
      message: V2_CHECKOUT_RETRY_PAYMENT_MESSAGE,
      clearAll: false,
      clearPaymentIdentity: true,
      clearClientSecret: true
    };
  }
  if (kind === 'clearSecretKeepCheckout') {
    return {
      kind,
      message: V2_CHECKOUT_RETRY_PAYMENT_MESSAGE,
      clearAll: false,
      clearPaymentIdentity: false,
      clearClientSecret: true
    };
  }
  return {
    kind: 'unknown',
    message: null,
    clearAll: false,
    clearPaymentIdentity: false,
    clearClientSecret: false
  };
}

export function buildV2CheckoutIdentity({ checkoutId, canonicalPaymentIntentId, quoteSnapshotHash }) {
  return {
    checkoutId: typeof checkoutId === 'string' ? checkoutId.trim() : '',
    canonicalPaymentIntentId: canonicalPaymentIntentId || null,
    quoteSnapshotHash: typeof quoteSnapshotHash === 'string' ? quoteSnapshotHash.trim() : ''
  };
}

export function buildV2PaymentElementKey({ checkoutId, canonicalPaymentIntentId, quoteSnapshotHash }) {
  const id = typeof checkoutId === 'string' ? checkoutId.trim() : '';
  if (!id) {
    return null;
  }
  const pi = canonicalPaymentIntentId || '';
  const hash = typeof quoteSnapshotHash === 'string' ? quoteSnapshotHash.trim() : '';
  return `${id}:${pi}:${hash}`;
}

export function shouldReuseV2ClientSecret({
  currentIdentity,
  nextIdentity,
  idempotentReplay,
  clientSecret
}) {
  if (!clientSecret || !idempotentReplay) {
    return false;
  }
  return isSameCheckoutSessionV2Identity(currentIdentity, nextIdentity);
}

export const V2_REDIRECT_PI_MISMATCH_MESSAGE =
  'Payment session changed. Please try payment again.';

export function shouldHandleRedirectAsV2({
  checkoutSessionV2Enabled: v2Enabled = checkoutSessionV2Enabled,
  paymentIntentId,
  redirectStatus
}) {
  return Boolean(v2Enabled && paymentIntentId && redirectStatus === 'succeeded');
}

export function buildV2PendingCheckoutPayload(base, v2Fields) {
  return {
    ...base,
    flowVersion: 'v2',
    checkoutId: v2Fields.checkoutId,
    canonicalPaymentIntentId: v2Fields.canonicalPaymentIntentId || null,
    quoteSnapshotHash: v2Fields.quoteSnapshotHash || '',
    noPaymentRequired: Boolean(v2Fields.noPaymentRequired),
    voucherRedemptionId: v2Fields.voucherRedemptionId || undefined
  };
}

export function validateV2RedirectPaymentIntent({ pending, urlPaymentIntentId }) {
  if (!pending || pending.flowVersion !== 'v2') {
    return { ok: false, reason: 'not_v2_pending' };
  }
  if (pending.noPaymentRequired) {
    return { ok: false, reason: 'no_payment_required' };
  }
  const pendingCheckoutId = typeof pending.checkoutId === 'string' ? pending.checkoutId.trim() : '';
  const canonical =
    typeof pending.canonicalPaymentIntentId === 'string'
      ? pending.canonicalPaymentIntentId.trim()
      : '';
  const urlPi = typeof urlPaymentIntentId === 'string' ? urlPaymentIntentId.trim() : '';
  if (!pendingCheckoutId) {
    return { ok: false, reason: 'missing_checkout_id' };
  }
  if (!canonical) {
    return { ok: false, reason: 'missing_canonical_pi' };
  }
  if (!urlPi || urlPi !== canonical) {
    return { ok: false, reason: 'pi_mismatch' };
  }
  return {
    ok: true,
    reason: null,
    checkoutId: pendingCheckoutId,
    paymentIntentId: urlPi
  };
}

export function buildRedirectBookingPayloadFromPending(
  pending,
  paymentIntentId,
  { routeId, language, attribution, metaClientContext, cancellationPolicy = null }
) {
  const fd = pending.formData || {};
  const acceptedPolicy = resolveCheckoutCancellationPolicy(cancellationPolicy || pending.legalCancellationPolicy);
  const bookingData = {
    checkIn: pending.checkIn,
    checkOut: pending.checkOut,
    adults: pending.adults ?? 2,
    children: pending.children ?? 0,
    paymentIntentId,
    experienceKeys: (pending.experiences || []).map((e) => e.key).filter(Boolean),
    guestInfo: {
      firstName: fd.firstName || '',
      lastName: fd.lastName || '',
      email: fd.email || '',
      phone: fd.phone || ''
    },
    specialRequests: fd.specialRequests || '',
    quoteDeliveryRequested: false,
    bookingReminderConsent: false,
    marketingConsent: false,
    legalAcceptance: {
      acceptedTermsAndCancellation: !!fd.agreedToTerms,
      acceptedActivityRisk: !!fd.agreedToActivityRisk,
      termsVersion: LEGAL_ACCEPTANCE_TERMS_VERSION,
      activityRiskVersion: LEGAL_ACCEPTANCE_ACTIVITY_RISK_VERSION,
      cancellationPolicyCode: acceptedPolicy.code,
      cancellationPolicyVersion: acceptedPolicy.version,
      cancellationPolicyUrl: acceptedPolicy.url,
      checkbox1TextSnapshot: buildTermsConsentPlainText(language),
      checkbox2TextSnapshot: LEGAL_ACCEPTANCE_CHECKBOX_2_TEXT,
      locale: language || undefined
    },
    metaClientContext: metaClientContext || undefined,
    checkoutId: pending.checkoutId,
    voucherRedemptionId: pending.voucherRedemptionId || undefined,
    ...(pending.voucherCode ? { voucherCode: pending.voucherCode } : {}),
    ...(pending.promoCode ? { promoCode: pending.promoCode } : {}),
    ...(attribution && Object.values(attribution).some(Boolean) ? { attribution } : {})
  };
  if ((pending.bookingEntityType || 'cabin') === 'cabinType') {
    bookingData.cabinTypeId = pending.bookingEntityId || pending.cabinId;
  } else {
    bookingData.cabinId = pending.bookingEntityId || pending.cabinId || routeId;
  }
  return bookingData;
}

export function resolveV2ClientSecretAfterPaymentIntent({
  currentIdentity,
  responseData,
  checkoutId,
  existingClientSecret
}) {
  const nextIdentity = buildV2CheckoutIdentity({
    checkoutId,
    canonicalPaymentIntentId: responseData.canonicalPaymentIntentId,
    quoteSnapshotHash: responseData.quoteSnapshotHash
  });
  const reuse = shouldReuseV2ClientSecret({
    currentIdentity,
    nextIdentity,
    idempotentReplay: Boolean(responseData.idempotentReplay),
    clientSecret: existingClientSecret
  });
  if (reuse) {
    return {
      clientSecret: existingClientSecret,
      nextIdentity,
      reused: true
    };
  }
  return {
    clientSecret: responseData.clientSecret || null,
    nextIdentity,
    reused: false
  };
}

export function restoreV2SessionFieldsFromStorage(stored) {
  if (!stored) {
    return {
      checkoutId: null,
      canonicalPaymentIntentId: null,
      quoteSnapshotHash: '',
      sessionVersion: 1,
      voucherRedemptionId: null,
      stripeAmountCents: 0,
      noPaymentRequired: false,
      recoveryToken: null
    };
  }
  return {
    checkoutId: stored.checkoutId,
    canonicalPaymentIntentId: stored.canonicalPaymentIntentId,
    quoteSnapshotHash: stored.quoteSnapshotHash || '',
    sessionVersion: stored.sessionVersion || 1,
    voucherRedemptionId: stored.voucherRedemptionId,
    stripeAmountCents: stored.stripeAmountCents || 0,
    noPaymentRequired: Boolean(stored.noPaymentRequired),
    recoveryToken: stored.recoveryToken || null
  };
}

export const V2_NO_PAYMENT_MISSING_CHECKOUT_MESSAGE =
  'Checkout session is missing. Please refresh payment and try again.';

export function shouldAllowV2NoPaymentSubmit({
  checkoutSessionV2Enabled: v2Enabled = checkoutSessionV2Enabled,
  noPaymentRequired,
  checkoutId
}) {
  if (!v2Enabled || !noPaymentRequired) {
    return { allowed: false, reason: 'not_v2_no_payment' };
  }
  const id = typeof checkoutId === 'string' ? checkoutId.trim() : '';
  if (!id) {
    return { allowed: false, reason: 'missing_checkout_id' };
  }
  return { allowed: true, reason: null, checkoutId: id };
}

export function buildCreateBookingPayload({
  bookingEntityType,
  bookingEntityId,
  checkIn,
  checkOut,
  adults,
  children,
  selectedExpKeys,
  formData,
  checkoutId,
  voucherRedemptionId,
  lockedPromoCode,
  appliedVoucherCode,
  language,
  paymentIntentId = null,
  attribution = null,
  metaClientContext = null,
  cancellationPolicy = null
}) {
  const acceptedPolicy = resolveCheckoutCancellationPolicy(cancellationPolicy);
  const bookingData = {
    checkIn: formatDateOnlyLocal(checkIn),
    checkOut: formatDateOnlyLocal(checkOut),
    adults,
    children,
    experienceKeys: Array.from(selectedExpKeys),
    guestInfo: {
      firstName: formData.firstName.trim(),
      lastName: formData.lastName.trim(),
      email: formData.email.trim(),
      phone: formData.phone.trim()
    },
    specialRequests: formData.specialRequests.trim(),
    quoteDeliveryRequested: false,
    bookingReminderConsent: false,
    marketingConsent: false,
    legalAcceptance: {
      acceptedTermsAndCancellation: !!formData.agreedToTerms,
      acceptedActivityRisk: !!formData.agreedToActivityRisk,
      termsVersion: LEGAL_ACCEPTANCE_TERMS_VERSION,
      activityRiskVersion: LEGAL_ACCEPTANCE_ACTIVITY_RISK_VERSION,
      cancellationPolicyCode: acceptedPolicy.code,
      cancellationPolicyVersion: acceptedPolicy.version,
      cancellationPolicyUrl: acceptedPolicy.url,
      checkbox1TextSnapshot: buildTermsConsentPlainText(language),
      checkbox2TextSnapshot: LEGAL_ACCEPTANCE_CHECKBOX_2_TEXT,
      locale: language || undefined
    },
    checkoutId,
    voucherRedemptionId: voucherRedemptionId || undefined,
    metaClientContext: metaClientContext || undefined,
    ...(attribution && Object.values(attribution).some(Boolean) ? { attribution } : {})
  };
  if (bookingEntityType === 'cabinType') {
    bookingData.cabinTypeId = bookingEntityId;
  } else {
    bookingData.cabinId = bookingEntityId;
  }
  if (paymentIntentId) {
    bookingData.paymentIntentId = paymentIntentId;
  }
  if (lockedPromoCode) {
    bookingData.promoCode = lockedPromoCode;
  }
  if (appliedVoucherCode) {
    bookingData.voucherCode = appliedVoucherCode;
  }
  return bookingData;
}

/**
 * Client payload for finalizeIntent persistence. Server owns capturedAt, IP, hash.
 */
export function buildFinalizeIntentClientPayload({
  formData,
  selectedExpKeys,
  language,
  attribution = null,
  metaClientContext = null,
  expectedSessionVersion = null,
  cancellationPolicy = null,
  tripType = null,
  customTripType = null,
  transportMethod = null,
  romanticSetup = false
}) {
  const acceptedPolicy = resolveCheckoutCancellationPolicy(cancellationPolicy);
  return {
    guestInfo: {
      firstName: formData.firstName.trim(),
      lastName: formData.lastName.trim(),
      email: formData.email.trim(),
      phone: formData.phone.trim()
    },
    specialRequests: formData.specialRequests?.trim() || '',
    legalAcceptance: {
      acceptedTermsAndCancellation: !!formData.agreedToTerms,
      acceptedActivityRisk: !!formData.agreedToActivityRisk,
      termsVersion: LEGAL_ACCEPTANCE_TERMS_VERSION,
      activityRiskVersion: LEGAL_ACCEPTANCE_ACTIVITY_RISK_VERSION,
      cancellationPolicyCode: acceptedPolicy.code,
      cancellationPolicyVersion: acceptedPolicy.version,
      cancellationPolicyUrl: acceptedPolicy.url,
      checkbox1TextSnapshot: buildTermsConsentPlainText(language),
      checkbox2TextSnapshot: LEGAL_ACCEPTANCE_CHECKBOX_2_TEXT,
      locale: language || undefined
    },
    consents: {
      quoteDeliveryRequested: false,
      bookingReminderConsent: false,
      marketingConsent: false
    },
    experienceKeys: Array.from(selectedExpKeys),
    tripType: tripType || null,
    customTripType: customTripType || null,
    transportMethod: transportMethod || null,
    romanticSetup: !!romanticSetup,
    attribution: attribution || undefined,
    metaClientContext: metaClientContext || undefined,
    ...(expectedSessionVersion != null ? { expectedSessionVersion } : {})
  };
}

export function shouldPersistFinalizeIntent({
  checkoutSessionV2Enabled: v2Enabled = checkoutSessionV2Enabled,
  persistEnabled = finalizeIntentPersistEnabled,
  requiredForPiEnabled = finalizeIntentRequiredForPiEnabled
} = {}) {
  return Boolean(v2Enabled && (persistEnabled || requiredForPiEnabled));
}

export function clearCheckoutStorageAfterSuccessfulBooking({
  checkoutSessionV2Enabled: v2Enabled = checkoutSessionV2Enabled
} = {}) {
  try {
    sessionStorage.removeItem(CONFIRM_BOOKING_SIMPLE_KEY);
    sessionStorage.removeItem('confirm-booking-pending');
    sessionStorage.removeItem(CHECKOUT_SESSION_KEY);
    if (v2Enabled) {
      clearCheckoutSessionV2Storage();
    }
  } catch {
    // ignore storage failures
  }
}

export function mapPaymentPreparationErrorMessage(err, fallback) {
  const code = extractCheckoutApiErrorCode(err);
  if (
    code === 'FINALIZE_INTENT_REQUIRED' ||
    code === 'FINALIZE_INTENT_MISSING' ||
    code === 'FINALIZE_INTENT_HASH_MISMATCH' ||
    code === 'FINALIZE_INTENT_METADATA_SYNC_FAILED' ||
    code === 'FINALIZE_INTENT_PERSIST_DISABLED'
  ) {
    return 'We couldn’t prepare the secure payment form. Please try again.';
  }
  if (code === 'FINALIZE_INTENT_INVALID') {
    return 'Please check your guest details and legal acknowledgments, then try again.';
  }
  if (code === 'FINALIZE_INTENT_IMMUTABLE') {
    return 'Your booking details were already locked for payment. Please refresh and continue, or start a new checkout if you need to change them.';
  }
  if (code === 'FINALIZE_INTENT_SESSION_VERSION_CONFLICT') {
    return 'This checkout was updated elsewhere. Please refresh and try again.';
  }
  const raw = err?.response?.data?.message || err?.message || '';
  if (
    typeof raw === 'string' &&
    (/finalizeIntent/i.test(raw) ||
      /FINALIZE_INTENT/i.test(raw) ||
      /Missing or invalid field/i.test(raw) ||
      /mongoose/i.test(raw) ||
      /stack/i.test(raw) ||
      /client_secret/i.test(raw))
  ) {
    return fallback || 'We couldn’t prepare the secure payment form. Please try again.';
  }
  const v2Handling = getV2CheckoutInitErrorHandling(code);
  if (v2Handling.message) return v2Handling.message;
  return fallback || 'We couldn’t prepare the secure payment form. Please try again.';
}

const PAYMENT_PREP_MAX_ATTEMPTS = 3;
const PAYMENT_PREP_RETRY_DELAY_MS = 400;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function shouldRetryPaymentPreparation(err) {
  const status = err?.response?.status;
  const code = extractCheckoutApiErrorCode(err);
  // Validation / identity conflicts are not transient.
  if (
    code === 'FINALIZE_INTENT_INVALID' ||
    code === 'FINALIZE_INTENT_IMMUTABLE' ||
    code === 'FINALIZE_INTENT_SESSION_VERSION_CONFLICT' ||
    code === 'COMMERCIAL_BOUNDARY_CHANGED' ||
    code === 'CHECKOUT_SESSION_SUPERSEDED' ||
    code === 'CHECKOUT_SESSION_EXPIRED'
  ) {
    return false;
  }
  // FINALIZE_INTENT_REQUIRED is only retryable after adopting a server checkoutId
  // (handled by the caller). Do not retry blindly — that creates orphan sessions.
  if (code === 'FINALIZE_INTENT_REQUIRED') {
    const adoptedId =
      err?.response?.data?.details?.checkoutId ||
      err?.response?.data?.checkoutId ||
      null;
    return Boolean(adoptedId && String(adoptedId).trim());
  }
  if (status == null) return true;
  if (status === 429 || status >= 500) return true;
  if (status === 409 && code === 'CHECKOUT_SESSION_CONCURRENCY_CONFLICT') return true;
  return false;
}

export function adoptCheckoutIdentityFromError(err, current = {}) {
  const details = err?.response?.data?.details || {};
  const nextCheckoutId =
    (typeof details.checkoutId === 'string' && details.checkoutId.trim()) ||
    (typeof err?.response?.data?.checkoutId === 'string' && err.response.data.checkoutId.trim()) ||
    current.checkoutId ||
    null;
  const rawVersion = details.sessionVersion ?? current.sessionVersion ?? null;
  const nextSessionVersion = Number.isFinite(Number(rawVersion)) ? Number(rawVersion) : current.sessionVersion;
  const recoveryToken =
    typeof details.recoveryToken === 'string' && details.recoveryToken.trim()
      ? details.recoveryToken.trim()
      : null;
  const result = {
    checkoutId: nextCheckoutId,
    sessionVersion: nextSessionVersion,
    adopted: Boolean(nextCheckoutId && nextCheckoutId !== current.checkoutId)
  };
  if (recoveryToken) result.recoveryToken = recoveryToken;
  return result;
}

/** Map FINALIZE_INTENT_INVALID field paths to confirm-booking form element ids. */
export function resolveFinalizeIntentInvalidFocusTarget(err) {
  const field = err?.response?.data?.details?.field || err?.details?.field || '';
  const normalized = String(field);
  if (normalized.includes('phone')) return 'confirm-phone';
  if (normalized.includes('email')) return 'confirm-email';
  if (normalized.includes('firstName')) return 'confirm-first-name';
  if (normalized.includes('lastName')) return 'confirm-last-name';
  if (normalized.includes('acceptedTerms') || normalized.includes('termsVersion') || normalized.includes('checkbox1')) {
    return 'confirm-agreed-to-terms';
  }
  if (normalized.includes('acceptedActivityRisk') || normalized.includes('activityRisk') || normalized.includes('checkbox2')) {
    return 'confirm-agreed-to-activity-risk';
  }
  if (normalized.includes('guestInfo')) return 'confirm-first-name';
  return null;
}

export function focusCheckoutValidationField(fieldId) {
  if (!fieldId || typeof document === 'undefined') return false;
  const el = document.getElementById(fieldId);
  if (!el) return false;
  try {
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
  } catch {
    // ignore scroll failures
  }
  if (typeof el.focus === 'function') {
    try {
      el.focus({ preventScroll: true });
    } catch {
      el.focus();
    }
  }
  return true;
}

export function mapCreateBookingErrorMessage(err, fallback) {
  const prepMessage = mapPaymentPreparationErrorMessage(err, null);
  if (
    prepMessage &&
    extractCheckoutApiErrorCode(err) &&
    String(extractCheckoutApiErrorCode(err)).startsWith('FINALIZE_INTENT')
  ) {
    return prepMessage;
  }
  const code = extractCheckoutApiErrorCode(err);
  const v2Handling = getV2CheckoutInitErrorHandling(code);
  if (v2Handling.message) {
    return v2Handling.message;
  }
  if (code === 'PAYMENT_INTENT_ALREADY_USED') {
    return 'This payment has already been processed. We couldn\'t create another booking from the same payment. If you were charged, please check your booking confirmation email or contact support with your payment reference.';
  }
  if (code === 'PAYMENT_PROCESSING') {
    return 'We are still confirming your payment. Please do not pay again; we will show the status here.';
  }
  if (code === 'PAYMENT_NOT_CAPTURED') {
    return 'Your payment was not captured. No completed charge was recorded for this attempt.';
  }
  if (code === 'CHECKOUT_ID_CONFLICT') {
    return 'We already received this booking attempt. Please refresh to view the latest result.';
  }
  return mapPaymentPreparationErrorMessage(
    err,
    err?.response?.data?.message || err?.message || fallback
  );
}

const DEFAULT_EXPERIENCES = [
  { key: 'atv_pickup', name: 'ATV pickup', price: 70, unit: 'flat_per_stay' },
  { key: 'horse_riding', name: 'Horse riding', price: 70, unit: 'per_guest' },
  { key: 'jeep_transfer', name: 'Jeep transfer', price: 60, unit: 'flat_per_stay' }
];

function normalizeSrc(u) {
  if (!u) return '';
  if (/^https?:\/\//i.test(u)) return u;
  if (u.startsWith('/')) return u;
  return `/uploads/cabins/${u}`;
}

function PaymentFormInner({
  onSubmit,
  loading,
  precheckDisabled = false,
  precheckMessages = [],
  onPaymentElementReady,
  onPaymentElementLoadError
}) {
  const { t } = useTranslation('booking');
  const stripe = useStripe();
  const elements = useElements();

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (!stripe || !elements) return;
    await onSubmit(stripe, elements);
  };

  const submitDisabled = !stripe || loading || precheckDisabled;
  const disabledReasons = useMemo(() => {
    const m = [...precheckMessages];
    if (!stripe) {
      m.push('The secure card form is not ready yet (Stripe is still loading).');
    }
    return m;
  }, [precheckMessages, stripe]);

  return (
    <form onSubmit={handleSubmit} className="space-y-4">
      <PaymentElement
        onReady={() => onPaymentElementReady?.()}
        onLoadError={(event) => {
          onPaymentElementLoadError?.(event);
        }}
      />
      <button
        type="submit"
        disabled={submitDisabled}
        className="w-full h-12 rounded-xl bg-[#81887A] text-white font-semibold hover:opacity-95 disabled:opacity-50 disabled:cursor-not-allowed"
      >
        {loading ? t('confirm.processingPayment') : t('cta.confirmAndPay')}
      </button>
      {submitDisabled && !loading ? (
        <div className="space-y-1 text-sm text-gray-700" role="status" aria-live="polite">
          {disabledReasons.map((msg, i) => (
            <p key={i}>{msg}</p>
          ))}
        </div>
      ) : null}
    </form>
  );
}

export function SplitPaymentChoiceOptions({
  offer,
  paymentChoice = 'full',
  fullAmountCents,
  consentAccepted = false,
  onPaymentChoiceChange,
  onConsentChange
}) {
  if (!offer) return null;
  const euros = (cents) =>
    (Number(cents || 0) / 100).toLocaleString(undefined, {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2
    });
  return (
    <div className="mb-5 space-y-3" role="radiogroup" aria-label="Payment options">
      <label className="flex gap-3 p-3 rounded-lg border border-gray-200 cursor-pointer max-w-xl">
        <input
          type="radio"
          name="paymentChoice"
          checked={paymentChoice === 'full'}
          onChange={() => onPaymentChoiceChange?.('full')}
          className="mt-1"
        />
        <span className="text-sm text-gray-800 leading-relaxed">
          <span className="font-medium block">Pay in full</span>
          <span className="text-gray-600">€{euros(fullAmountCents || offer.totalCents)} today</span>
        </span>
      </label>
      <label className="flex gap-3 p-3 rounded-lg border border-gray-200 cursor-pointer max-w-xl">
        <input
          type="radio"
          name="paymentChoice"
          checked={paymentChoice === 'split'}
          onChange={() => onPaymentChoiceChange?.('split')}
          className="mt-1"
        />
        <span className="text-sm text-gray-800 leading-relaxed">
          <span className="font-medium block">
            Reserve with €{euros(offer.installments?.[0]?.amountCents)} today
          </span>
          <span className="text-gray-600 block mt-1">{offer.stayCreditProtectionText}</span>
          <span className="text-gray-600 block mt-1">
            Same total €{euros(offer.totalCents)}. Remaining installment
            {offer.installments?.length > 2 ? 's' : ''} charged automatically on the scheduled date
            {offer.installments?.length > 2 ? 's' : ''}.
          </span>
          {(offer.installments || [])
            .filter((installment) => installment.sequence > 1)
            .map((installment) => (
              <span key={installment.sequence} className="block text-gray-600 mt-1">
                €{euros(installment.amountCents)} on {installment.dueAtDateOnly}
              </span>
            ))}
        </span>
      </label>
      {paymentChoice === 'split' ? (
        <label className="flex gap-3 p-3 rounded-lg bg-stone-50 border border-stone-200 cursor-pointer max-w-xl">
          <input
            type="checkbox"
            checked={consentAccepted}
            onChange={(event) => onConsentChange?.(event.target.checked)}
            className="mt-1"
          />
          <span className="text-sm text-gray-800 leading-relaxed">
            {offer.futureChargeConsent?.displayedText || offer.stayCreditProtectionText}
          </span>
        </label>
      ) : null}
    </div>
  );
}

const ConfirmBooking = () => {
  const stripePromise = getStripePromise();
  const { id, slug: routeSlug } = useParams();
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();
  const { t } = useTranslation('booking');
  const { language } = useSiteLanguage();
  const formatDate = useCallback((dateInput) => {
    if (!dateInput) return '';
    const d = dateInput instanceof Date ? dateInput : parseDateOnlyLocal(dateInput);
    if (!d || isNaN(d.getTime())) return '';
    return formatStayDayLong(d, language);
  }, [language]);

  const [cabin, setCabin] = useState(null);
  const [loading, setLoading] = useState(true);
  const [submitLoading, setSubmitLoading] = useState(false);
  const [error, setError] = useState(null);
  const [recoveryActive, setRecoveryActive] = useState(false);
  const [paymentMayHaveSucceeded, setPaymentMayHaveSucceeded] = useState(false);

  // From location.state (passed from CabinDetails) or sessionStorage (on refresh)
  const passedState = location.state || {};
  const getInitialState = () => {
    if (passedState.formData?.firstName || passedState.searchCriteria?.checkIn) {
      return passedState;
    }
    try {
      const stored = sessionStorage.getItem(CONFIRM_BOOKING_SIMPLE_KEY);
      const pending = sessionStorage.getItem('confirm-booking-pending');
      const params = new URLSearchParams(window.location.search);
      if (params.get('payment_intent')) {
        if (!pending) return passedState;
        return JSON.parse(pending);
      }
      if (!stored) return passedState;
      const data = JSON.parse(stored);
      if (data.confirmPath && data.confirmPath !== window.location.pathname) return passedState;
      if (!data.confirmPath && id && data.cabinId !== id) return passedState;
      if (
        !data.confirmPath &&
        routeSlug &&
        data.bookingEntitySlug &&
        data.bookingEntitySlug !== routeSlug
      ) {
        return passedState;
      }
      return data;
    } catch (e) {
      return passedState;
    }
  };
  const initialState = getInitialState();

  const promoSeed = (() => {
    try {
      const u = new URLSearchParams(window.location.search).get('promoCode');
      if (u?.trim()) return u.trim().toUpperCase();
    } catch {
      /* ignore */
    }
    const s = initialState.promoCode;
    if (s && String(s).trim()) return String(s).trim().toUpperCase();
    const g = readGuestPromo();
    return g?.trim().toUpperCase() || null;
  })();

  const seededEntity = initialConfirmBookingEntity({
    routeId: id || null,
    routeSlug: routeSlug || null,
    initialState
  });
  const [bookingEntityType, setBookingEntityType] = useState(
    seededEntity.bookingEntityType || (seededEntity.needsSlugResolve ? null : 'cabin')
  );
  const [bookingEntityId, setBookingEntityId] = useState(seededEntity.bookingEntityId);
  const [bookingEntitySlug, setBookingEntitySlug] = useState(seededEntity.bookingEntitySlug);
  const confirmPath = initialState.confirmPath || window.location.pathname;

  const [formData, setFormData] = useState(() => initialState.formData || {
    firstName: '',
    lastName: '',
    email: '',
    phone: '',
    specialRequests: '',
    agreedToTerms: initialState.legalAcceptance?.agreedToTerms || false,
    agreedToActivityRisk: initialState.legalAcceptance?.agreedToActivityRisk || false,
    quoteDeliveryRequested: false,
    bookingReminderConsent: false,
    marketingConsent: false
  });

  const [checkIn, setCheckIn] = useState(() => {
    const s = initialState.searchCriteria?.checkIn || searchParams.get('checkIn');
    return parseDateOnlyLocal(s);
  });
  const [checkOut, setCheckOut] = useState(() => {
    const s = initialState.searchCriteria?.checkOut || searchParams.get('checkOut');
    return parseDateOnlyLocal(s);
  });
  const [adults, setAdults] = useState(() =>
    initialState.searchCriteria?.adults ?? (parseInt(searchParams.get('adults'), 10) || 2)
  );
  const [children, setChildren] = useState(() =>
    initialState.searchCriteria?.children ?? (parseInt(searchParams.get('children'), 10) || 0)
  );
  const [babies, setBabies] = useState(initialState.searchCriteria?.babies ?? 0);
  const [pets, setPets] = useState(initialState.searchCriteria?.pets ?? 0);
  const [selectedExpKeys] = useState(() => new Set(initialState.selectedExpKeys || []));
  const [experiences] = useState(() => initialState.experiences || DEFAULT_EXPERIENCES);

  const [datesModalOpen, setDatesModalOpen] = useState(false);
  const [guestsModalOpen, setGuestsModalOpen] = useState(false);
  const [priceModalOpen, setPriceModalOpen] = useState(false);
  const [clientSecret, setClientSecret] = useState(null);
  const [stripeError, setStripeError] = useState(null);
  const [stripeClientError, setStripeClientError] = useState(false);
  const [stripeEnabled, setStripeEnabled] = useState(null);
  useEffect(() => {
    if (!stripePromise) return;
    let active = true;
    setStripeClientError(false);
    Promise.resolve(stripePromise).then(
      (client) => { if (active && !client) setStripeClientError(true); },
      (error) => {
        console.error('Stripe client initialization failed:', error);
        if (active) setStripeClientError(true);
      }
    );
    return () => { active = false; };
  }, [stripePromise]);

  const [serverQuote, setServerQuote] = useState(null);
  const [quoteLoading, setQuoteLoading] = useState(false);
  const [quoteError, setQuoteError] = useState(null);
  const [lockedPromoCode, setLockedPromoCode] = useState(promoSeed);
  const [promoDraft, setPromoDraft] = useState(promoSeed || '');
  const [promoMessage, setPromoMessage] = useState(null);
  // B1: V2 checkoutId/token are server-issued on first create-payment-intent.
  // Legacy (non-V2) flow still mints its own id when needed below.
  const [checkoutId, setCheckoutId] = useState(() => null);
  const [canonicalPaymentIntentId, setCanonicalPaymentIntentId] = useState(null);
  const [quoteSnapshotHash, setQuoteSnapshotHash] = useState('');
  const [sessionVersion, setSessionVersion] = useState(1);
  const [noPaymentRequired, setNoPaymentRequired] = useState(false);
  const [voucherDraft, setVoucherDraft] = useState('');
  const [appliedVoucherCode, setAppliedVoucherCode] = useState('');
  const [checkoutInitLoading, setCheckoutInitLoading] = useState(false);
  const [checkoutInitError, setCheckoutInitError] = useState(null);
  const [voucherRedemptionId, setVoucherRedemptionId] = useState(null);
  const [fullVoucherCoverage, setFullVoucherCoverage] = useState(false);
  const [voucherAppliedCents, setVoucherAppliedCents] = useState(0);
  const [stripeAmountCents, setStripeAmountCents] = useState(0);
  const [paymentChoice, setPaymentChoice] = useState('full');
  const [paymentChoiceTouched, setPaymentChoiceTouched] = useState(false);
  const [splitPaymentOffer, setSplitPaymentOffer] = useState(null);
  const [futureChargeConsentAccepted, setFutureChargeConsentAccepted] = useState(false);
  const [fullCardObligationCents, setFullCardObligationCents] = useState(0);
  const [paymentElementReady, setPaymentElementReady] = useState(false);
  const [paymentElementLoadError, setPaymentElementLoadError] = useState(null);
  const [stripeSlowHint, setStripeSlowHint] = useState(false);
  const [legacyRecoveryClaimState, setLegacyRecoveryClaimState] = useState('idle');
  const [recoveryConfirmed, setRecoveryConfirmed] = useState(false);
  const legacyClaimRef = useRef({ key: null, promise: null });

  const handleFormChange = useCallback((field, value) => {
    setFormData((prev) => ({ ...prev, [field]: value }));
  }, []);

  const maxGuests = cabin?.capacity ?? 4;
  const staySlugForPets = bookingEntitySlug || cabin?.slug || null;
  const allowPets = resolveAllowPets({
    slug: staySlugForPets,
    apiAllowPets: cabin?.allowPets
  });

  useEffect(() => {
    if (!allowPets && pets > 0) setPets(0);
  }, [allowPets, pets]);

  const pricing = useMemo(() => {
    if (!cabin || !checkIn || !checkOut || !cabin.pricePerNight) return null;
    try {
      const totalNights = daysBetweenDateOnly(checkIn, checkOut);
      if (totalNights < 1) return null;
      const totalPrice = calculateBaseLodgingPrice(
        cabin,
        totalNights,
        adults,
        children
      );
      return { totalNights, totalPrice, pricePerNight: cabin.pricePerNight };
    } catch {
      return null;
    }
  }, [cabin, checkIn, checkOut, adults, children]);

  const experienceTotal = useMemo(() => {
    const guests = adults + children;
    return experiences.reduce((sum, exp) => {
      if (!selectedExpKeys.has(exp.key)) return sum;
      const qty = exp.unit === 'per_guest' ? Math.max(guests, 1) : 1;
      return sum + (exp.price || 0) * qty;
    }, 0);
  }, [experiences, selectedExpKeys, adults, children]);
  const grandTotal = (pricing?.totalPrice ?? 0) + experienceTotal;
  const experienceKeysSorted = useMemo(
    () => Array.from(selectedExpKeys).sort(),
    [selectedExpKeys]
  );

  const displayTotal = serverQuote?.totalPrice ?? grandTotal;
  const displaySubtotal = serverQuote?.subtotalPrice;
  const displayDiscount = serverQuote?.discountAmount ?? 0;
  const previewVoucherAppliedCents = Number(serverQuote?.voucherAppliedCents || 0);
  const amountDueTodayCents = resolveAmountDueTodayCents(serverQuote, displayTotal);
  const previewFullVoucherCoverage = Boolean(serverQuote?.fullVoucherCoverage);
  const checkoutCancellationPolicyUrl =
    serverQuote?.cancellationPolicy?.url || CONFIRM_CANCELLATION_POLICY_PATH;
  const winterDisclosure = serverQuote?.winterEvidence?.disclosure?.[language] || null;
  const winterDocumentUrl = serverQuote?.winterEvidence?.documentUrl || null;
  const showWinterDocumentLink = Boolean(
    winterDocumentUrl && winterDocumentUrl !== checkoutCancellationPolicyUrl
  );

  const experienceExtras = useMemo(() => {
    const guests = adults + children;
    return experiences
      .filter((e) => selectedExpKeys.has(e.key))
      .map((e) => ({
        label: t(`confirm.experience.${e.key}`, { defaultValue: e.name }),
        amount: (e.unit === 'per_guest' ? Math.max(guests, 1) : 1) * (e.price || 0)
      }));
  }, [experiences, selectedExpKeys, adults, children, t]);

  const guestSummary = useMemo(() => {
    const parts = [];
    if (adults) parts.push(t('success.adultsCount', { count: adults }));
    if (children) parts.push(t('success.childrenCount', { count: children }));
    if (babies) parts.push(t('confirm.infantsCount', { count: babies }));
    if (pets) parts.push(t('petsSummary', { count: pets }));
    return parts.length ? parts.join(', ') : t('guests.addGuests');
  }, [adults, children, babies, pets, t]);

  const checkoutSessionV2BoundaryKey = useMemo(() => buildCheckoutSessionV2BoundaryKey({
    entityType: bookingEntityType,
    entityId: bookingEntityId,
    checkIn,
    checkOut
  }), [bookingEntityType, bookingEntityId, checkIn, checkOut]);

  const claimLegacyRecoveryTokenIfNeeded = useCallback(async () => {
    if (!checkoutSessionV2Enabled || !checkoutId) return true;
    if (legacyRecoveryClaimState === 'blocked') return false;
    if (legacyRecoveryClaimState !== 'needs_claim' && legacyRecoveryClaimState !== 'claiming') {
      return true;
    }
    if (getStoredCheckoutRecoveryToken()) return true;
    if (!canonicalPaymentIntentId) return true;
    const key = `${checkoutId}|${canonicalPaymentIntentId}`;
    if (legacyClaimRef.current.key !== key || !legacyClaimRef.current.promise) {
      setLegacyRecoveryClaimState('claiming');
      const promise = (async () => {
        try {
          const res = await bookingAPI.claimLegacyCheckoutRecoveryToken(
            checkoutId,
            canonicalPaymentIntentId
          );
          const token =
            typeof res?.data?.recoveryToken === 'string' && res.data.recoveryToken.trim()
              ? res.data.recoveryToken.trim()
              : '';
          if (!res?.data?.success || !token) throw new Error('legacy_recovery_claim_failed');
          writeCheckoutSessionV2Storage({
            checkoutId,
            commercialBoundaryKey: checkoutSessionV2BoundaryKey,
            quoteSnapshotHash: quoteSnapshotHash || '',
            sessionVersion: sessionVersion || 1,
            canonicalPaymentIntentId,
            recoveryToken: token,
            clientSecretPresent: false,
            voucherRedemptionId: voucherRedemptionId ?? null,
            stripeAmountCents: stripeAmountCents || 0,
            noPaymentRequired: Boolean(noPaymentRequired)
          });
          setLegacyRecoveryClaimState('claimed');
          return true;
        } catch {
          setLegacyRecoveryClaimState('blocked');
          setCheckoutInitError(
            'We could not verify your previous payment session. Please do not make another payment; check your email or contact support.'
          );
          return false;
        }
      })();
      legacyClaimRef.current = { key, promise };
    }
    return legacyClaimRef.current.promise;
  }, [
    checkoutSessionV2Enabled,
    checkoutId,
    canonicalPaymentIntentId,
    checkoutSessionV2BoundaryKey,
    quoteSnapshotHash,
    sessionVersion,
    voucherRedemptionId,
    stripeAmountCents,
    noPaymentRequired,
    legacyRecoveryClaimState
  ]);

  useEffect(() => {
    try {
      sessionStorage.setItem('dd_payment_flow_active', '1');
    } catch {
      /* ignore */
    }
    return () => {
      try {
        sessionStorage.removeItem('dd_payment_flow_active');
      } catch {
        /* ignore */
      }
    };
  }, []);

  useEffect(() => {
    if (checkoutSessionV2Enabled) {
      setClientSecret(null);
      return;
    }
    setClientSecret(null);
    setVoucherRedemptionId(null);
    setFullVoucherCoverage(false);
    setVoucherAppliedCents(0);
    setStripeAmountCents(0);
  }, [checkIn, checkOut, adults, children, experienceKeysSorted, bookingEntityId, bookingEntityType, lockedPromoCode, appliedVoucherCode]);

  useEffect(() => {
    if (!checkoutSessionV2Enabled) return;
    // Wait until the stay entity is resolved. On direct /stays/:slug/confirm
    // reloads the boundary key is briefly empty while the slug resolves, and
    // reading storage with an empty entityId would clear a valid saved session.
    if (!bookingEntityId) return;
    const stored = readCheckoutSessionV2Storage(checkoutSessionV2BoundaryKey);
    const restored = restoreV2SessionFieldsFromStorage(stored);
    if (restored.checkoutId) {
      setCheckoutId(restored.checkoutId);
      setSessionVersion(restored.sessionVersion || 1);
      if (restored.canonicalPaymentIntentId && !restored.recoveryToken) {
        // Pre-B1 in-flight session: do not blindly restart a checkout that may
        // already have a PaymentIntent. Claim a token using the stored PI id.
        setLegacyRecoveryClaimState('needs_claim');
      } else if (restored.recoveryToken) {
        setLegacyRecoveryClaimState('claimed');
      } else {
        setLegacyRecoveryClaimState('idle');
      }
    } else {
      // B1: do not mint a client checkoutId. First payment preparation omits
      // checkoutId; server creates a session + recovery token and returns both.
      setCheckoutId(null);
      setSessionVersion(1);
      setLegacyRecoveryClaimState('idle');
    }
    setCanonicalPaymentIntentId(restored.canonicalPaymentIntentId);
    setQuoteSnapshotHash(restored.quoteSnapshotHash);
    setVoucherRedemptionId(restored.voucherRedemptionId);
    setStripeAmountCents(restored.stripeAmountCents);
    setNoPaymentRequired(restored.noPaymentRequired);
    setClientSecret(null);
    if (!stored) {
      setFullVoucherCoverage(false);
      setVoucherAppliedCents(0);
    }
  }, [checkoutSessionV2BoundaryKey, bookingEntityId]);

  useEffect(() => {
    if (!checkoutSessionV2Enabled || !checkoutId) return;
    if (legacyRecoveryClaimState !== 'needs_claim') return;
    if (getStoredCheckoutRecoveryToken()) {
      setLegacyRecoveryClaimState('claimed');
      return;
    }
    if (!canonicalPaymentIntentId) return;
    void claimLegacyRecoveryTokenIfNeeded();
  }, [
    checkoutSessionV2Enabled,
    checkoutId,
    canonicalPaymentIntentId,
    legacyRecoveryClaimState,
    claimLegacyRecoveryTokenIfNeeded
  ]);

  const checkoutAttemptKey = useMemo(() => buildCheckoutAttemptKey({
    bookingEntityType,
    bookingEntityId,
    checkIn,
    checkOut,
    adults,
    children
  }), [bookingEntityType, bookingEntityId, checkIn, checkOut, adults, children]);

  useEffect(() => {
    if (checkoutSessionV2Enabled || !checkoutAttemptKey) return;
    let nextCheckoutId = readLegacyCheckoutSession(checkoutAttemptKey);
    if (!nextCheckoutId) {
      nextCheckoutId = createCheckoutId();
      try {
        sessionStorage.setItem(CHECKOUT_SESSION_KEY, JSON.stringify({
          attemptKey: checkoutAttemptKey,
          checkoutId: nextCheckoutId
        }));
      } catch {
        // ignore storage failures
      }
    }
    if (nextCheckoutId !== checkoutId) {
      setCheckoutId(nextCheckoutId);
    }
  }, [checkoutAttemptKey, checkoutId]);

  useEffect(() => {
    if (!bookingEntityId || !checkIn || !checkOut || !cabin) return;
    let cancelled = false;
    (async () => {
      setQuoteLoading(true);
      setQuoteError(null);
      try {
        const payload = {
          checkIn: formatDateOnlyLocal(checkIn),
          checkOut: formatDateOnlyLocal(checkOut),
          adults,
          children,
          experienceKeys: experienceKeysSorted
        };
        if (bookingEntityType === 'cabinType') {
          payload.cabinTypeId = bookingEntityId;
        } else {
          payload.cabinId = bookingEntityId;
        }
        if (lockedPromoCode) {
          payload.promoCode = lockedPromoCode;
        }
        if (appliedVoucherCode) {
          payload.voucherCode = appliedVoucherCode;
        }
        const res = await bookingAPI.quote(payload);
        if (cancelled) return;
        if (res.data.success) {
          const d = res.data.data;
          setServerQuote((prev) => mergeServerQuoteUpdate(prev, d));
          if (lockedPromoCode && d.promo?.invalidReason) {
            setPromoMessage(d.promo.invalidReason);
            setLockedPromoCode(null);
            setPromoDraft('');
            writeGuestPromo('');
          } else if (lockedPromoCode && d.promo?.applied) {
            setPromoMessage(null);
          } else if (!lockedPromoCode) {
            setPromoMessage(null);
          }
        }
      } catch (e) {
        if (!cancelled) {
          setQuoteError(e.response?.data?.message || t('confirm.couldNotLoadPrice'));
          setServerQuote(null);
        }
      } finally {
        if (!cancelled) setQuoteLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [
    bookingEntityId,
    bookingEntityType,
    checkIn,
    checkOut,
    adults,
    children,
    experienceKeysSorted,
    lockedPromoCode,
    appliedVoucherCode,
    cabin
  ]);

  const handleApplyPromo = useCallback(() => {
    setClientSecret(null);
    const trimmed = promoDraft.trim();
    if (!trimmed) {
      setLockedPromoCode(null);
      setPromoMessage(null);
      writeGuestPromo('');
      return;
    }
    const u = trimmed.toUpperCase();
    setLockedPromoCode(u);
    setPromoMessage(null);
    writeGuestPromo(u);
  }, [promoDraft]);

  useEffect(() => {
    let cancelled = false;

    const loadStay = async () => {
      setLoading(true);
      setError(null);
      try {
        let entityType = bookingEntityType;
        let entityId = bookingEntityId;
        let entitySlug = bookingEntitySlug;

        if (!entityId && entitySlug) {
          const resolved = await stayAPI.resolve(entitySlug);
          if (cancelled) return;
          const mapped = entityFromStayResolve(resolved.data?.data, entitySlug);
          if (!mapped.ok) {
            throw new Error(t('confirm.failedToLoadStay'));
          }
          entityType = mapped.bookingEntityType;
          entityId = mapped.bookingEntityId;
          entitySlug = mapped.bookingEntitySlug;
          setBookingEntityType(entityType);
          setBookingEntityId(entityId);
          setBookingEntitySlug(entitySlug);
        }

        if (entityType === 'cabinType') {
          if (!entitySlug) {
            throw new Error('Missing cabin type slug');
          }
          const res = await cabinTypeAPI.getBySlug(entitySlug);
          if (cancelled) return;
          if (res.data.success) {
            setCabin(res.data.data.cabinType);
            return;
          }
          throw new Error('Failed to load stay');
        }

        if (!entityId) {
          throw new Error('Missing cabin id');
        }

        const res = await cabinAPI.getById(entityId);
        if (cancelled) return;
        if (res.data.success) {
          setCabin(res.data.data.cabin);
          return;
        }
        throw new Error('Failed to load cabin');
      } catch (err) {
        if (!cancelled) {
          setCabin(null);
          setError(err.message || t('confirm.failedToLoadStay'));
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    loadStay();
    return () => {
      cancelled = true;
    };
    // `t` is unstable from i18n mocks/providers; keep entity identity as the only reload triggers.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- intentional
  }, [bookingEntityId, bookingEntitySlug, bookingEntityType]);

  useEffect(() => {
    if (!bookingEntityId || !checkIn || !checkOut) return;
    const payload = {
      checkInDateOnly: formatDateOnlyLocal(checkIn),
      checkOutDateOnly: formatDateOnlyLocal(checkOut),
      adults,
      children
    };
    if (bookingEntityType === 'cabinType') {
      payload.cabinTypeId = bookingEntityId;
    } else {
      payload.cabinId = bookingEntityId;
    }
    trackFunnelEvent('checkout_ui_started', payload);
  }, [bookingEntityId, bookingEntityType, checkIn, checkOut, adults, children]);

  useEffect(() => {
    if (!bookingEntityId || !checkIn || !checkOut) return;
    // Guest details stage when form is shown with stay loaded
    trackFunnelEvent('guest_details_started', {
      ...(bookingEntityType === 'cabinType'
        ? { cabinTypeId: bookingEntityId }
        : { cabinId: bookingEntityId }),
      checkInDateOnly: formatDateOnlyLocal(checkIn),
      checkOutDateOnly: formatDateOnlyLocal(checkOut),
      adults,
      children
    });
  }, [bookingEntityId, bookingEntityType, checkIn, checkOut, adults, children]);

  useEffect(() => {
    bookingAPI.getConfig()
      .then((res) => {
        if (res.data?.success && typeof res.data?.data?.stripeEnabled === 'boolean') {
          setStripeEnabled(res.data.data.stripeEnabled);
        } else {
          setStripeEnabled('error');
        }
      })
      .catch(() => setStripeEnabled('error'));
  }, []);

  // Sync URL when we have dates but URL lacks them (e.g. after restore from sessionStorage)
  useEffect(() => {
    if (!checkIn || !checkOut) return;
    const current = searchParams.get('checkIn');
    const expected = formatDateOnlyLocal(checkIn);
    if (current === expected) return;
    const params = new URLSearchParams(searchParams);
    params.set('checkIn', expected);
    params.set('checkOut', formatDateOnlyLocal(checkOut));
    params.set('adults', String(adults));
    params.set('children', String(children));
    setSearchParams(params, { replace: true });
  }, [checkIn, checkOut, adults, children, searchParams]);

  const handleApplyVoucher = useCallback(() => {
    const trimmed = voucherDraft.trim().toUpperCase();
    setClientSecret(null);
    setVoucherRedemptionId(null);
    setFullVoucherCoverage(false);
    if (!trimmed) {
      setAppliedVoucherCode('');
      return;
    }
    setAppliedVoucherCode(trimmed);
  }, [voucherDraft]);

  const handleRemoveVoucher = useCallback(() => {
    setVoucherDraft('');
    setAppliedVoucherCode('');
    setClientSecret(null);
    setVoucherRedemptionId(null);
    setFullVoucherCoverage(false);
    setVoucherAppliedCents(0);
    setStripeAmountCents(0);
    setCheckoutInitError(null);
  }, []);

  const clearV2CheckoutPaymentState = useCallback(() => {
    clearCheckoutSessionV2Storage();
    setCheckoutId(null);
    setCanonicalPaymentIntentId(null);
    setQuoteSnapshotHash('');
    setSessionVersion(1);
    setVoucherRedemptionId(null);
    setFullVoucherCoverage(false);
    setNoPaymentRequired(false);
    setClientSecret(null);
    setStripeAmountCents(0);
    setVoucherAppliedCents(0);
  }, []);

  const clearV2PaymentIdentityState = useCallback(() => {
    setCanonicalPaymentIntentId(null);
    setQuoteSnapshotHash('');
    setClientSecret(null);
  }, []);

  const persistV2StoragePaymentCleared = useCallback((keepCheckoutId, extras = {}) => {
    if (!keepCheckoutId) {
      return;
    }
    writeCheckoutSessionV2Storage({
      checkoutId: keepCheckoutId,
      commercialBoundaryKey: checkoutSessionV2BoundaryKey,
      quoteSnapshotHash: '',
      sessionVersion: extras.sessionVersion ?? 1,
      canonicalPaymentIntentId: null,
      clientSecretPresent: false,
      voucherRedemptionId: extras.voucherRedemptionId ?? null,
      stripeAmountCents: extras.stripeAmountCents ?? 0,
      noPaymentRequired: Boolean(extras.noPaymentRequired)
    });
  }, [checkoutSessionV2BoundaryKey]);

  const finalizeRedirectBooking = useCallback((pending, paymentIntentIdForBooking) => {
    const fd = pending.formData || {};
    const cid = String(pending?.checkoutId || checkoutId || '').trim();
    if (cid) {
      writeCheckoutRecoveryState(cid, {
        paymentMayHaveSucceeded: true,
        startedAt: new Date().toISOString(),
        guestEmail: fd.email || ''
      });
      setPaymentMayHaveSucceeded(true);
      setRecoveryActive(true);
      setRecoveryConfirmed(false);
      setError(null);
    }
    const attr = getAttributionPayload();
    const bookingData = buildRedirectBookingPayloadFromPending(pending, paymentIntentIdForBooking, {
      routeId: id,
      language,
      attribution: attr,
      metaClientContext: getMetaClientContextPayload()
    });
    setSubmitLoading(true);
    return bookingAPI.create(bookingData)
      .then((res) => {
        if (res.data.success && res.data.data?.booking?._id) {
          const bid = res.data.data.booking._id;
          const em = (fd.email || '').trim().toLowerCase();
          if (em) {
            try {
              sessionStorage.setItem(`dd_booking_guest_${bid}`, em);
            } catch (e) { /* ignore */ }
          }
          navigate(`/booking-success/${bid}`, { replace: true, state: { guestEmail: em } });
        } else {
          setError(t('confirm.bookingCompletedNoConfirmation'));
        }
      })
      .catch((err) => {
        if (err.response?.status === 409 && err.response?.data?.refundInitiated && err.response?.data?.paymentIntentId) {
          const d = err.response.data;
          const refundParams = new URLSearchParams();
          refundParams.set('payment_intent', d.paymentIntentId);
          if (d.guestEmail) refundParams.set('email', d.guestEmail);
          if (d.checkIn) refundParams.set('checkIn', d.checkIn);
          if (d.checkOut) refundParams.set('checkOut', d.checkOut);
          if (d.adults != null) refundParams.set('adults', String(d.adults));
          if (d.children != null) refundParams.set('children', String(d.children));
          navigate(`/booking-refund?${refundParams.toString()}`, { replace: true });
        } else {
          const cid = String(pending?.checkoutId || checkoutId || '').trim();
          if (cid) {
            writeCheckoutRecoveryState(cid, {
              paymentMayHaveSucceeded: true,
              startedAt: new Date().toISOString(),
              guestEmail: fd.email || ''
            });
            setPaymentMayHaveSucceeded(true);
            setRecoveryActive(true);
            setRecoveryConfirmed(false);
            setError(null);
          } else {
            setError(mapCreateBookingErrorMessage(err, t('confirm.bookingFailed')));
          }
        }
      })
      .finally(() => setSubmitLoading(false));
  }, [id, language, navigate, t, checkoutId]);

  const handleV2RedirectValidationFailure = useCallback((reason, pending) => {
    if (reason === 'not_v2_pending') {
      clearV2CheckoutPaymentState();
      setError(V2_CHECKOUT_CONFIG_MISMATCH_MESSAGE);
      return;
    }
    clearV2PaymentIdentityState();
    const keepCheckoutId =
      typeof pending?.checkoutId === 'string' ? pending.checkoutId.trim() : '';
    if (keepCheckoutId) {
      setCheckoutId(keepCheckoutId);
      persistV2StoragePaymentCleared(keepCheckoutId, {
        voucherRedemptionId: pending?.voucherRedemptionId ?? null,
        stripeAmountCents: 0,
        noPaymentRequired: false
      });
    }
    if (reason === 'no_payment_required') {
      setError(V2_CHECKOUT_RETRY_PAYMENT_MESSAGE);
      return;
    }
    setError(V2_REDIRECT_PI_MISMATCH_MESSAGE);
  }, [
    clearV2CheckoutPaymentState,
    clearV2PaymentIdentityState,
    persistV2StoragePaymentCleared
  ]);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const paymentIntentId = params.get('payment_intent');
    const redirectStatus = params.get('redirect_status');
    if (!paymentIntentId) {
      return;
    }

    const clearUrlParams = () => {
      window.history.replaceState({}, '', window.location.pathname);
    };

    if (checkoutSessionV2Enabled) {
      if (redirectStatus !== 'succeeded') {
        try {
          const stored = sessionStorage.getItem('confirm-booking-pending');
          if (stored) {
            const pending = JSON.parse(stored);
            if (pending?.flowVersion === 'v2') {
              sessionStorage.removeItem('confirm-booking-pending');
            }
          }
        } catch {
          sessionStorage.removeItem('confirm-booking-pending');
        }
        if (redirectStatus === 'failed') {
          setError(t('confirm.paymentFailed'));
        }
        clearUrlParams();
        return;
      }

      const stored = sessionStorage.getItem('confirm-booking-pending');
      if (!stored) {
        clearUrlParams();
        return;
      }

      try {
        const data = JSON.parse(stored);
        sessionStorage.removeItem('confirm-booking-pending');
        const validation = validateV2RedirectPaymentIntent({
          pending: data,
          urlPaymentIntentId: paymentIntentId
        });
        if (!validation.ok) {
          handleV2RedirectValidationFailure(validation.reason, data);
          clearUrlParams();
          return;
        }
        const pendingForBooking = {
          ...data,
          checkoutId: validation.checkoutId
        };
        finalizeRedirectBooking(pendingForBooking, validation.paymentIntentId);
      } catch {
        setError(t('confirm.couldNotCompleteBooking'));
      }
      clearUrlParams();
      return;
    }

    if (redirectStatus === 'succeeded') {
      const stored = sessionStorage.getItem('confirm-booking-pending');
      if (stored) {
        try {
          const data = JSON.parse(stored);
          sessionStorage.removeItem('confirm-booking-pending');
          const pendingForBooking = {
            ...data,
            checkoutId: data.checkoutId || checkoutId
          };
          finalizeRedirectBooking(pendingForBooking, paymentIntentId);
        } catch (e) {
          setError(t('confirm.couldNotCompleteBooking'));
        }
      }
      clearUrlParams();
    }
  }, [
    bookingEntityId,
    bookingEntityType,
    checkoutId,
    finalizeRedirectBooking,
    handleV2RedirectValidationFailure,
    id,
    navigate,
    t
  ]);

  const emitCheckoutStartedFunnel = useCallback(
    (checkoutIdValue) => {
      if (!bookingEntityId || !checkIn || !checkOut) return;
      const payload = {
        checkInDateOnly: formatDateOnlyLocal(checkIn),
        checkOutDateOnly: formatDateOnlyLocal(checkOut),
        adults,
        children
      };
      if (bookingEntityType === 'cabinType') {
        payload.cabinTypeId = bookingEntityId;
      } else {
        payload.cabinId = bookingEntityId;
      }
      const resolvedCheckoutId =
        typeof checkoutIdValue === 'string' ? checkoutIdValue.trim() : '';
      if (resolvedCheckoutId) {
        payload.checkoutId = resolvedCheckoutId;
      }
      trackFunnelEvent('checkout_ui_started', payload);
      trackFunnelEvent('payment_ui_opened', payload);
    },
    [bookingEntityId, bookingEntityType, checkIn, checkOut, adults, children]
  );

  const initializeCheckoutPayment = useCallback(async () => {
    if (!bookingEntityId || !checkIn || !checkOut || !serverQuote) return;
    if (checkoutSessionV2Enabled) {
      const guestOk =
        !!formData.firstName?.trim() &&
        !!formData.lastName?.trim() &&
        !!formData.email?.trim() &&
        !!formData.phone?.trim() &&
        /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(formData.email.trim());
      const legalOk = !!formData.agreedToTerms && !!formData.agreedToActivityRisk;
      if (!guestOk || !legalOk) {
        setCheckoutInitError(
          'Please complete guest details and legal acknowledgments before continuing to payment.'
        );
        return;
      }
      if (legacyRecoveryClaimState === 'blocked') {
        setCheckoutInitError(
          'We could not verify your previous payment session. Please do not make another payment; check your email or contact support.'
        );
        return;
      }
      if (
        checkoutId &&
        !getStoredCheckoutRecoveryToken() &&
        canonicalPaymentIntentId
      ) {
        const claimed = await claimLegacyRecoveryTokenIfNeeded();
        if (!claimed) return;
      }
    }
    setCheckoutInitLoading(true);
    setCheckoutInitError(null);
    setStripeError(null);
    const existingClientSecret = clientSecret;
    const currentV2Identity = buildV2CheckoutIdentity({
      checkoutId,
      canonicalPaymentIntentId,
      quoteSnapshotHash
    });
    if (!checkoutSessionV2Enabled) {
      setClientSecret(null);
    }
    try {
      try {
        const capsRes = await bookingAPI.getCheckoutCapabilities();
        const compat = evaluateCheckoutCapabilityCompatibility(
          capsRes?.data,
          getClientCheckoutCapabilitySnapshot()
        );
        if (!compat.ok) {
          if (compat.shouldReload) {
            const recovery = attemptCheckoutStaleClientRecovery(compat);
            if (recovery.recovered) {
              return;
            }
          }
          setCheckoutInitError(customerMessageForCheckoutCapability(compat));
          return;
        }
      } catch {
        // Capabilities are advisory; continue with payment preparation.
      }
      const payload = {
        checkIn: formatDateOnlyLocal(checkIn),
        checkOut: formatDateOnlyLocal(checkOut),
        adults,
        children,
        experienceKeys: experienceKeysSorted
      };
      if (checkoutSessionV2Enabled) {
        if (checkoutId) {
          payload.checkoutId = checkoutId;
        }
      } else {
        payload.checkoutId = checkoutId;
      }
      const attr = getAttributionPayload();
      if (attr && Object.values(attr).some(Boolean)) {
        payload.attribution = attr;
      }
      if (bookingEntityType === 'cabinType') {
        payload.cabinTypeId = bookingEntityId;
      } else {
        payload.cabinId = bookingEntityId;
      }
      if (lockedPromoCode) payload.promoCode = lockedPromoCode;
      if (appliedVoucherCode) payload.voucherCode = appliedVoucherCode;
      if (formData.email?.trim()) {
        payload.guestEmail = formData.email.trim().toLowerCase();
      }
      if (paymentChoice === 'split' || paymentChoiceTouched) {
        payload.paymentChoice = paymentChoice === 'split' ? 'split' : 'full';
      }
      if (paymentChoice === 'split' && splitPaymentOffer) {
        payload.splitOfferSnapshotHash = splitPaymentOffer.offerSnapshotHash;
        if (!futureChargeConsentAccepted) {
          setCheckoutInitError('Please accept the future installment charge authorization to reserve with a deposit.');
          return;
        }
        payload.futureChargeConsent = {
          consentVersion: splitPaymentOffer.futureChargeConsent?.consentVersion,
          consentHash: splitPaymentOffer.futureChargeConsent?.consentHash,
          acceptedLocale: language || 'en',
          displayedText: splitPaymentOffer.futureChargeConsent?.displayedText
        };
      }
      // Optional marketing/quote consents are no longer collected on accommodation checkout.
      payload.quoteDeliveryRequested = false;
      payload.bookingReminderConsent = false;
      payload.marketingConsent = false;

      // Always attach finalize payload when guest+legal are ready. Do not gate on
      // checkoutSessionV2Enabled alone — a strict finalize server with a client that
      // omitted VITE_CHECKOUT_SESSION_V2 previously skipped this and returned
      // FINALIZE_INTENT_REQUIRED before Stripe Elements could load.
      const guestOk =
        !!formData.firstName?.trim() &&
        !!formData.lastName?.trim() &&
        !!formData.email?.trim() &&
        !!formData.phone?.trim() &&
        /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(formData.email.trim());
      const legalOk = !!formData.agreedToTerms && !!formData.agreedToActivityRisk;
      if (guestOk && legalOk) {
        const attrPayload = getAttributionPayload();
        const finalizeBody = buildFinalizeIntentClientPayload({
          formData,
          selectedExpKeys,
          language,
          attribution: attrPayload && Object.values(attrPayload).some(Boolean) ? attrPayload : null,
          metaClientContext: getMetaClientContextPayload(),
          expectedSessionVersion: sessionVersion,
          cancellationPolicy: serverQuote?.cancellationPolicy || null
        });
        Object.assign(payload, finalizeBody);
      }

      let res;
      let lastErr = null;
      let activeCheckoutId = checkoutId;
      let activeSessionVersion = sessionVersion;
      for (let attempt = 1; attempt <= PAYMENT_PREP_MAX_ATTEMPTS; attempt += 1) {
        try {
          if (activeCheckoutId) {
            payload.checkoutId = activeCheckoutId;
          }
          if (payload.expectedSessionVersion != null || payload.guestInfo) {
            payload.expectedSessionVersion = activeSessionVersion;
          }
          res = await bookingAPI.createPaymentIntent(payload);
          lastErr = null;
          break;
        } catch (attemptErr) {
          lastErr = attemptErr;
          const adopted = adoptCheckoutIdentityFromError(attemptErr, {
            checkoutId: activeCheckoutId,
            sessionVersion: activeSessionVersion
          });
          if (adopted.checkoutId) {
            activeCheckoutId = adopted.checkoutId;
            payload.checkoutId = adopted.checkoutId;
            if (adopted.checkoutId !== checkoutId) {
              setCheckoutId(adopted.checkoutId);
            }
            if (adopted.recoveryToken) {
              writeCheckoutSessionV2Storage({
                checkoutId: adopted.checkoutId,
                commercialBoundaryKey: checkoutSessionV2BoundaryKey,
                quoteSnapshotHash: '',
                sessionVersion: adopted.sessionVersion || 1,
                canonicalPaymentIntentId: null,
                recoveryToken: adopted.recoveryToken,
                clientSecretPresent: false,
                voucherRedemptionId: null,
                stripeAmountCents: 0,
                noPaymentRequired: false
              });
            }
          }
          if (adopted.sessionVersion != null && Number.isFinite(Number(adopted.sessionVersion))) {
            activeSessionVersion = Number(adopted.sessionVersion);
            payload.expectedSessionVersion = activeSessionVersion;
            if (activeSessionVersion !== sessionVersion) {
              setSessionVersion(activeSessionVersion);
            }
          }
          if (attempt >= PAYMENT_PREP_MAX_ATTEMPTS || !shouldRetryPaymentPreparation(attemptErr)) {
            throw attemptErr;
          }
          await sleep(PAYMENT_PREP_RETRY_DELAY_MS * attempt);
        }
      }
      if (lastErr) throw lastErr;
      if (!res?.data?.success) {
        throw new Error(t('confirm.paymentSetupFailed'));
      }

      if (checkoutSessionV2Enabled) {
        const validation = validateV2CreatePaymentIntentResponse(res.data);
        if (!validation.ok) {
          clearV2CheckoutPaymentState();
          setCheckoutInitError(validation.error);
          return;
        }

        const noPay = Boolean(res.data.noPaymentRequired);
        const nextVoucherRedemptionId = res.data.voucherRedemptionId || res.data.redemptionId || null;
        const giftCents = Number(res.data.giftVoucherAppliedCents ?? res.data.voucherAppliedCents ?? 0);
        const reportedStripeCents = Number(res.data.stripeAmountCents);
        const nextSessionVersion = Number(res.data.sessionVersion) || 1;
        const nextSplitPaymentOffer = res.data.splitPaymentOffer || null;
        setSplitPaymentOffer(nextSplitPaymentOffer);
        if (!nextSplitPaymentOffer) {
          setPaymentChoice('full');
          setFutureChargeConsentAccepted(false);
        } else if (res.data.paymentChoice === 'split' || res.data.paymentChoice === 'full') {
          setPaymentChoice(res.data.paymentChoice);
        }
        if (Number.isFinite(Number(res.data.fullCardObligationCents))) {
          setFullCardObligationCents(Number(res.data.fullCardObligationCents));
        }

        setCheckoutId(validation.checkoutId);
        setSessionVersion(nextSessionVersion);
        setVoucherRedemptionId(nextVoucherRedemptionId);
        setFullVoucherCoverage(Boolean(res.data.fullVoucherCoverage));
        setNoPaymentRequired(noPay);
        setVoucherAppliedCents(giftCents);

        let resolvedClientSecret = null;
        let nextCanonicalPaymentIntentId = res.data.canonicalPaymentIntentId || null;
        let nextQuoteSnapshotHash = String(res.data.quoteSnapshotHash || '').trim();

        if (noPay) {
          setStripeAmountCents(0);
          setClientSecret(null);
          nextCanonicalPaymentIntentId = null;
          nextQuoteSnapshotHash = '';
        } else {
          const resolved = resolveV2ClientSecretAfterPaymentIntent({
            currentIdentity: currentV2Identity,
            responseData: res.data,
            checkoutId: validation.checkoutId,
            existingClientSecret
          });
          nextCanonicalPaymentIntentId = resolved.nextIdentity.canonicalPaymentIntentId;
          nextQuoteSnapshotHash = resolved.nextIdentity.quoteSnapshotHash;
          resolvedClientSecret = resolved.clientSecret;

          if (resolvedClientSecret) {
            if (!Number.isFinite(reportedStripeCents) || reportedStripeCents < 0) {
              throw new Error(t('confirm.paymentSetupFailed'));
            }
            setStripeAmountCents(reportedStripeCents);
            setClientSecret(resolvedClientSecret);
          } else {
            setStripeAmountCents(Number.isFinite(reportedStripeCents) ? reportedStripeCents : 0);
            setClientSecret(null);
          }
        }

        setCanonicalPaymentIntentId(nextCanonicalPaymentIntentId);
        setQuoteSnapshotHash(nextQuoteSnapshotHash);

        writeCheckoutSessionV2Storage({
          ...buildV2StorageRecordFromPaymentResponse(
            {
              ...res.data,
              checkoutId: validation.checkoutId,
              canonicalPaymentIntentId: nextCanonicalPaymentIntentId,
              quoteSnapshotHash: nextQuoteSnapshotHash,
              sessionVersion: nextSessionVersion,
              voucherRedemptionId: nextVoucherRedemptionId
            },
            checkoutSessionV2BoundaryKey
          ),
          clientSecretPresent: Boolean(resolvedClientSecret) && !noPay
        });
        emitCheckoutStartedFunnel(validation.checkoutId);
        return;
      }

      setVoucherRedemptionId(res.data.redemptionId || null);
      setFullVoucherCoverage(Boolean(res.data.fullVoucherCoverage));
      setVoucherAppliedCents(Number(res.data.voucherAppliedCents || 0));
      setSplitPaymentOffer(res.data.splitPaymentOffer || null);
      if (!res.data.splitPaymentOffer) {
        setPaymentChoice('full');
        setFutureChargeConsentAccepted(false);
      }
      const reportedStripeCents = Number(res.data.stripeAmountCents);
      if (res.data.clientSecret) {
        if (!Number.isFinite(reportedStripeCents) || reportedStripeCents < 0) {
          throw new Error(t('confirm.paymentSetupFailed'));
        }
        setStripeAmountCents(reportedStripeCents);
        setClientSecret(res.data.clientSecret);
      } else {
        setStripeAmountCents(Number.isFinite(reportedStripeCents) ? reportedStripeCents : 0);
        setClientSecret(null);
      }
      const legacyCheckoutId =
        typeof res.data.checkoutId === 'string' ? res.data.checkoutId.trim() : '';
      if (legacyCheckoutId) {
        setCheckoutId(legacyCheckoutId);
      }
      emitCheckoutStartedFunnel(legacyCheckoutId || checkoutId);
    } catch (err) {
      if (checkoutSessionV2Enabled) {
        const code = extractCheckoutApiErrorCode(err);
        if (code === 'FINALIZE_INTENT_INVALID') {
          const focusId = resolveFinalizeIntentInvalidFocusTarget(err);
          if (focusId) {
            focusCheckoutValidationField(focusId);
          }
        }
        const handling = getV2CheckoutInitErrorHandling(code);
        if (handling.clearAll) {
          const paymentEvidence = Boolean(
            paymentMayHaveSucceeded ||
            recoveryActive ||
            recoveryConfirmed ||
            (typeof sessionStorage !== 'undefined' && sessionStorage.getItem('confirm-booking-pending'))
          );
          if (paymentEvidence) {
            setLegacyRecoveryClaimState('blocked');
            setCheckoutInitError(
              'We could not verify your previous payment session. Please do not make another payment; check your email or contact support.'
            );
            return;
          }
          clearV2CheckoutPaymentState();
        } else {
          if (handling.clearPaymentIdentity) {
            clearV2PaymentIdentityState();
            persistV2StoragePaymentCleared(checkoutId, {
              voucherRedemptionId,
              stripeAmountCents: 0,
              noPaymentRequired: false
            });
          } else if (handling.clearClientSecret) {
            setClientSecret(null);
          }
        }
        setCheckoutInitError(
          mapPaymentPreparationErrorMessage(
            err,
            handling.message || t('confirm.paymentSetupFailed')
          )
        );
      } else {
        setCheckoutInitError(
          mapPaymentPreparationErrorMessage(err, t('confirm.paymentSetupFailed'))
        );
      }
    } finally {
      setCheckoutInitLoading(false);
    }
  }, [
    bookingEntityId,
    checkIn,
    checkOut,
    serverQuote,
    adults,
    children,
    experienceKeysSorted,
    checkoutId,
    clientSecret,
    canonicalPaymentIntentId,
    quoteSnapshotHash,
    voucherRedemptionId,
    bookingEntityType,
    lockedPromoCode,
    appliedVoucherCode,
    checkoutSessionV2BoundaryKey,
    clearV2CheckoutPaymentState,
    clearV2PaymentIdentityState,
    persistV2StoragePaymentCleared,
    emitCheckoutStartedFunnel,
    legacyRecoveryClaimState,
    claimLegacyRecoveryTokenIfNeeded,
    paymentMayHaveSucceeded,
    recoveryActive,
    recoveryConfirmed,
    formData.email,
    formData.firstName,
    formData.lastName,
    formData.phone,
    formData.agreedToTerms,
    formData.agreedToActivityRisk,
    formData.specialRequests,
    selectedExpKeys,
    language,
    sessionVersion,
    paymentChoice,
    paymentChoiceTouched,
    splitPaymentOffer,
    futureChargeConsentAccepted,
    t
  ]);

  const handleDatesSave = useCallback((from, to) => {
    setCheckIn(from);
    setCheckOut(to);
    const params = new URLSearchParams(searchParams);
    params.set('checkIn', formatDateOnlyLocal(from));
    params.set('checkOut', formatDateOnlyLocal(to));
    setSearchParams(params);
  }, [searchParams, setSearchParams]);

  const handleGuestsSave = useCallback((g) => {
    setAdults(g.adults);
    setChildren(g.children);
    setBabies(g.babies);
    setPets(g.pets);
    const params = new URLSearchParams(searchParams);
    params.set('adults', String(g.adults));
    params.set('children', String(g.children));
    setSearchParams(params);
  }, [searchParams, setSearchParams]);

  const applyV2CreateBookingErrorState = useCallback((err) => {
    const code = extractCheckoutApiErrorCode(err);
    const handling = getV2CheckoutInitErrorHandling(code);
    if (handling.clearAll) {
      const paymentEvidence = Boolean(paymentMayHaveSucceeded || recoveryActive || recoveryConfirmed);
      if (paymentEvidence) {
        setLegacyRecoveryClaimState('blocked');
        return true;
      }
      clearV2CheckoutPaymentState();
      return false;
    }
    if (handling.clearPaymentIdentity) {
      clearV2PaymentIdentityState();
      setNoPaymentRequired(false);
      if (checkoutId) {
        persistV2StoragePaymentCleared(checkoutId, {
          voucherRedemptionId,
          stripeAmountCents: 0,
          noPaymentRequired: false
        });
      }
      return false;
    }
    if (handling.clearClientSecret) {
      setClientSecret(null);
    }
    return false;
  }, [
    checkoutId,
    voucherRedemptionId,
    clearV2CheckoutPaymentState,
    clearV2PaymentIdentityState,
    persistV2StoragePaymentCleared,
    paymentMayHaveSucceeded,
    recoveryActive,
    recoveryConfirmed
  ]);

  const resetV2NoPaymentSubmitState = useCallback(() => {
    setNoPaymentRequired(false);
    setFullVoucherCoverage(false);
    setVoucherRedemptionId(null);
    clearV2PaymentIdentityState();
    if (checkoutId) {
      persistV2StoragePaymentCleared(checkoutId, {
        voucherRedemptionId: null,
        stripeAmountCents: 0,
        noPaymentRequired: false
      });
    } else {
      clearCheckoutSessionV2Storage();
    }
  }, [checkoutId, clearV2PaymentIdentityState, persistV2StoragePaymentCleared]);

  const enterCheckoutRecovery = useCallback((cid, guestEmail = '') => {
    const id = String(cid || checkoutId || '').trim();
    if (!id) return false;
    writeCheckoutRecoveryState(id, {
      paymentMayHaveSucceeded: true,
      startedAt: new Date().toISOString(),
      guestEmail: guestEmail || formData.email || ''
    });
    setPaymentMayHaveSucceeded(true);
    setRecoveryActive(true);
    setRecoveryConfirmed(false);
    setError(null);
    setStripeError(null);
    setSubmitLoading(false);
    return true;
  }, [checkoutId, formData.email]);

  const handleRecoveryConfirmed = useCallback(() => {
    const em =
      (formData.email || '').trim().toLowerCase() ||
      (checkoutId ? readCheckoutRecoveryState(checkoutId)?.guestEmail : '') ||
      '';
    setRecoveryActive(true);
    setPaymentMayHaveSucceeded(true);
    setRecoveryConfirmed(true);
    setSubmitLoading(false);
    setError(null);
    if (checkoutId) clearCheckoutRecoveryState(checkoutId);
    clearCheckoutStorageAfterSuccessfulBooking();
    // Confirmed recovery must not disclose a booking identifier. The guest is
    // shown a truthful confirmed state and reads details via email/success link.
    if (em && typeof sessionStorage !== 'undefined') {
      try {
        sessionStorage.setItem('dd_checkout_recovery_confirmed_email', em);
      } catch {
        /* ignore */
      }
    }
  }, [checkoutId, formData.email]);

  const handleRecoveryNeedsReview = useCallback(() => {
    setRecoveryActive(true);
    setRecoveryConfirmed(false);
    setSubmitLoading(false);
  }, []);

  const handleRecoveryPaymentFailed = useCallback((payload) => {
    setRecoveryActive(true);
    setRecoveryConfirmed(false);
    setPaymentMayHaveSucceeded(false);
    if (payload?.canRetryPayment) {
      setError(t('confirm.paymentFailed'));
    }
  }, [t]);

  const {
    statusPayload: recoveryStatus,
    delayed: recoveryDelayed,
    networkError: recoveryNetworkError
  } = useCheckoutRecoveryPolling({
    checkoutId,
    enabled: (recoveryActive || paymentMayHaveSucceeded) && Boolean(checkoutId),
    onConfirmed: handleRecoveryConfirmed,
    onNeedsReview: handleRecoveryNeedsReview,
    onPaymentFailed: handleRecoveryPaymentFailed
  });

  const recoveryPanelPhase = recoveryConfirmed
    ? 'confirmed'
    : mapStatusToPanelPhase({
        status: recoveryStatus?.status,
        delayed: recoveryDelayed
      });

  const hidePaymentControls = shouldHidePaymentControls({
    flagEnabled: checkoutRecoveryUxEnabled,
    recoveryActive,
    paymentMayHaveSucceeded
  });
  const recoveryVisible = hidePaymentControls;

  useEffect(() => {
    if (!checkoutId) return;
    const stored = readCheckoutRecoveryState(checkoutId);
    if (stored?.paymentMayHaveSucceeded) {
      setPaymentMayHaveSucceeded(true);
    }
  }, [checkoutId]);

  const createBooking = useCallback(async (paymentIntentId = null) => {

    const attr = getAttributionPayload();
    const bookingData = buildCreateBookingPayload({
      bookingEntityType,
      bookingEntityId,
      checkIn,
      checkOut,
      adults,
      children,
      selectedExpKeys,
      formData,
      checkoutId,
      voucherRedemptionId,
      lockedPromoCode,
      appliedVoucherCode,
      language,
      paymentIntentId,
      cancellationPolicy: serverQuote?.cancellationPolicy || null,
      attribution: attr,
      metaClientContext: getMetaClientContextPayload()
    });
    const response = await bookingAPI.create(bookingData);
    if (response.data.success) {
      if (checkoutId) clearCheckoutRecoveryState(checkoutId);
      setRecoveryActive(false);
      setPaymentMayHaveSucceeded(false);
      setRecoveryConfirmed(false);
      clearCheckoutStorageAfterSuccessfulBooking();
      const bookingId = response.data.data?.booking?._id;
      if (bookingId) {
        const em = formData.email.trim().toLowerCase();
        try {
          sessionStorage.setItem(`dd_booking_guest_${bookingId}`, em);
        } catch (e) { /* ignore */ }
        navigate(`/booking-success/${bookingId}`, { replace: true, state: { guestEmail: em } });
      } else {
        navigate('/');
      }
    } else {
      throw new Error(response.data.message || t('confirm.bookingFailed'));
    }
  }, [bookingEntityId, bookingEntityType, checkIn, checkOut, adults, children, formData, selectedExpKeys, experiences, navigate, lockedPromoCode, appliedVoucherCode, voucherRedemptionId, t, language, checkoutId]);

  /**
   * Batch 2 sequence: persist finalizeIntent → receive hash/version → ensure/sync canonical PI.
   * Client never computes the authoritative hash.
   */
  const persistFinalizeIntentAndSyncPayment = useCallback(async () => {
    if (!shouldPersistFinalizeIntent()) {
      return { skipped: true };
    }
    if (!checkoutId) {
      throw new Error('Checkout session is missing. Please continue to payment first.');
    }
    if (!formData.agreedToTerms || !formData.agreedToActivityRisk) {
      throw new Error('Please accept both required legal acknowledgments before completing your booking.');
    }

    const attr = getAttributionPayload();
    const payload = buildFinalizeIntentClientPayload({
      formData,
      selectedExpKeys,
      language,
      attribution: attr && Object.values(attr).some(Boolean) ? attr : null,
      metaClientContext: getMetaClientContextPayload(),
      expectedSessionVersion: sessionVersion,
      cancellationPolicy: serverQuote?.cancellationPolicy || null
    });

    const persistRes = await bookingAPI.persistFinalizeIntent(checkoutId, payload);
    if (!persistRes.data?.success || !persistRes.data?.finalizeIntentHash) {
      throw new Error(persistRes.data?.message || 'Could not save booking details before payment.');
    }

    const nextSessionVersion = Number(persistRes.data.sessionVersion) || sessionVersion;
    setSessionVersion(nextSessionVersion);

    if (noPaymentRequired || fullVoucherCoverage) {
      return {
        skipped: false,
        finalizeIntentHash: persistRes.data.finalizeIntentHash,
        sessionVersion: nextSessionVersion,
        metadataSync: persistRes.data.metadataSync || null
      };
    }

    // Re-ensure canonical PI so metadata carries finalizeIntentHash before confirmPayment.
    // Server persists finalizeIntent from this same payload when missing (no two-request race).
    const ensurePayload = {
      checkIn: formatDateOnlyLocal(checkIn),
      checkOut: formatDateOnlyLocal(checkOut),
      adults,
      children,
      experienceKeys: Array.from(selectedExpKeys).sort(),
      checkoutId,
      ...payload,
      quoteDeliveryRequested: false,
      bookingReminderConsent: false,
      marketingConsent: false
    };
    if (bookingEntityType === 'cabinType') {
      ensurePayload.cabinTypeId = bookingEntityId;
    } else {
      ensurePayload.cabinId = bookingEntityId;
    }
    if (lockedPromoCode) ensurePayload.promoCode = lockedPromoCode;
    if (appliedVoucherCode) ensurePayload.voucherCode = appliedVoucherCode;
    if (formData.email?.trim()) {
      ensurePayload.guestEmail = formData.email.trim().toLowerCase();
    }

    const ensureRes = await bookingAPI.createPaymentIntent(ensurePayload);
    if (!ensureRes.data?.success) {
      throw new Error(ensureRes.data?.message || 'Could not synchronize payment before confirmation.');
    }
    if (
      ensureRes.data.metadataSync?.synced === false &&
      ensureRes.data.finalizeIntentHash &&
      !ensureRes.data.noPaymentRequired
    ) {
      // Server may not surface metadataSync on ensure; rely on persist result + hash presence.
    }
    if (persistRes.data.metadataSync && persistRes.data.metadataSync.synced === false) {
      const reason = persistRes.data.metadataSync.reason;
      if (reason && reason !== 'no_canonical_pi' && reason !== 'idempotent_no_change' && reason !== 'already_current') {
        throw new Error('Could not synchronize payment details. Please try again before paying.');
      }
    }

    const nextCanonical = ensureRes.data.canonicalPaymentIntentId || canonicalPaymentIntentId;
    const nextHash = String(ensureRes.data.quoteSnapshotHash || quoteSnapshotHash || '').trim();
    const nextSecret = ensureRes.data.clientSecret || clientSecret;
    if (nextCanonical) setCanonicalPaymentIntentId(nextCanonical);
    if (nextHash) setQuoteSnapshotHash(nextHash);
    if (nextSecret) setClientSecret(nextSecret);
    if (ensureRes.data.sessionVersion != null) {
      setSessionVersion(Number(ensureRes.data.sessionVersion) || nextSessionVersion);
    }

    return {
      skipped: false,
      finalizeIntentHash: persistRes.data.finalizeIntentHash,
      sessionVersion: Number(ensureRes.data.sessionVersion) || nextSessionVersion,
      metadataSync: persistRes.data.metadataSync || null,
      clientSecret: nextSecret
    };
  }, [
    checkoutId,
    formData,
    selectedExpKeys,
    language,
    sessionVersion,
    noPaymentRequired,
    fullVoucherCoverage,
    checkIn,
    checkOut,
    adults,
    children,
    bookingEntityType,
    bookingEntityId,
    lockedPromoCode,
    appliedVoucherCode,
    canonicalPaymentIntentId,
    quoteSnapshotHash,
    clientSecret
  ]);

  const handleConfirmAndPay = useCallback(async () => {
    if (
      !bookingEntityId ||
      !checkIn ||
      !checkOut ||
      !pricing ||
      !serverQuote ||
      shouldBlockCardPaymentPrecheck(serverQuote, { noPaymentRequired, fullVoucherCoverage })
    ) {
      return;
    }
    if (!formData.agreedToTerms || !formData.agreedToActivityRisk) {
      setError('Please accept both required legal acknowledgments before completing your booking.');
      return;
    }
    if (checkoutSessionV2Enabled && noPaymentRequired) {
      const submitCheck = shouldAllowV2NoPaymentSubmit({ noPaymentRequired, checkoutId });
      if (!submitCheck.allowed) {
        setError(V2_NO_PAYMENT_MISSING_CHECKOUT_MESSAGE);
        resetV2NoPaymentSubmitState();
        return;
      }
    }
    if (legacyRecoveryClaimState === 'blocked') {
      setError(
        'We could not verify your previous payment session. Please do not make another payment; check your email or contact support.'
      );
      return;
    }
    const legacyClaimed = await claimLegacyRecoveryTokenIfNeeded();
    if (!legacyClaimed) {
      setError(
        'We could not verify your previous payment session. Please do not make another payment; check your email or contact support.'
      );
      return;
    }
    setSubmitLoading(true);
    setError(null);
    try {
      if (!stripeEnabled) {
        emitCheckoutStartedFunnel(checkoutId || null);
      }
      if (appliedVoucherCode && !voucherRedemptionId) {
        throw new Error('Please continue to payment first so we can reserve your voucher.');
      }
      if (shouldPersistFinalizeIntent()) {
        await persistFinalizeIntentAndSyncPayment();
      }
      await createBooking(null);
    } catch (err) {
      let preservedPayment = false;
      if (checkoutSessionV2Enabled) {
        preservedPayment = applyV2CreateBookingErrorState(err) === true;
      }
      setError(
        preservedPayment
          ? 'We could not verify your previous payment session. Please do not make another payment; check your email or contact support.'
          : mapCreateBookingErrorMessage(err, t('confirm.bookingFailed'))
      );
    } finally {
      setSubmitLoading(false);
    }
  }, [
    bookingEntityId,
    checkIn,
    checkOut,
    pricing,
    serverQuote,
    createBooking,
    t,
    formData.agreedToTerms,
    formData.agreedToActivityRisk,
    appliedVoucherCode,
    voucherRedemptionId,
    noPaymentRequired,
    fullVoucherCoverage,
    checkoutId,
    stripeEnabled,
    emitCheckoutStartedFunnel,
    resetV2NoPaymentSubmitState,
    applyV2CreateBookingErrorState,
    persistFinalizeIntentAndSyncPayment,
    legacyRecoveryClaimState,
    claimLegacyRecoveryTokenIfNeeded
  ]);

  const handleStripeSubmit = useCallback(async (stripe, elements) => {
    if (
      !bookingEntityId ||
      !checkIn ||
      !checkOut ||
      !pricing ||
      !serverQuote ||
      shouldBlockCardPaymentPrecheck(serverQuote, { noPaymentRequired, fullVoucherCoverage })
    ) {
      return;
    }
    if (!formData.agreedToTerms || !formData.agreedToActivityRisk) {
      setError('Please accept both required legal acknowledgments before completing your booking.');
      return;
    }
    if (appliedVoucherCode && !voucherRedemptionId) {
      setError('Please continue to payment first so we can reserve your voucher.');
      return;
    }
    if (legacyRecoveryClaimState === 'blocked') {
      setError(
        'We could not verify your previous payment session. Please do not make another payment; check your email or contact support.'
      );
      return;
    }
    const legacyClaimedForStripe = await claimLegacyRecoveryTokenIfNeeded();
    if (!legacyClaimedForStripe) {
      setError(
        'We could not verify your previous payment session. Please do not make another payment; check your email or contact support.'
      );
      return;
    }
    setSubmitLoading(true);
    setError(null);
    setStripeError(null);
    let confirmationStarted = false;
    try {
      let paymentSync = null;
      if (shouldPersistFinalizeIntent()) {
        paymentSync = await persistFinalizeIntentAndSyncPayment();
      }
      if (paymentSync?.clientSecret && paymentSync.clientSecret !== clientSecret) {
        throw new Error('Payment details were refreshed. Please press Confirm and pay again.');
      }
      const pendingBase = {
        cabinId: bookingEntityId,
        bookingEntityId,
        bookingEntityType,
        bookingEntitySlug,
        confirmPath,
        checkIn: formatDateOnlyLocal(checkIn),
        checkOut: formatDateOnlyLocal(checkOut),
        adults,
        children,
        checkoutId,
        voucherRedemptionId,
        voucherCode: appliedVoucherCode || undefined,
        promoCode: lockedPromoCode || undefined,
        formData: { ...formData },
        legalCancellationPolicy: serverQuote?.cancellationPolicy || null,
        experiences: Array.from(selectedExpKeys).map((key) => {
          const exp = experiences.find((e) => e.key === key);
          const qty = exp?.unit === 'per_guest' ? adults + children : 1;
          return { key, quantity: qty, priceAtBooking: exp?.price || 0, currency: 'BGN' };
        })
      };
      const pendingPayload = checkoutSessionV2Enabled
        ? buildV2PendingCheckoutPayload(pendingBase, {
            checkoutId,
            canonicalPaymentIntentId,
            quoteSnapshotHash,
            noPaymentRequired,
            voucherRedemptionId
          })
        : pendingBase;
      // Only failures after entering Stripe confirmation have an unresolved
      // payment outcome. Preparation and local storage can fail safely before it.
      if (typeof stripe?.confirmPayment !== 'function' || !elements) {
        throw new Error('Secure card payment is temporarily unavailable. Please try again.');
      }
      sessionStorage.setItem('confirm-booking-pending', JSON.stringify(pendingPayload));
      confirmationStarted = true;
      const { error: stripeError, paymentIntent } = await stripe.confirmPayment({
        elements,
        confirmParams: {
          return_url: `${window.location.origin}${confirmPath}`,
          payment_method_data: {
            billing_details: {
              name: `${formData.firstName} ${formData.lastName}`,
              email: formData.email,
              phone: formData.phone
            }
          }
        }
      });
      if (stripeError) {
        if (isAmbiguousStripeConfirmation({ error: stripeError })) {
          enterCheckoutRecovery(checkoutId, formData.email);
          return;
        }
        setStripeError(stripeError.message || t('confirm.paymentFailed'));
        setSubmitLoading(false);
        return;
      }
      if (isAmbiguousStripeConfirmation({ paymentIntent })) {
        // Ambiguous confirmation: the payment may still succeed. Never invite
        // another payment; switch to the read-only recovery panel instead.
        enterCheckoutRecovery(checkoutId, formData.email);
        return;
      }
      if (paymentIntent?.status === 'succeeded') {
        enterCheckoutRecovery(checkoutId, formData.email);
        try {
          await createBooking(paymentIntent.id);
        } catch (bookErr) {
          if (bookErr.response?.status === 409 && bookErr.response?.data?.refundInitiated && bookErr.response?.data?.paymentIntentId) {
            const d = bookErr.response.data;
            const params = new URLSearchParams();
            params.set('payment_intent', d.paymentIntentId);
            if (d.guestEmail) params.set('email', d.guestEmail);
            if (d.checkIn) params.set('checkIn', d.checkIn);
            if (d.checkOut) params.set('checkOut', d.checkOut);
            if (d.adults != null) params.set('adults', String(d.adults));
            if (d.children != null) params.set('children', String(d.children));
            navigate(`/booking-refund?${params.toString()}`, { replace: true });
            return;
          }
          if (
            shouldStartPollingAfterBookingCreateFailure({
              flagEnabled: checkoutRecoveryUxEnabled,
              paymentMayHaveSucceeded: true
            })
          ) {
            enterCheckoutRecovery(checkoutId, formData.email);
            return;
          }
          throw bookErr;
        }
      }
    } catch (err) {
      if (err.response?.data?.code === 'PAYMENT_PROCESSING') {
        enterCheckoutRecovery(checkoutId, formData.email);
        return;
      }
      if (confirmationStarted && !err.response && isAmbiguousStripeConfirmation({ error: err })) {
        // Network/timeout/unknown failure after confirmation started: the
        // original payment outcome is unresolved, so do not offer another try.
        enterCheckoutRecovery(checkoutId, formData.email);
        return;
      }
      if (err.response?.status === 409 && err.response?.data?.refundInitiated && err.response?.data?.paymentIntentId) {
        const d = err.response.data;
        const params = new URLSearchParams();
        params.set('payment_intent', d.paymentIntentId);
        if (d.guestEmail) params.set('email', d.guestEmail);
        if (d.checkIn) params.set('checkIn', d.checkIn);
        if (d.checkOut) params.set('checkOut', d.checkOut);
        if (d.adults != null) params.set('adults', String(d.adults));
        if (d.children != null) params.set('children', String(d.children));
        navigate(`/booking-refund?${params.toString()}`, { replace: true });
        return;
      }
      setError(mapCreateBookingErrorMessage(err, t('confirm.paymentFailed')));
    } finally {
      setSubmitLoading(false);
    }
  }, [
    bookingEntityId,
    bookingEntitySlug,
    bookingEntityType,
    checkIn,
    checkOut,
    pricing,
    serverQuote,
    adults,
    children,
    formData,
    selectedExpKeys,
    experiences,
    createBooking,
    enterCheckoutRecovery,
    confirmPath,
    lockedPromoCode,
    appliedVoucherCode,
    voucherRedemptionId,
    canonicalPaymentIntentId,
    quoteSnapshotHash,
    noPaymentRequired,
    navigate,
    t,
    persistFinalizeIntentAndSyncPayment,
    checkoutId,
    clientSecret,
    legacyRecoveryClaimState,
    claimLegacyRecoveryTokenIfNeeded
  ]);

  const hasGuestInfo =
    !!formData.firstName?.trim() &&
    !!formData.lastName?.trim() &&
    !!formData.email?.trim() &&
    !!formData.phone?.trim();
  const hasValidGuestInfo = hasGuestInfo && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(formData.email.trim());
  const hasLegalAcceptance = !!formData.agreedToTerms && !!formData.agreedToActivityRisk;

  const paymentPrecheckMessages = useMemo(() => {
    const msgs = [];
    if (!hasValidGuestInfo) msgs.push('Add valid guest details (name, email, phone) above.');
    if (!hasLegalAcceptance) msgs.push('Tick both legal acknowledgement checkboxes above.');
    if (quoteLoading) msgs.push('Price is still loading—please wait.');
    if (quoteError) msgs.push(`Price could not be loaded: ${quoteError}`);
    if (!serverQuote) msgs.push('No price quote is available yet.');
    if (serverQuote && shouldBlockCardPaymentPrecheck(serverQuote, { noPaymentRequired, fullVoucherCoverage })) {
      msgs.push('No card payment is required for this booking (total is below the minimum for online card payment).');
    }
    return msgs;
  }, [hasValidGuestInfo, hasLegalAcceptance, quoteLoading, quoteError, serverQuote, noPaymentRequired, fullVoucherCoverage]);

  const precheckDisabled =
    !hasValidGuestInfo ||
    !hasLegalAcceptance ||
    quoteLoading ||
    !!quoteError ||
    !serverQuote ||
    shouldBlockCardPaymentPrecheck(serverQuote, { noPaymentRequired, fullVoucherCoverage });

  const skipCardPaymentUi = fullVoucherCoverage || (checkoutSessionV2Enabled && noPaymentRequired);
  const paymentState = resolveBookingPaymentState({
    recovering: recoveryVisible,
    skipCardPaymentUi,
    stripeEnabled,
    stripeAvailable: Boolean(stripePromise) && !stripeClientError,
    appliedVoucherCode,
    clientSecret,
    checkoutInitLoading,
    checkoutInitError
  });
  const showPaymentElement = Boolean(stripePromise && clientSecret && !skipCardPaymentUi);

  const v2PaymentElementKey = useMemo(() => {
    if (!checkoutSessionV2Enabled || !showPaymentElement) {
      return null;
    }
    return buildV2PaymentElementKey({
      checkoutId,
      canonicalPaymentIntentId,
      quoteSnapshotHash
    });
  }, [checkoutId, canonicalPaymentIntentId, quoteSnapshotHash, showPaymentElement]);

  const continueToPayMessages = useMemo(() => {
    const msgs = [...paymentPrecheckMessages];
    if (!pricing) msgs.push('Stay and dates are incomplete so we cannot calculate the price yet.');
    return msgs;
  }, [paymentPrecheckMessages, pricing]);

  const continueToPayDisabled =
    checkoutInitLoading ||
    !pricing ||
    precheckDisabled ||
    legacyRecoveryClaimState === 'claiming' ||
    legacyRecoveryClaimState === 'blocked' ||
    (paymentChoice === 'split' && (!splitPaymentOffer || !futureChargeConsentAccepted));

  const handlePaymentElementReady = useCallback(() => {
    setPaymentElementReady(true);
    setStripeSlowHint(false);
  }, []);

  const handlePaymentElementLoadError = useCallback(() => {
    setPaymentElementLoadError(
      'The secure card form could not load. Please refresh the page or open it in Chrome/Safari.'
    );
    setStripeSlowHint(false);
  }, []);

  useEffect(() => {
    if (!stripePromise || !clientSecret || skipCardPaymentUi) {
      setPaymentElementReady(false);
      setPaymentElementLoadError(null);
      setStripeSlowHint(false);
      return;
    }
    setPaymentElementReady(false);
    setPaymentElementLoadError(null);
    setStripeSlowHint(false);
    const id = window.setTimeout(() => setStripeSlowHint(true), 9000);
    return () => window.clearTimeout(id);
  }, [clientSecret, skipCardPaymentUi, stripePromise]);

  if (loading) {
    return (
      <>
        <Seo
          title={t('confirm.seoLoadingTitle')}
          description={t('confirm.seoLoadingDescription')}
          canonicalPath={confirmPath}
          noindex
        />
        <div className="min-h-screen bg-[#F7F4EE] flex items-center justify-center">
          <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-[#81887A]" />
        </div>
      </>
    );
  }

  if (!cabin) {
    return (
      <>
        <Seo
          title={t('confirm.seoLoadingTitle')}
          description={t('confirm.seoLoadingDescription')}
          canonicalPath={confirmPath}
          noindex
        />
        <div className="min-h-screen bg-[#F7F4EE] flex items-center justify-center px-4">
          <div className="max-w-md w-full p-6 bg-white border border-red-200 rounded-xl text-red-800 text-sm">
            {error || t('confirm.failedToLoadStay')}
            <div className="mt-4">
              <button
                type="button"
                onClick={() => navigate(-1)}
                className="text-[#81887A] underline"
              >
                {t('confirm.closeAria')}
              </button>
            </div>
          </div>
        </div>
      </>
    );
  }

  const coverImage = getListingCoverImage(cabin).url;
  const cabinName = cabin.name || t('confirm.cabinFallback');

  return (
    <>
      <Seo
        title={t('confirm.seoTitleWithCabin', { cabinName })}
        description={t('confirm.seoDescriptionWithCabin', { cabinName })}
        canonicalPath={confirmPath}
        noindex
      />
      <div className="min-h-screen bg-[#F7F4EE] pb-32 md:pb-0">
        <div className="max-w-2xl mx-auto px-4 py-6 md:py-10">
        {/* Header */}
        <header className="flex items-center justify-between mb-6">
          <h1 className="text-xl font-semibold text-gray-900">{t('cta.confirmAndPay')}</h1>
          <button
            type="button"
            onClick={() => navigate(-1)}
            className="w-10 h-10 rounded-full flex items-center justify-center text-gray-600 hover:bg-gray-200"
            aria-label={t('confirm.closeAria')}
          >
            <X className="w-5 h-5" />
          </button>
        </header>

        {error && (
          <div className="mb-4 p-4 bg-red-50 border border-red-200 rounded-lg text-red-800 text-sm">
            {error}
          </div>
        )}

        {/* Cabin card */}
        <div className="flex gap-4 p-4 bg-white rounded-xl border border-gray-200 shadow-sm mb-6">
          <div className="w-24 h-24 flex-shrink-0 rounded-lg overflow-hidden bg-gray-100">
            {coverImage && (
              <img
                src={normalizeSrc(coverImage)}
                alt={cabinName}
                className="w-full h-full object-cover"
              />
            )}
          </div>
          <div className="min-w-0 flex-1">
            <p className="font-medium text-gray-900 truncate">{cabinName}</p>
            {cabin.averageRating > 0 && (
              <p className="text-sm text-gray-600 flex items-center gap-1 mt-0.5">
                <span className="text-amber-500">★</span> {cabin.averageRating.toFixed(2)}
                {cabin.reviewsCount > 0 && (
                  <span> ({cabin.reviewsCount})</span>
                )}
              </p>
            )}
            {cabin.badges?.guestFavorite?.enabled && (
              <span className="inline-flex items-center gap-1 mt-1 text-xs text-gray-500">
                {t('confirm.guestFavorite')}
              </span>
            )}
          </div>
        </div>

        {/* Guest details */}
        <div className="mb-6 p-6 bg-white rounded-xl border border-gray-200 shadow-sm">
          <h2 className="text-lg font-semibold text-gray-900 mb-4">{t('confirm.guestDetailsTitle')}</h2>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
            <div>
              <label htmlFor="confirm-first-name" className="label-editorial">{t('confirm.firstName')}</label>
              <input
                id="confirm-first-name"
                type="text"
                value={formData.firstName}
                onChange={(e) => handleFormChange('firstName', e.target.value)}
                className="input-editorial"
                autoComplete="given-name"
                placeholder={t('confirm.firstName')}
              />
            </div>
            <div>
              <label htmlFor="confirm-last-name" className="label-editorial">{t('confirm.lastName')}</label>
              <input
                id="confirm-last-name"
                type="text"
                value={formData.lastName}
                onChange={(e) => handleFormChange('lastName', e.target.value)}
                className="input-editorial"
                autoComplete="family-name"
                placeholder={t('confirm.lastName')}
              />
            </div>
            <div>
              <label htmlFor="confirm-email" className="label-editorial">{t('confirm.email')}</label>
              <input
                id="confirm-email"
                type="email"
                value={formData.email}
                onChange={(e) => handleFormChange('email', e.target.value)}
                className="input-editorial"
                autoComplete="email"
                placeholder={t('confirm.email')}
              />
            </div>
            <div>
              <label htmlFor="confirm-phone" className="label-editorial">{t('confirm.phone')}</label>
              <input
                id="confirm-phone"
                type="tel"
                value={formData.phone}
                onChange={(e) => handleFormChange('phone', e.target.value)}
                className="input-editorial"
                autoComplete="tel"
                placeholder={t('confirm.phonePlaceholder')}
              />
            </div>
          </div>
          <div className="mt-5">
            <label htmlFor="confirm-special-requests" className="label-editorial">{t('confirm.specialRequests')}</label>
            <textarea
              id="confirm-special-requests"
              value={formData.specialRequests}
              onChange={(e) => handleFormChange('specialRequests', e.target.value)}
              className="input-editorial min-h-[96px] resize-y"
              placeholder={t('confirm.specialRequestsPlaceholder')}
            />
          </div>
          {!hasValidGuestInfo && (
            <p className="mt-4 text-sm text-amber-700">
              {t('confirm.addGuestDetailsHint')}
            </p>
          )}
        </div>

        {/* Dates row */}
        <div className="flex items-center justify-between py-4 border-b border-gray-200">
          <div>
            <p className="text-sm text-gray-600">{t('mobile.datesLabel')}</p>
            <p className="font-medium text-gray-900">
              {checkIn && checkOut
                ? `${formatDate(checkIn)} – ${formatDate(checkOut)}`
                : t('modal.footerSelectDates')}
            </p>
          </div>
          <button
            type="button"
            onClick={() => setDatesModalOpen(true)}
            className="text-sm font-medium text-gray-700 underline"
          >
            {t('actions.change')}
          </button>
        </div>

        {/* Guests row */}
        <div className="flex items-center justify-between py-4 border-b border-gray-200">
          <div>
            <p className="text-sm text-gray-600">{t('fields.guests')}</p>
            <p className="font-medium text-gray-900">{guestSummary}</p>
          </div>
          <button
            type="button"
            onClick={() => setGuestsModalOpen(true)}
            className="text-sm font-medium text-gray-700 underline"
          >
            {t('actions.change')}
          </button>
        </div>

        {/* Promo code — mobile: stacked control; md+: same row rhythm as Dates / Guests / Total (text link right) */}
        <div className="py-4 border-b border-gray-200">
          <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
            <div className="min-w-0 flex-1 w-full">
              <p className="text-sm text-gray-600 mb-2">{t('fields.promoCode')}</p>
              <input
                type="text"
                value={promoDraft}
                onChange={(e) => setPromoDraft(e.target.value)}
                autoComplete="off"
                placeholder={t('fields.optional')}
                className="w-full min-w-0 h-12 border-b border-black/15 bg-transparent px-0 text-[16px] outline-none focus:border-black/30 placeholder:text-black/40"
              />
            </div>
            <button
              type="button"
              onClick={handleApplyPromo}
              className="h-9 self-start shrink-0 rounded-lg border border-gray-300 px-4 text-sm font-medium text-gray-800 hover:bg-gray-50 md:h-auto md:w-auto md:min-w-0 md:rounded-none md:border-0 md:bg-transparent md:p-0 md:hover:bg-transparent md:text-sm md:font-medium md:text-gray-700 md:underline"
            >
              {t('cta.apply')}
            </button>
          </div>
          {promoMessage && (
            <p className="text-sm text-amber-800 mt-3">{promoMessage}</p>
          )}
          {quoteError && (
            <p className="text-sm text-red-600 mt-3">{quoteError}</p>
          )}
        </div>

        <div className="py-4 border-b border-gray-200">
          <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
            <div className="min-w-0 flex-1 w-full">
              <p className="text-sm text-gray-600 mb-2">Gift voucher code</p>
              <input
                type="text"
                value={voucherDraft}
                onChange={(e) => setVoucherDraft(e.target.value)}
                autoComplete="off"
                placeholder="DD-XXXX-XXXX-XXXX"
                className="w-full min-w-0 h-12 border-b border-black/15 bg-transparent px-0 text-[16px] outline-none focus:border-black/30 placeholder:text-black/40"
              />
            </div>
            <div className="flex flex-wrap items-start gap-2 md:gap-3">
              <button
                type="button"
                onClick={handleApplyVoucher}
                className="h-9 self-start rounded-lg border border-gray-300 px-4 text-sm font-medium text-gray-800 hover:bg-gray-50 md:h-auto md:rounded-none md:border-0 md:bg-transparent md:p-0 md:hover:bg-transparent md:text-gray-700 md:underline"
              >
                Apply
              </button>
              {appliedVoucherCode ? (
                <button
                  type="button"
                  onClick={handleRemoveVoucher}
                  className="h-9 self-start rounded-lg border border-gray-300 px-4 text-sm font-medium text-gray-800 hover:bg-gray-50 md:h-auto md:rounded-none md:border-0 md:bg-transparent md:p-0 md:hover:bg-transparent md:text-gray-700 md:underline"
                >
                  Remove
                </button>
              ) : null}
            </div>
          </div>
          {appliedVoucherCode ? (
            <div className="mt-3 text-sm text-gray-700 space-y-1">
              {previewFullVoucherCoverage ? <p>This voucher can fully cover the booking.</p> : null}
              {serverQuote?.voucherMessage ? <p className="text-amber-700">{serverQuote.voucherMessage}</p> : null}
            </div>
          ) : null}
        </div>

        {/* Total row */}
        <div className="flex items-center justify-between py-4 border-b border-gray-200">
          <div className="min-w-0 flex-1">
            <p className="text-sm text-gray-600">{t('confirm.totalPrice')}</p>
            {quoteLoading ? (
              <p className="font-medium text-gray-500 mt-0.5">{t('confirm.priceUpdating')}</p>
            ) : quoteError ? (
              <p className="font-medium text-gray-500 mt-0.5">—</p>
            ) : (
              <div className="mt-0.5 space-y-0.5">
                {displaySubtotal != null && displayDiscount > 0 && (
                  <p className="text-xs text-gray-400 line-through decoration-gray-400/80 tabular-nums">
                    {t('confirm.priceWas', { amount: Number(displaySubtotal).toLocaleString() })}
                  </p>
                )}
                {displayDiscount > 0 && (
                  <p className="text-xs text-gray-600 tabular-nums">
                    {t('confirm.promoDiscount', { amount: Number(displayDiscount).toLocaleString() })}
                  </p>
                )}
                <p className="font-medium text-gray-900 tabular-nums">
                  €{Number(displayTotal).toLocaleString()} EUR
                </p>
                {previewVoucherAppliedCents > 0 ? (
                  <>
                    <p className="text-xs text-gray-600 tabular-nums">
                      Gift voucher applied: €{(previewVoucherAppliedCents / 100).toLocaleString()}
                    </p>
                    <p className="font-semibold text-gray-900 tabular-nums">
                      Amount due today: €{(amountDueTodayCents / 100).toLocaleString()} EUR
                    </p>
                  </>
                ) : null}
              </div>
            )}
          </div>
          <button
            type="button"
            onClick={() => setPriceModalOpen(true)}
            className="text-sm font-medium text-gray-700 underline shrink-0 ml-3"
          >
            {t('confirm.priceDetails')}
          </button>
        </div>

        <div className="py-4 border-t border-gray-200 space-y-4">
          {winterDisclosure && (
            <p className="text-sm leading-relaxed text-stone-700" data-testid="confirm-winter-disclosure">
              {winterDisclosure}
              {showWinterDocumentLink && (
                <>
                  {' '}
                  <a
                    href={winterDocumentUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="underline"
                    data-testid="confirm-winter-document-link"
                  >
                    {t('confirm.winterConditionsLink')}
                  </a>
                </>
              )}
            </p>
          )}
          <label className="flex items-start gap-3 cursor-pointer">
            <input
              id="confirm-agreed-to-terms"
              type="checkbox"
              checked={!!formData.agreedToTerms}
              onChange={(e) => handleFormChange('agreedToTerms', e.target.checked)}
              className="mt-0.5 w-5 h-5 rounded border-gray-300 text-gray-900 focus:ring-gray-900"
            />
            <span
              className="text-sm text-gray-800 leading-relaxed"
              data-testid="confirm-booking-consent"
            >
              {t(CONFIRM_BOOKING_CONSENT_BEFORE_KEY)}
              <Link
                to={CONFIRM_TERMS_PATH}
                target="_blank"
                rel="noopener noreferrer"
                className="underline"
              >
                {t(CONFIRM_TERMS_LINK_KEY)}
              </Link>
              {t(CONFIRM_BOOKING_CONSENT_MIDDLE_KEY)}
              <a
                href={checkoutCancellationPolicyUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="underline"
              >
                {t(CONFIRM_CANCELLATION_POLICY_LINK_KEY)}
              </a>
              {t(CONFIRM_BOOKING_CONSENT_AFTER_KEY)}
            </span>
          </label>
          <label className="flex items-start gap-3 cursor-pointer">
            <input
              id="confirm-agreed-to-activity-risk"
              type="checkbox"
              checked={!!formData.agreedToActivityRisk}
              onChange={(e) => handleFormChange('agreedToActivityRisk', e.target.checked)}
              className="mt-0.5 w-5 h-5 rounded border-gray-300 text-gray-900 focus:ring-gray-900"
            />
            <span className="text-sm text-gray-800 leading-relaxed">
              {LEGAL_ACCEPTANCE_CHECKBOX_2_TEXT}
            </span>
          </label>
        </div>

        {/* Payment - Stripe when configured, else pay on arrival */}
        <div className="mt-6 p-6 bg-white rounded-xl border border-gray-200">
          <h2 className="text-lg font-semibold text-gray-900 mb-4">{t('confirm.paymentTitle')}</h2>
          {splitPaymentOffer && !skipCardPaymentUi ? (
            <SplitPaymentChoiceOptions
              offer={splitPaymentOffer}
              paymentChoice={paymentChoice}
              fullAmountCents={
                fullCardObligationCents || stripeAmountCents || splitPaymentOffer.totalCents
              }
              consentAccepted={futureChargeConsentAccepted}
              onPaymentChoiceChange={(choice) => {
                setPaymentChoiceTouched(true);
                setPaymentChoice(choice);
                if (choice === 'full') setFutureChargeConsentAccepted(false);
                if (clientSecret) {
                  setClientSecret(null);
                  setCanonicalPaymentIntentId(null);
                }
              }}
              onConsentChange={setFutureChargeConsentAccepted}
            />
          ) : null}
          {(() => {
            switch (paymentState.kind) {
              case 'awaiting-initiation':
              case 'preparing':
                return (
            <>
              <button
                type="button"
                onClick={initializeCheckoutPayment}
                disabled={continueToPayDisabled}
                className="w-full h-12 rounded-xl bg-[#81887A] text-white font-semibold hover:opacity-95 disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {checkoutInitLoading
                  ? 'Preparing secure payment…'
                  : 'Continue to secure payment'}
              </button>
              {continueToPayDisabled && !checkoutInitLoading ? (
                <div className="mt-3 space-y-1 text-sm text-gray-700" role="status" aria-live="polite">
                  {continueToPayMessages.map((msg, i) => (
                    <p key={i}>{msg}</p>
                  ))}
                </div>
              ) : null}
            </>
                );

              case 'recovering':
                return (
            <div className="mb-6">
              <CheckoutRecoveryPanel
                phase={recoveryPanelPhase}
                checkoutId={checkoutId || ''}
                bookingReference={recoveryStatus?.bookingReference || null}
                onCheckStatus={async () => {
                  if (!checkoutId) return;
                  try {
                    const result = await bookingAPI.getCheckoutRecoveryStatus(checkoutId);
                    if (result?.status === 'confirmed') {
                      handleRecoveryConfirmed(result);
                    }
                  } catch (e) {
                    /* keep calm checking state */
                  }
                }}
                canRetryPayment={
                  recoveryStatus?.status === 'payment_failed' &&
                  recoveryStatus?.canRetryPayment === true
                }
                onRetryPayment={() => {
                  clearCheckoutRecoveryState(checkoutId);
                  setRecoveryActive(false);
                  setRecoveryConfirmed(false);
                  setPaymentMayHaveSucceeded(false);
                  setError(null);
                }}
              />
              {recoveryNetworkError ? (
                <p className="mt-3 text-center text-sm text-stone-500" role="status">
                  Still checking your reservation status…
                </p>
              ) : null}
              {paymentState.preparationError ? (
                <p role="alert" className="mt-3 text-sm text-red-600">
                  {paymentState.preparationError}
                </p>
              ) : null}
            </div>
                );

              case 'collecting-payment':
                return (

            <>
              <p className="text-sm text-gray-600 mb-4">
                {voucherAppliedCents > 0
                  ? `Voucher applied: €${(voucherAppliedCents / 100).toLocaleString()} | Remaining card payment: €${(stripeAmountCents / 100).toLocaleString()}`
                  : `Card payment: €${(stripeAmountCents / 100).toLocaleString()}`}
              </p>
              {paymentElementLoadError ? (
                <p className="text-sm text-red-600 mb-3">{paymentElementLoadError}</p>
              ) : null}
              {!paymentElementLoadError && !paymentElementReady ? (
                <div className="mb-4 space-y-2">
                  <p className="text-sm text-gray-600">Loading secure card form…</p>
                  {stripeSlowHint ? (
                    <p className="text-sm text-amber-800">
                      The secure card form is taking longer than expected. If you are using Instagram or Facebook&apos;s
                      in-app browser, open this page in Chrome or Safari and try again.
                    </p>
                  ) : null}
                </div>
              ) : null}
              <Elements
                key={checkoutSessionV2Enabled ? v2PaymentElementKey : undefined}
                stripe={stripePromise}
                options={{ clientSecret }}
              >
                <PaymentFormInner
                  onSubmit={handleStripeSubmit}
                  loading={submitLoading}
                  precheckDisabled={precheckDisabled}
                  precheckMessages={paymentPrecheckMessages}
                  onPaymentElementReady={handlePaymentElementReady}
                  onPaymentElementLoadError={handlePaymentElementLoadError}
                />
              </Elements>
              {stripeError && (
                <p className="mt-2 text-sm text-red-600">{stripeError}</p>
              )}
            </>
                );

              case 'no-card-required':
                return (
            <>
              <p className="text-sm text-gray-600 mb-4">
                {voucherAppliedCents > 0
                  ? `Voucher applied: €${(voucherAppliedCents / 100).toLocaleString()} | Remaining card payment: €0`
                  : 'Card payment: €0'}
              </p>
              <button
                type="button"
                onClick={handleConfirmAndPay}
                disabled={
                  submitLoading ||
                  !pricing ||
                  precheckDisabled
                }
                className="w-full h-12 rounded-xl bg-[#81887A] text-white font-semibold hover:opacity-95 disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {submitLoading ? t('confirm.submittingPayment') : 'Complete booking'}
              </button>
              {!submitLoading && (!pricing || precheckDisabled) ? (
                <div className="mt-3 space-y-1 text-sm text-gray-700" role="status" aria-live="polite">
                  {continueToPayMessages.map((msg, i) => (
                    <p key={i}>{msg}</p>
                  ))}
                </div>
              ) : null}
            </>
                );

              case 'pay-on-arrival':
                return (
            <>
              <p className="text-sm text-gray-600 mb-4">
                {t('confirm.payOnArrivalNote')}
              </p>
              <button
                type="button"
                onClick={handleConfirmAndPay}
                disabled={
                  submitLoading ||
                  !pricing ||
                  precheckDisabled
                }
                className="w-full h-12 rounded-xl bg-[#81887A] text-white font-semibold hover:opacity-95 disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {submitLoading
                  ? t('confirm.submittingPayment')
                  : t('confirm.confirmPayWithAmount', { amount: Number(displayTotal).toLocaleString() })}
              </button>
              {!submitLoading && (!pricing || precheckDisabled) ? (
                <div className="mt-3 space-y-1 text-sm text-gray-700" role="status" aria-live="polite">
                  {continueToPayMessages.map((msg, i) => (
                    <p key={i}>{msg}</p>
                  ))}
                </div>
              ) : null}
            </>
                );
              case 'checking-capability':
                return <p role="status" className="text-sm text-gray-600">Checking payment availability…</p>;
              case 'preparation-failed':
                return (
                  <div role="alert" className="space-y-3">
                    <p className="text-sm text-red-600">{paymentState.message}</p>
                    {paymentState.cardUnavailable ? (
                      <p className="text-sm text-red-700">
                        Secure card payment is temporarily unavailable. Please refresh the page or contact support before trying again. Do not submit another booking.
                      </p>
                    ) : null}
                    <button
                      type="button"
                      onClick={paymentState.cardUnavailable
                        ? () => window.location.reload()
                        : initializeCheckoutPayment}
                      disabled={!paymentState.cardUnavailable && continueToPayDisabled}
                      className="text-sm font-semibold text-[#81887A] underline disabled:opacity-50"
                    >
                      {paymentState.cardUnavailable
                        ? 'Refresh checkout'
                        : paymentState.message === V2_CHECKOUT_RESTART_MESSAGE
                          ? 'Continue to secure payment'
                          : 'Retry'}
                    </button>
                  </div>
                );
              case 'unavailable':
                return (
                  <div role="alert" className="space-y-3 text-sm text-red-700">
                    <p>Secure card payment is temporarily unavailable. Please refresh the page or contact support before trying again. Do not submit another booking.</p>
                    <button type="button" onClick={() => window.location.reload()} className="text-sm font-semibold text-[#81887A] underline">
                      Refresh checkout
                    </button>
                  </div>
                );
              default:
                console.error('Unknown booking payment state:', paymentState.kind);
                return <p role="alert" className="text-sm text-red-700">Payment is unavailable. Please refresh the page or contact support.</p>;
            }
          })()}
        </div>
        </div>

        {/* Modals */}
        <ChangeDatesModal
          isOpen={datesModalOpen}
          onClose={() => setDatesModalOpen(false)}
          checkIn={checkIn}
          checkOut={checkOut}
          onSave={handleDatesSave}
        />
        <ChangeGuestsModal
          isOpen={guestsModalOpen}
          onClose={() => setGuestsModalOpen(false)}
          adults={adults}
          childGuestCount={children}
          babies={babies}
          pets={pets}
          maxGuests={maxGuests}
          allowPets={allowPets}
          onSave={handleGuestsSave}
        />
        <PriceDetailsModal
          isOpen={priceModalOpen}
          onClose={() => setPriceModalOpen(false)}
          nights={pricing?.totalNights}
          pricePerNight={pricing?.pricePerNight}
          totalPrice={displayTotal}
          serverSubtotal={displaySubtotal != null ? displaySubtotal : undefined}
          discountAmount={displayDiscount}
          extras={experienceExtras}
        />
      </div>
    </>
  );
}

export default ConfirmBooking;
