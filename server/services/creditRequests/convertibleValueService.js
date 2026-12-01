'use strict';

/**
 * Authoritative convertible-value breakdown for reservation credit.
 *
 * Single source consumed by BOTH Batch 2 eligibility and (future) Batch 3
 * settlement. It reuses canonical accounting fields/models rather than inventing
 * a credit-request-specific calculation:
 *   - Booking.stripePaidAmountCents / giftVoucherAppliedCents / stayCreditAppliedCents
 *   - BookingInstallment (split) paid vs outstanding vs voided
 *   - Booking.cancellationSettlement (confirmed cash refunds)
 *   - StayCredit issued for the booking (previously issued installment credits)
 *   - GiftVoucher issued for the booking as cancellation compensation
 *
 * It fails safe (ok:false + reasons) when the evidence is contradictory or
 * incomplete. It performs NO financial execution.
 */

const BookingInstallment = require('../../models/BookingInstallment');
const StayCredit = require('../../models/StayCredit');
const GiftVoucher = require('../../models/GiftVoucher');

const OUTSTANDING_INSTALLMENT_STATUSES = new Set([
  'scheduled',
  'processing',
  'requires_action',
  'failed',
  'retry_exhausted'
]);

function toIntCents(value) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : 0;
}

async function computeConvertibleValueBreakdown({ booking, now = new Date() } = {}) {
  if (!booking || !booking._id) {
    return { ok: false, currency: 'EUR', reasons: ['RESERVATION_NOT_FOUND'] };
  }
  const reasons = [];

  const installments = await BookingInstallment.find({ bookingId: booking._id }).lean();
  const hasInstallments = installments.length > 0;

  let settledCashCents = 0;
  let outstandingObligationCents = 0;

  if (hasInstallments) {
    for (const inst of installments) {
      const amount = toIntCents(inst.amountCents);
      if (amount < 0) {
        reasons.push('NEGATIVE_INSTALLMENT_AMOUNT');
        continue;
      }
      if (inst.status === 'paid') settledCashCents += amount;
      else if (OUTSTANDING_INSTALLMENT_STATUSES.has(inst.status)) outstandingObligationCents += amount;
      // voided / cancelled / waived contribute to neither.
    }
  } else {
    settledCashCents = Math.max(0, toIntCents(booking.stripePaidAmountCents));
    const totalCents = Math.round((Number(booking.totalPrice) || 0) * 100);
    const voucher = Math.max(0, toIntCents(booking.giftVoucherAppliedCents));
    const stayCredit = Math.max(0, toIntCents(booking.stayCreditAppliedCents));
    outstandingObligationCents = Math.max(0, totalCents - settledCashCents - voucher - stayCredit);
  }

  const redeemedVoucherValueCents = Math.max(0, toIntCents(booking.giftVoucherAppliedCents));
  const redeemedStayCreditValueCents = Math.max(0, toIntCents(booking.stayCreditAppliedCents));

  const settlement = booking.cancellationSettlement || {};
  const confirmedRefundCents = Math.max(
    0,
    toIntCents(settlement.cashRefundEvidence?.amountCents ?? settlement.cashRefundAmountCents)
  );

  const [compensationVouchers, installmentCredits] = await Promise.all([
    GiftVoucher.find({
      sourceReservationId: booking._id,
      issuanceSource: 'cancellation_compensation'
    }).lean(),
    StayCredit.find({ originBookingId: booking._id }).lean()
  ]);
  const previouslyIssuedCompensationVoucherCents = compensationVouchers.reduce(
    (sum, v) => sum + toIntCents(v.amountOriginalCents),
    0
  );
  const previouslyIssuedInstallmentCreditCents = installmentCredits.reduce(
    (sum, c) => sum + toIntCents(c.issuedCents),
    0
  );

  // For split bookings the installment amounts already represent the settled
  // obligation (including any credit/voucher coverage), so restored value is not
  // added again. For non-split bookings the applied voucher/stay-credit is value
  // the guest already delivered and must be restored (counted once).
  const valueRequiringRestorationCents = hasInstallments
    ? 0
    : redeemedVoucherValueCents + redeemedStayCreditValueCents;

  const grossSettledValueCents = settledCashCents + valueRequiringRestorationCents;
  const priorIssuedTotalCents =
    previouslyIssuedCompensationVoucherCents + previouslyIssuedInstallmentCreditCents;

  // --- Contradiction / incompleteness checks (fail safe) ---
  if (confirmedRefundCents > grossSettledValueCents) {
    reasons.push('REFUND_EXCEEDS_SETTLED_VALUE');
  }
  if (grossSettledValueCents > 0 && priorIssuedTotalCents > grossSettledValueCents) {
    reasons.push('PRIOR_ISSUANCE_EXCEEDS_SETTLED_VALUE');
  }
  if (
    String(settlement.outcome || '') === 'credits_issued' &&
    priorIssuedTotalCents === 0
  ) {
    reasons.push('SETTLEMENT_CREDITS_MISSING');
  }
  if (grossSettledValueCents <= 0) {
    reasons.push('NO_SETTLED_VALUE');
  }

  const eligibleForNewCreditCents = Math.max(
    0,
    grossSettledValueCents - confirmedRefundCents - priorIssuedTotalCents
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
    grossSettledValueCents,
    eligibleForNewCreditCents,
    reasons,
    computedAt: now
  };
}

module.exports = {
  OUTSTANDING_INSTALLMENT_STATUSES,
  computeConvertibleValueBreakdown
};
