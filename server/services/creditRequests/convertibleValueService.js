'use strict';

/**
 * Authoritative convertible-value breakdown for reservation credit.
 *
 * Three outputs only:
 *   newCreditCents     — guest value that can be issued as new credit
 *   restorationCents   — previously converted value that must be restored (not re-issuable)
 *   totalRecoverableCents — what the guest is owed in total (new + restoration)
 *
 * Eligibility MUST use totalRecoverableCents, never newCreditCents alone.
 *
 * Financial provenance:
 *   - BookingInstallment paid amounts (settled cash for split bookings)
 *   - Booking.stripePaidAmountCents (non-split settled cash)
 *   - StayCredit.redemptions matching this bookingId (redeemed stay credit)
 *   - GiftVoucherRedemption records matching this bookingId (redeemed vouchers)
 *   - GiftVoucher.cancellation_compensation with sourceReservationId (prior cash compensation)
 *   - StayCredit issued for this booking (prior installment credit issuance)
 *   - Booking.cancellationSettlement cash_refunded with cashRefundEvidence (confirmed refunds)
 *
 * Contradictory or incomplete financial evidence requires review (reasons on
 * the result). Invalid amounts are never silently normalized to zero — they
 * produce FAILED_NEGATIVE_AMOUNT or FAILED_MISSING_EVIDENCE reasons.
 * Restoration never exceeds totalRecoverableValue.
 */

const BookingInstallment = require('../../models/BookingInstallment');
const StayCredit = require('../../models/StayCredit');
const GiftVoucher = require('../../models/GiftVoucher');
const GiftVoucherRedemption = require('../../models/GiftVoucherRedemption');

const OUTSTANDING_INSTALLMENT_STATUSES = new Set([
  'scheduled', 'processing', 'requires_action', 'failed', 'retry_exhausted'
]);
const REDEEMED_VOUCHER_STATUSES = new Set(['confirmed']);

function toCents(value, path) {
  if (value == null) return { cents: 0, reason: `MISSING_${path}` };
  const n = Number(value);
  if (!Number.isFinite(n)) return { cents: 0, reason: `NAN_${path}` };
  if (n < 0) return { cents: 0, reason: `NEGATIVE_${path}` };
  // Guard 5: reject fractional cents.
  if (Math.trunc(n) !== n) return { cents: 0, reason: `FRACTIONAL_${path}` };
  return { cents: Math.trunc(n) };
}

async function computeConvertibleValueBreakdown({ booking, now = new Date() } = {}) {
  if (!booking || !booking._id) {
    return { ok: false, reasons: ['RESERVATION_NOT_FOUND'] };
  }
  const reasons = [];

  const [
    installments, compensationVouchers, installmentCredits,
    stayCreditRedemptionsAgg, giftVoucherRedemptions
  ] = await Promise.all([
    BookingInstallment.find({ bookingId: booking._id }).lean(),
    GiftVoucher.find({ sourceReservationId: booking._id, issuanceSource: 'cancellation_compensation' }).lean(),
    StayCredit.find({ originBookingId: booking._id }).lean(),
    StayCredit.aggregate([
      { $unwind: { path: '$redemptions', preserveNullAndEmptyArrays: false } },
      { $match: { 'redemptions.bookingId': booking._id } },
      { $group: { _id: null, totalCents: { $sum: '$redemptions.amountCents' } } }
    ]),
    GiftVoucherRedemption.find({ bookingId: booking._id, status: { $in: [...REDEEMED_VOUCHER_STATUSES] } }).lean()
  ]);

  const hasInstallments = installments.length > 0;

  // -- Settled cash --
  const settledCashResult = hasInstallments
    ? installments
        .filter((i) => i.status === 'paid')
        .reduce((sum, i) => sum + toCents(i.amountCents, 'INSTALLMENT_AMOUNT').cents, 0)
    : toCents(booking.stripePaidAmountCents, 'STRIPE_PAID_CENTS').cents;
  for (const inst of installments) {
    const r = toCents(inst.amountCents, `INSTALLMENT_AMOUNT_${inst.sequence}`);
    if (r.reason) reasons.push(r.reason);
  }
  if (!hasInstallments) {
    const r = toCents(booking.stripePaidAmountCents, 'STRIPE_PAID_CENTS');
    if (r.reason) reasons.push(r.reason);
  }
  const settledCashCents = settledCashResult;

  // -- Redeemed vouchers (actual redemption records, not booking.giftVoucherAppliedCents) --
  let redeemedVoucherCents = 0;
  for (const r of giftVoucherRedemptions) {
    const vr = toCents(r.amountAppliedCents, 'VOUCHER_REDEMPTION_AMOUNT');
    if (vr.reason) reasons.push(vr.reason);
    redeemedVoucherCents += vr.cents;
  }

  // -- Redeemed stay credit (actual redemption records, not booking.stayCreditAppliedCents) --
  const redeemedStayCreditCents = stayCreditRedemptionsAgg.length > 0
    ? toCents(stayCreditRedemptionsAgg[0].totalCents, 'STAY_CREDIT_REDEMPTIONS_AGG').cents
    : 0;
  if (stayCreditRedemptionsAgg.length > 0) {
    const r = toCents(stayCreditRedemptionsAgg[0].totalCents, 'STAY_CREDIT_REDEMPTIONS_AGG');
    if (r.reason) reasons.push(r.reason);
  }

  // -- Guard 3: reconcile voucher and stay-credit amounts independently, including split bookings.
  //    Compare exact cents; include cases where recorded amounts are zero. --
  const recordedGiftVoucherApplied = toCents(booking.giftVoucherAppliedCents, 'GV_APPLIED_CENTS');
  if (recordedGiftVoucherApplied.reason) reasons.push(recordedGiftVoucherApplied.reason);
  const recordedStayCreditApplied = toCents(booking.stayCreditAppliedCents, 'SC_APPLIED_CENTS');
  if (recordedStayCreditApplied.reason) reasons.push(recordedStayCreditApplied.reason);
  if (Math.abs(recordedGiftVoucherApplied.cents - redeemedVoucherCents) !== 0) {
    reasons.push('VOUCHER_REDEMPTION_EVIDENCE_MISMATCH');
  }
  if (Math.abs(recordedStayCreditApplied.cents - redeemedStayCreditCents) !== 0) {
    reasons.push('STAY_CREDIT_REDEMPTION_EVIDENCE_MISMATCH');
  }

  // -- Prior cash compensation (e.g. cancellation compensation vouchers from a previous cancel) --
  let priorCompensationCents = 0;
  for (const v of compensationVouchers) {
    const vr = toCents(v.amountOriginalCents, 'COMPENSATION_VOUCHER_AMOUNT');
    if (vr.reason) reasons.push(vr.reason);
    priorCompensationCents += vr.cents;
  }

  // -- Prior installment credit issuance --
  let priorCreditIssuanceCents = 0;
  for (const c of installmentCredits) {
    const cr = toCents(c.issuedCents, 'INSTALLMENT_CREDIT_ISSUED');
    if (cr.reason) reasons.push(cr.reason);
    priorCreditIssuanceCents += cr.cents;
  }

  // total prior issuance (compensation + previously issued credits)
  const priorIssuanceCents = priorCompensationCents + priorCreditIssuanceCents;

  // -- Confirmed refund: cashRefundEvidence with amountCents is REQUIRED --
  const settlement = booking.cancellationSettlement || {};
  const refundOutcome = String(settlement.outcome || '');
  let confirmedRefundCents = 0;
  if (refundOutcome === 'cash_refunded') {
    const evidence = settlement.cashRefundEvidence;
    if (evidence && evidence.amountCents != null) {
      const r = toCents(evidence.amountCents, 'REFUND_EVIDENCE');
      if (r.reason) reasons.push(r.reason);
      confirmedRefundCents = r.cents;
    } else {
      reasons.push('MISSING_REFUND_EVIDENCE');
    }
  }

  // -- Restoration: previously converted value that must be restored, not re-issued --
  const restorationCents = redeemedVoucherCents + redeemedStayCreditCents;

  // -- Total recoverable = sum - refunds - prior issuances (what the guest is still owed) --
  const totalRecoverableCents = Math.max(0, settledCashCents + redeemedVoucherCents + redeemedStayCreditCents - confirmedRefundCents - priorIssuanceCents);
  if (totalRecoverableCents <= 0) reasons.push('NO_SETTLED_VALUE');

  // new credit = total - restoration (restoration value cannot be re-issued)
  const newCreditCents = Math.max(0, totalRecoverableCents - restorationCents);

  // -- Contradiction guards --
  // Guard 1: new + restoration must exactly equal total for every successful result.
  const computedTotal = newCreditCents + restorationCents;
  if (computedTotal !== totalRecoverableCents) {
    reasons.push('NEW_PLUS_RESTORATION_MISMATCH_TOTAL');
  }
  // Guard 2: restoration must not exceed total.
  if (restorationCents > totalRecoverableCents) {
    reasons.push('RESTORATION_EXCEEDS_TOTAL');
  }
  let outstandingObligationCents = 0;
  if (hasInstallments) {
    for (const inst of installments) {
      if (OUTSTANDING_INSTALLMENT_STATUSES.has(inst.status)) {
        const r = toCents(inst.amountCents, 'INSTALLMENT_AMOUNT');
        if (r.reason) reasons.push(r.reason);
        outstandingObligationCents += r.cents;
      }
    }
  } else {
    // Guard: invalid totalPrice must not silently become zero.
    let totalCents = 0;
    if (booking.totalPrice == null) {
      reasons.push('MISSING_TOTAL_PRICE_CENTS');
    } else {
      const price = Number(booking.totalPrice);
      if (!Number.isFinite(price)) {
        reasons.push('NAN_TOTAL_PRICE_CENTS');
      } else if (price < 0) {
        reasons.push('NEGATIVE_TOTAL_PRICE_CENTS');
      } else {
        totalCents = Math.round(price * 100);
      }
    }
    const voucherRes = toCents(booking.giftVoucherAppliedCents, 'GV_APPLIED_CENTS');
    if (voucherRes.reason) reasons.push(voucherRes.reason);
    const stayCreditRes = toCents(booking.stayCreditAppliedCents, 'SC_APPLIED_CENTS');
    if (stayCreditRes.reason) reasons.push(stayCreditRes.reason);
    outstandingObligationCents = Math.max(0, totalCents - settledCashCents - voucherRes.cents - stayCreditRes.cents);
  }

  return {
    ok: reasons.length === 0,
    currency: 'EUR',
    hasInstallments,
    settledCashCents,
    confirmedRefundCents,
    redeemedVoucherCents,
    redeemedStayCreditCents,
    priorCompensationCents,
    priorCreditIssuanceCents,
    priorIssuanceCents,
    restorationCents,
    totalRecoverableCents,
    newCreditCents,
    outstandingObligationCents,
    reasons,
    computedAt: now
  };
}

module.exports = {
  computeConvertibleValueBreakdown
};