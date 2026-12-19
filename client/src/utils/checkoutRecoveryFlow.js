/**
 * Pure helpers for Batch 9 recovery UX transitions (unit-tested).
 */

export function shouldEnterRecoveryAfterPayment({
  paymentMayHaveSucceeded = false
} = {}) {
  // Truthful post-payment recovery is a safety requirement, not an optional
  // feature: once payment may have succeeded we must never show pay-again copy.
  return paymentMayHaveSucceeded === true;
}

export function mapStatusToPanelPhase({ status = null, delayed = false } = {}) {
  const s = String(status || '');
  if (s === 'needs_review') return 'needs_review';
  if (s === 'payment_failed') return 'payment_failed';
  if (s === 'confirmed') return 'confirmed';
  if (delayed && (s === 'finalizing' || s === 'checking_payment' || !s)) {
    return 'delayed';
  }
  if (s === 'checking_payment') return 'checking_payment';
  return 'finalizing';
}

export function shouldHidePaymentControls({
  recoveryActive = false,
  paymentMayHaveSucceeded = false
} = {}) {
  return recoveryActive === true || paymentMayHaveSucceeded === true;
}

export function shouldStartPollingAfterBookingCreateFailure({
  paymentMayHaveSucceeded = false
} = {}) {
  return shouldEnterRecoveryAfterPayment({ paymentMayHaveSucceeded });
}

/**
 * True when a Stripe confirmation outcome is not established: the PaymentIntent
 * may still succeed (processing / action required / capture pending), or the
 * error carries no definitive payment status (network, timeout, unknown).
 * Callers must enter read-only recovery and must not offer another payment.
 */
export function isAmbiguousStripeConfirmation({ error = null, paymentIntent = null } = {}) {
  const status = String(
    paymentIntent?.status ||
      error?.payment_intent?.status ||
      error?.paymentIntent?.status ||
      ''
  ).toLowerCase();
  if (status) {
    return ['processing', 'requires_action', 'requires_capture', 'requires_confirmation'].includes(status);
  }
  const type = String(error?.type || error?.rawType || '').toLowerCase();
  if (type === 'card_error' || type === 'validation_error') return false;
  const code = String(error?.code || error?.rawType || '').toLowerCase();
  if (code === 'payment_intent_authentication_failure') return false;
  // No PaymentIntent status: a network/API/unknown failure might have reached
  // Stripe, so assume the original outcome is unresolved.
  return true;
}
