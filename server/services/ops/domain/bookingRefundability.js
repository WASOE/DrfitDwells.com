'use strict';

/**
 * Authoritative refundability math for a booking's cancellation settlement.
 *
 * This is the single source of truth for "how much cash can still be refunded"
 * and is shared by the write path (which enforces it) and the OPS read model
 * (which displays it). Keep these functions pure and free of I/O so they can be
 * imported anywhere without pulling in the rest of the write service.
 *
 * Invariants:
 *  - StayCredit / accommodation voucher / other non-cash credits are never
 *    cash-convertible. They only ever reduce the card obligation.
 *  - "Previously refunded" is only recognised once a cash refund is actually
 *    recorded (outcome `cash_refunded` with evidence). A pending refund is not
 *    yet money returned to the guest.
 *  - max refundable cash = original card cash minus already-refunded cash,
 *    further bounded by any frozen split entitlement when present.
 */

/**
 * Confirmed cash already returned to the guest (cents), or 0.
 * Only a recorded `cash_refunded` settlement counts as a completed refund.
 */
function computePreviouslyRefundedCents(booking) {
  const cs = booking && typeof booking === 'object' ? booking.cancellationSettlement : null;
  if (!cs || typeof cs !== 'object') return 0;
  if (String(cs.outcome) !== 'cash_refunded') return 0;
  return Math.max(
    0,
    Math.trunc(Number(cs.cashRefundEvidence?.amountCents ?? cs.cashRefundAmountCents) || 0)
  );
}

/**
 * SP7B: authoritative max cash refundable from card cash only.
 * StayCredit / accommodation voucher / other non-cash credits are never
 * cash-convertible.
 */
function computeMaxCashRefundableCents(booking) {
  const cardPaid = Math.max(0, Math.trunc(Number(booking?.stripePaidAmountCents) || 0));
  // Explicit non-cash provenance (must never inflate cash refundability).
  const stayCreditApplied = Math.max(0, Math.trunc(Number(booking?.stayCreditAppliedCents) || 0));
  const voucherApplied = Math.max(0, Math.trunc(Number(booking?.giftVoucherAppliedCents) || 0));
  void stayCreditApplied;
  void voucherApplied;

  const alreadyRefunded = computePreviouslyRefundedCents(booking);

  let maxFromCard = Math.max(0, cardPaid - alreadyRefunded);

  const cs = booking?.cancellationSettlement;
  // Respect frozen split entitlement when present (lower bound of card cash and policy cash).
  if (cs && cs.splitSettlement && Number.isFinite(cs.splitSettlement.cashRefundCents)) {
    const entitled = Math.max(0, Math.trunc(Number(cs.splitSettlement.cashRefundCents)));
    const priorEvidence = String(cs.outcome) === 'cash_refunded' ? alreadyRefunded : 0;
    maxFromCard = Math.min(maxFromCard, Math.max(0, entitled - priorEvidence));
  } else if (
    cs &&
    String(cs.outcome) === 'cash_refund_pending' &&
    Number.isFinite(cs.cashRefundAmountCents)
  ) {
    maxFromCard = Math.min(maxFromCard, Math.max(0, Math.trunc(Number(cs.cashRefundAmountCents))));
  }

  return maxFromCard;
}

module.exports = {
  computePreviouslyRefundedCents,
  computeMaxCashRefundableCents
};
