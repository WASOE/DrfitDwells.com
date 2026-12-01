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
  const refundOutcome = String(settlement.outcome || '');
  const confirmedRefundCents = refundOutcome === 'cash_refunded'
    ? Math.max(
        0,
        toIntCents(settlement.cashRefundEvidence?.amountCents ?? settlement.cashRefundAmountCents)
      )
    : 0;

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

  // Value the guest delivered through non-cash means that must be restored to
  // the guest (restored) but is not eligible for a second issuance as new credit.
  // For split bookings, the installment paid amounts already incorporate any
  // voucher/stay-credit coverage (installments record what was paid, not the
  // payment instrument), so restoration value is zero and prior credit exclusions
  // still apply via previouslyIssuedInstallmentCreditCents.
  const valueRequiringRestorationCents = hasInstallments
    ? 0
    : redeemedVoucherValueCents + redeemedStayCreditValueCents;

  const grossRecoverableValueCents = settledCashCents + valueRequiringRestorationCents;
  const priorIssuedTotalCents =
    previouslyIssuedCompensationVoucherCents + previouslyIssuedInstallmentCreditCents;

  // --- Contradiction / incompleteness checks (fail safe) ---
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

  const ineligibleForSecondIssuanceCents = valueRequiringRestorationCents;
  const eligibleForNewCreditCents = Math.max(
    0,
    grossRecoverableValueCents - confirmedRefundCents - priorIssuedTotalCents - ineligibleForSecondIssuanceCents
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
    grossSettledValueCents: settledCashCents,
    grossRecoverableValueCents,
    ineligibleForSecondIssuanceCents,
    eligibleForNewCreditCents,
    reasons,
    computedAt: now
  };
}

module.exports = {
  OUTSTANDING_INSTALLMENT_STATUSES,
  computeConvertibleValueBreakdown
};
