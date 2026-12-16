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
