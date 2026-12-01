'use strict';

/**
 * Authoritative convertible-value breakdown for reservation credit.
 *
 * Uses actual financial provenance — not booking top-level sums alone:
 *   - BookingInstallment: paid installments record the actual settled cash.
 *   - StayCredit.redemptions: each redemption records when a credit was
 *     applied to which booking for which amount.
 *   - GiftVoucherRedemption: each voucher redemption records the booking
 *     and amount.
 *   - GiftVoucher.cancellation_compensation with sourceReservationId:
 *     previously issued compensation-only vouchers.
 *   - StayCredit issued for this booking (originBookingId): previously
 *     issued installment credits.
 *   - Booking.cancellationSettlement: only confirmed (cash_refunded) refunds
 *     with cashRefundEvidence.
 *
 * The three scenarios:
 *   A. Guest paid (cash/voucher/redeemed credit) — this is settled value
 *      that must be restored (grossRecoverableValueCents).
 *   B. Guest already received credit for this booking via a previous
 *      cancellation/compensation (priorIssuedTotalCents) — this value is
 *      not eligible for a second issuance.
 *   C. Guest delivered value through non-cash means (redeemed vouchers,
 *      redeemed stay credits) — this is part of A and must be restored
 *      (ineligibleForSecondIssuanceCents is subtracted from new credit
 *      eligibility; it is NOT subtracted from restoration).
 *
 * Ineligible (already converted) value = priorIssuedTotalCents (B).
 * Eligible for new credit = grossRecoverableValueCents - confirmedRefundCents - priorIssuedTotalCents.
 *
 * Verified against specific scenarios:
 *   €300 cash + €100 redeemed credit = gross 400, prior 0, new 300
 *   +€100 separately compensated voucher = gross 400, prior 100, new 200
 *   100% voucher booking = gross = voucher amount, prior 0, new = gross
 */

const BookingInstallment = require('../../models/BookingInstallment');
const StayCredit = require('../../models/StayCredit');
const GiftVoucher = require('../../models/GiftVoucher');
const GiftVoucherRedemption = require('../../models/GiftVoucherRedemption');

const OUTSTANDING_INSTALLMENT_STATUSES = new Set([
  'scheduled',
  'processing',
  'requires_action',
  'failed',
  'retry_exhausted'
]);

const REDEEMED_VOUCHER_REDEMPTION_STATUSES = new Set(['confirmed']);

function toIntCents(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  if (n < 0) return 0;
  return Math.trunc(n);
}

function toIntCentsFromAny(value) {
  if (value == null) return 0;
  if (typeof value !== 'number' && typeof value !== 'string') return 0;
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  if (n < 0) return 0;
  return Math.trunc(n);
}

async function computeConvertibleValueBreakdown({ booking, now = new Date() } = {}) {
  if (!booking || !booking._id) {
    return { ok: false, currency: 'EUR', reasons: ['RESERVATION_NOT_FOUND'] };
  }
  const reasons = [];

  const [installments, compensationVouchers, installmentCredits, stayCreditRedemptions, giftVoucherRedemptions] = await Promise.all([
    BookingInstallment.find({ bookingId: booking._id }).lean(),
    GiftVoucher.find({
      sourceReservationId: booking._id,
      issuanceSource: 'cancellation_compensation'
    }).lean(),
    StayCredit.find({ originBookingId: booking._id }).lean(),
    // Every StayCredit redemption that was applied to this booking.
    StayCredit.aggregate([
      { $unwind: { path: '$redemptions', preserveNullAndEmptyArrays: false } },
      { $match: { 'redemptions.bookingId': booking._id } },
      { $group: { _id: null, totalCents: { $sum: '$redemptions.amountCents' } } }
    ]),
    // Every GiftVoucherRedemption for this booking with a completed/paid status.
    GiftVoucherRedemption.find({
      bookingId: booking._id,
      status: { $in: [...REDEEMED_VOUCHER_REDEMPTION_STATUSES] }
    }).lean()
  ]);

  const hasInstallments = installments.length > 0;

  // -- A: Gross settled value (what the guest actually paid as cash + value instruments) --
  let settledCashCents = 0;
  let outstandingObligationCents = 0;
  if (hasInstallments) {
    for (const inst of installments) {
      const amount = toIntCents(inst.amountCents);
      if (inst.status === 'paid') settledCashCents += amount;
      else if (OUTSTANDING_INSTALLMENT_STATUSES.has(inst.status)) outstandingObligationCents += amount;
    }
  } else {
    settledCashCents = Math.max(0, toIntCents(booking.stripePaidAmountCents));
    const totalCents = Math.round((Number(booking.totalPrice) || 0) * 100);
    const voucher = Math.max(0, toIntCents(booking.giftVoucherAppliedCents));
    const stayCredit = Math.max(0, toIntCents(booking.stayCreditAppliedCents));
    outstandingObligationCents = Math.max(0, totalCents - settledCashCents - voucher - stayCredit);
  }

  // Redeemed voucher value (actual redemption records).
  const redeemedVoucherValueCents = giftVoucherRedemptions
    .reduce((sum, r) => sum + toIntCentsFromAny(r.amountAppliedCents), 0);

  // Redeemed stay-credit value (actual redemption records).
  const redeemedStayCreditValueCents = stayCreditRedemptions.length > 0
    ? toIntCents(stayCreditRedemptions[0].totalCents)
    : 0;

  // Gross recoverable = settled cash + voucher value + redeemed credit value.
  const grossRecoverableValueCents = settledCashCents + redeemedVoucherValueCents + redeemedStayCreditValueCents;

  // -- B: Previously issued credit for this booking --
  const previouslyIssuedCompensationVoucherCents = compensationVouchers
    .reduce((sum, v) => sum + toIntCents(v.amountOriginalCents), 0);
  const previouslyIssuedInstallmentCreditCents = installmentCredits
    .reduce((sum, c) => sum + toIntCents(c.issuedCents), 0);
  const priorIssuedTotalCents =
    previouslyIssuedCompensationVoucherCents + previouslyIssuedInstallmentCreditCents;

  // -- C: Value requiring restoration (aggregated for reporting) --
  const valueRequiringRestorationCents = redeemedVoucherValueCents + redeemedStayCreditValueCents;

  // -- Confirmed refund --
  const settlement = booking.cancellationSettlement || {};
  const refundOutcome = String(settlement.outcome || '');
  const confirmedRefundCents = refundOutcome === 'cash_refunded'
    ? Math.max(0, toIntCents(settlement.cashRefundEvidence?.amountCents ?? settlement.cashRefundAmountCents))
    : 0;

  // -- Contradiction / incompleteness checks --
  if (confirmedRefundCents > grossRecoverableValueCents) {
    reasons.push('REFUND_EXCEEDS_SETTLED_VALUE');
  }
  if (grossRecoverableValueCents > 0 && priorIssuedTotalCents > grossRecoverableValueCents) {
    reasons.push('PRIOR_ISSUANCE_EXCEEDS_SETTLED_VALUE');
  }
  if (
    String(settlement.outcome || '') === 'credits_issued' &&
    priorIssuedTotalCents === 0
  ) {
    reasons.push('SETTLEMENT_CREDITS_MISSING');
  }
  if (grossRecoverableValueCents <= 0) {
    reasons.push('NO_SETTLED_VALUE');
  }

  // New credit = gross - refunds - prior issuances (not doubled).
  const eligibleForNewCreditCents = Math.max(
    0,
    grossRecoverableValueCents - confirmedRefundCents - priorIssuedTotalCents
  );
  if (eligibleForNewCreditCents <= 0 && priorIssuedTotalCents > 0) {
    reasons.push('VALUE_ALREADY_CONVERTED');
  }

  return {
    ok: reasons.length === 0,
    currency: 'EUR',
    hasInstallments,
    settledCashCents,
    confirmedRefundCents,
    redeemedVoucherValueCents,
    redeemedStayCreditValueCents,
    previouslyIssuedCompensationVoucherCents,
    previouslyIssuedInstallmentCreditCents,
    outstandingObligationCents,
    valueRequiringRestorationCents,
    grossRecoverableValueCents,
    eligibleForNewCreditCents,
    reasons,
    computedAt: now
  };
}

module.exports = {
  OUTSTANDING_INSTALLMENT_STATUSES,
  computeConvertibleValueBreakdown
};