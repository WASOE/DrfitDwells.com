const Booking = require('../../../models/Booking');
const BookingInstallment = require('../../../models/BookingInstallment');
const StayCredit = require('../../../models/StayCredit');
const Cabin = require('../../../models/Cabin');
const CabinType = require('../../../models/CabinType');
require('../../../models/Unit'); // register for Booking.unitId populate
const Guest = require('../../../models/Guest');
const Payment = require('../../../models/Payment');
const Payout = require('../../../models/Payout');
const EmailEvent = require('../../../models/EmailEvent');
const AvailabilityBlock = require('../../../models/AvailabilityBlock');
const AuditEvent = require('../../../models/AuditEvent');
const ReservationNote = require('../../../models/ReservationNote');
const { mapBookingToReservationCompatible } = require('../../../mappers/bookingToReservationMapper');
const { mapEmailEventToCommunicationCompatible } = require('../../../mappers/emailEventToCommunicationMapper');
const { isPublicIcsStrictEligibility, isPublicIcsExportSafetyEnforced } = require('../../../config/publicIcsConfig');
const { isBookingEligibleForPublicIcs, loadPaidOrPartialReservationIdSet } = require('../../calendar/icsBlockingEligibility');
const { resolveBookingExportSafety } = require('../../calendar/bookingExportSafety');
const {
  resolvePropertyKindFromCabinDoc,
  resolvePropertyKindFromCabinTypeDoc
} = require('../../messaging/propertyKindResolver');
const { resolveCabinSummary } = require('./reservationsReadModel');
const {
  computeMaxCashRefundableCents,
  computePreviouslyRefundedCents
} = require('../domain/bookingRefundability');
const StayChange = require('../../../models/StayChange');
const { assessReservationPaymentCoverage } = require('../payment/reservationPaymentSignals');
const { differenceSummary } = require('../../stayChange/rebookDifferencePaymentService');

/**
 * Cross-type reassignment (REBOOK) summary for either side of the move.
 * Payments stay on the original booking; the replacement links to them here.
 */
async function loadReassignmentSummary(booking, payments) {
  const isReplacement = Boolean(booking.settledByStayChangeId);
  const isSource = booking.cancellationSettlement?.outcome === 'rebooked_or_moved' &&
    Boolean(booking.rebookSourceOwnerId);
  if (!isReplacement && !isSource) return { reassignment: null, paymentStatus: null };

  const sc = await StayChange.findById(isReplacement ? booking.settledByStayChangeId : booking.rebookSourceOwnerId).lean();
  if (!sc || sc.kind !== 'rebook') return { reassignment: null, paymentStatus: null };
  const money = sc.money || {};
  const original = money.sourceContractualTotalCents;
  const destination = money.canonicalTargetQuoteCents;
  const reassignment = {
    role: isReplacement ? 'replacement' : 'original',
    stayChangeId: String(sc._id),
    status: sc.status,
    originalBookingId: String(sc.bookingId),
    replacementBookingId: sc.targetBookingId ? String(sc.targetBookingId) : null,
    completedAt: sc.completedAt || null,
    settlementType: money.settlementType || null,
    originalPriceCents: Number.isInteger(original) ? original : null,
    destinationPriceCents: Number.isInteger(destination) ? destination : null,
    differenceCents: Number.isInteger(original) && Number.isInteger(destination) ? destination - original : null,
    transferredValueCents: money.transferredValueCents ?? null,
    waivedUpgradeCents: money.waivedUpgradeCents || 0,
    additionalChargeCents: money.additionalChargeCents || 0,
    additionalChargeMethod: money.additionalChargeMethod || null,
    notRefundedCents: money.retainedCents || 0,
    // Replacement booking value: contractual total plus any surplus kept (not refunded).
    newTotalCents: Number.isInteger(money.contractualTargetTotalCents)
      ? money.contractualTargetTotalCents + (money.retainedCents || 0)
      : null,
    difference: isReplacement ? differenceSummary(sc, payments) : null
  };
  if (!isReplacement) return { reassignment, paymentStatus: null };
  const { paymentStatus } = assessReservationPaymentCoverage({
    booking,
    linkedPaymentTrail: payments,
    hasUnlinkedStripePayment: false,
    rebookStayChange: sc
  });
  return { reassignment, paymentStatus };
}

async function resolveStayPropertyKindForBooking(booking) {
  try {
    if (booking?.cabinId) {
      const cabin = await Cabin.findById(booking.cabinId).select('propertyKind').lean();
      return resolvePropertyKindFromCabinDoc(cabin);
    }
    if (booking?.cabinTypeId) {
      const cabinType = await CabinType.findById(booking.cabinTypeId).select('propertyKind').lean();
      return resolvePropertyKindFromCabinTypeDoc(cabinType);
    }
  } catch {
    return null;
  }
  return null;
}

function mapCancellationSettlementForOps(booking) {
  const raw = booking?.cancellationSettlement;
  if (!raw || typeof raw !== 'object') return null;

  const evidence = raw.cashRefundEvidence && typeof raw.cashRefundEvidence === 'object'
    ? raw.cashRefundEvidence
    : null;

  return {
    outcome: raw.outcome || null,
    reason: raw.reason || null,
    creditAmountCents: Number.isFinite(raw.creditAmountCents) ? raw.creditAmountCents : null,
    compensationGiftVoucherId: raw.compensationGiftVoucherId
      ? String(raw.compensationGiftVoucherId)
      : null,
    cashRefundAmountCents: Number.isFinite(raw.cashRefundAmountCents) ? raw.cashRefundAmountCents : null,
    cashRefundNote: raw.cashRefundNote || null,
    cashRefundEvidence: evidence
      ? {
          amountCents: Number.isFinite(evidence.amountCents) ? evidence.amountCents : null,
          method: evidence.method || null,
          reference: evidence.reference || evidence.stripeRefundId || null,
          recordedAt: evidence.recordedAt || null,
          recordedByActorId: evidence.recordedByActorId || null,
          note: evidence.note || null
        }
      : null,
    settlementRecordedAt: raw.settlementRecordedAt || null,
    settlementRecordedByActorId: raw.settlementRecordedByActorId || null,
    splitSettlement: raw.splitSettlement
      ? {
          withinCancellationWindow: raw.splitSettlement.withinCancellationWindow === true,
          cashRefundCents: raw.splitSettlement.cashRefundCents ?? null,
          stayCreditIssuedCents: raw.splitSettlement.stayCreditIssuedCents ?? null,
          retainedCents: raw.splitSettlement.retainedCents ?? null,
          cashRefundStatus: raw.splitSettlement.cashRefundStatus || null,
          creditIssuanceStatus: raw.splitSettlement.creditIssuanceStatus || null,
          settlementCompletionStatus: raw.splitSettlement.settlementCompletionStatus || null,
          allocatedAt: raw.splitSettlement.allocatedAt || null,
          settledAt: raw.splitSettlement.settledAt || null,
          allocations: Array.isArray(raw.splitSettlement.allocations)
            ? raw.splitSettlement.allocations.map((a) => ({
                sequence: a.sequence,
                treatment: a.treatment,
                paidCents: a.paidCents,
                cashRefundCents: a.cashRefundCents ?? 0,
                stayCreditIssuedCents: a.stayCreditIssuedCents ?? 0,
                retainedCents: a.retainedCents ?? 0,
                stayCreditCode: a.stayCreditCode || null,
                voided: a.voided === true
              }))
            : []
        }
      : null
  };
}

function mapSplitPaymentPanel(booking, installments, stayCredits) {
  const schedule = booking.chosenPaymentScheduleSnapshot;
  if (!schedule && !(installments && installments.length)) {
    return null;
  }
  const totalCents =
    Number(booking.totalValueCents) ||
    Number(schedule?.totalCents) ||
    Math.round(Number(booking.totalPrice || 0) * 100);
  const paidCents = Number(booking.stripePaidAmountCents) || 0;
  const remainingCents = Math.max(0, totalCents - paidCents);

  return {
    paymentSettlementStatus: booking.paymentSettlementStatus || null,
    paymentChoice: schedule ? 'split' : 'full',
    totalCents,
    paidCents,
    remainingCents,
    allowDateTransfer: schedule?.allowDateTransfer === true,
    dateTransferCount: Number(booking.dateTransferCount) || 0,
    dateTransferHistory: Array.isArray(booking.dateTransferHistory)
      ? booking.dateTransferHistory.map((h) => ({
          transferredAt: h.transferredAt || null,
          actorId: h.actorId || null,
          oldCheckIn: h.oldCheckIn || null,
          oldCheckOut: h.oldCheckOut || null,
          newCheckIn: h.newCheckIn || null,
          newCheckOut: h.newCheckOut || null,
          dueDateChanges: Array.isArray(h.dueDateChanges)
            ? h.dueDateChanges.map((d) => ({
                sequence: d.sequence,
                oldDueAtDateOnly: d.oldDueAtDateOnly,
                newDueAtDateOnly: d.newDueAtDateOnly
              }))
            : []
        }))
      : [],
    cancellationReview: booking.cancellationReview
      ? {
          status: booking.cancellationReview.status || null,
          reason: booking.cancellationReview.reason || null,
          installmentSequence: booking.cancellationReview.installmentSequence || null,
          openedAt: booking.cancellationReview.openedAt || null,
          resolvedAt: booking.cancellationReview.resolvedAt || null,
          resolvedNote: booking.cancellationReview.resolvedNote || null,
          notes: Array.isArray(booking.cancellationReview.notes)
            ? booking.cancellationReview.notes.map((n) => ({
                at: n.at,
                actorId: n.actorId || null,
                text: n.text
              }))
            : []
        }
      : null,
    installments: (installments || []).map((row) => ({
      sequence: row.sequence,
      amountCents: row.amountCents,
      currency: row.currency,
      dueAtDateOnly: row.dueAtDateOnly,
      status: row.status,
      cancellationTreatment: row.cancellationTreatment || null,
      stripeInvoiceStatus: row.stripeInvoiceStatus || null,
      nextPaymentAttemptAt: row.nextPaymentAttemptAt || null,
      graceEndsAt: row.graceEndsAt || null,
      hostedInvoiceUrl: row.hostedInvoiceUrl || null
    })),
    stayCreditsIssued: (stayCredits || []).map((c) => ({
      code: c.code,
      issuedCents: c.issuedCents,
      remainingCents: c.remainingCents,
      status: c.status,
      originInstallmentSequence: c.originInstallmentSequence,
      issuedAt: c.issuedAt
    }))
  };
}

async function getReservationDetailReadModel(reservationId) {
  const booking = await Booking.findById(reservationId)
    .populate('cabinId', 'name location')
    .populate('cabinTypeId', 'name location')
    .populate('unitId', 'displayName unitNumber')
    .lean();
  if (!booking) return null;
  if (booking.isTest || booking.archivedAt) return null;

  const mapped = mapBookingToReservationCompatible(booking);
  const cabinSummary = resolveCabinSummary(booking, mapped);
  const [
    guest,
    availability,
    payments,
    payouts,
    emailEvents,
    auditSummary,
    notes,
    stayPropertyKind,
    installments,
    stayCredits
  ] = await Promise.all([
    Guest.findOne({ email: booking.guestInfo?.email || null }).lean(),
    AvailabilityBlock.find({ reservationId: booking._id }).lean(),
    Payment.find({ reservationId: booking._id }).sort({ createdAt: -1 }).lean(),
    Payout.find({ 'metadata.reservationId': String(booking._id) }).sort({ createdAt: -1 }).lean(),
    EmailEvent.find({ bookingId: booking._id }).sort({ createdAt: -1 }).lean(),
    AuditEvent.find({ entityType: 'Reservation', entityId: String(booking._id) })
      .sort({ happenedAt: -1 })
      .limit(20)
      .lean(),
    ReservationNote.find({ reservationId: booking._id, 'tombstone.isTombstoned': false })
      .sort({ createdAt: -1 })
      .lean(),
    resolveStayPropertyKindForBooking(booking),
    BookingInstallment.find({ bookingId: booking._id }).sort({ sequence: 1 }).lean(),
    StayCredit.find({ originBookingId: booking._id }).sort({ originInstallmentSequence: 1 }).lean()
  ]);

  const { reassignment, paymentStatus: reassignmentPaymentStatus } =
    await loadReassignmentSummary(booking, payments);

  const strictIcs = isPublicIcsStrictEligibility();
  const paidSet = await loadPaidOrPartialReservationIdSet([String(booking._id)]);
  const exportSafety = resolveBookingExportSafety(booking, paidSet);
  const outboundIcsEligible = isBookingEligibleForPublicIcs(booking, paidSet, strictIcs);

  // Authoritative financial summary for OPS settlement decisions. Reuses the
  // same refundability math the write path enforces (single source of truth),
  // so what OPS sees is exactly what the backend will accept.
  //
  // Evidence tiers:
  //  - "missing"     -> no recorded card payment figure at all (null/undefined)
  //  - "zero"        -> a card figure exists and is exactly 0
  //  - "confirmed"   -> a positive card figure, consistent across records
  //  - "discrepant"  -> split paid-installment sum disagrees with stripePaidAmountCents
  const hasInstallments = Boolean(installments && installments.length > 0);
  const stripePaidRaw = booking.stripePaidAmountCents;
  const stripeMissing = stripePaidRaw === null || stripePaidRaw === undefined;
  const stripePaidCents = Math.max(0, Math.trunc(Number(stripePaidRaw) || 0));
  const installmentPaidCents = hasInstallments
    ? (installments || [])
        .filter((row) => String(row.status) === 'paid')
        .reduce((sum, row) => sum + Math.trunc(Number(row.amountCents) || 0), 0)
    : null;

  let cashPaidEvidence;
  if (hasInstallments) {
    cashPaidEvidence =
      installmentPaidCents !== stripePaidCents
        ? 'discrepant'
        : installmentPaidCents === 0
          ? 'zero'
          : 'confirmed';
  } else if (stripeMissing) {
    cashPaidEvidence = 'missing';
  } else {
    cashPaidEvidence = stripePaidCents === 0 ? 'zero' : 'confirmed';
  }

  const originalCashPaidCents = stripePaidCents;
  const nonCashCoverageCents =
    Math.max(0, Math.trunc(Number(booking.giftVoucherAppliedCents) || 0)) +
    Math.max(0, Math.trunc(Number(booking.stayCreditAppliedCents) || 0));
  const previouslyRefundedCents = computePreviouslyRefundedCents(booking);
  const maxRefundableCashCents = computeMaxCashRefundableCents(booking);
  const totalCents =
    Number(booking.totalValueCents) ||
    Math.round(Number(booking.totalPrice || 0) * 100);

  // True when the backend caps refundable cash below the remaining card balance
  // (split entitlement or an already-recorded pending refund overrides a manual entry).
  const unCappedRefundableCents = Math.max(0, originalCashPaidCents - previouslyRefundedCents);
  const refundableCashCappedByPolicy = maxRefundableCashCents < unCappedRefundableCents;

  const financialSummary = {
    currency: 'EUR',
    totalCents,
    originalCashPaidCents,
    nonCashCoverageCents,
    previouslyRefundedCents,
    maxRefundableCashCents,
    hasInstallments,
    isSplitPayment: Boolean(booking.chosenPaymentScheduleSnapshot) || hasInstallments,
    cashPaidEvidence,
    installmentPaidCents,
    refundableCashCappedByPolicy
  };

  return {
    reservation: mapped,
    cabinSummary,
    stayPropertyKind,
    financialSummary,
    cleaningNotes: booking.cleaningNotes || null,
    cancellationSettlement: mapCancellationSettlementForOps(booking),
    reassignment,
    // Replacement bookings carry coverage via their REBOOK, not a Payment row;
    // without this the status badge would fall back to an empty payment trail.
    ...(reassignmentPaymentStatus ? { paymentStatus: reassignmentPaymentStatus } : {}),
    // Valley winter choice: guest confirmed the winter conditions and kept the booking.
    winterAcknowledgement: booking?.winterAcknowledgement?.acknowledgedAt
      ? {
          acknowledgedAt: booking.winterAcknowledgement.acknowledgedAt,
          textVersion: booking.winterAcknowledgement.textVersion,
          locale: booking.winterAcknowledgement.locale,
          statement: booking.winterAcknowledgement.statement
        }
      : null,
    splitPayment: mapSplitPaymentPanel(booking, installments, stayCredits),
    guestDetail: guest
      ? {
          guestId: String(guest._id),
          firstName: guest.firstName,
          lastName: guest.lastName,
          email: guest.email,
          phone: guest.phone
        }
      : {
          guestId: null,
          firstName: mapped.guest.firstName,
          lastName: mapped.guest.lastName,
          email: mapped.guest.email,
          phone: mapped.guest.phone
        },
    availabilityLinkage: availability.map((block) => ({
      blockId: String(block._id),
      blockType: block.blockType,
      startDate: block.startDate,
      endDate: block.endDate,
      status: block.status
    })),
    paymentTrail: payments.map((payment) => ({
      paymentId: String(payment._id),
      status: payment.status,
      amount: payment.amount,
      currency: payment.currency,
      providerReference: payment.providerReference,
      sourceReference: payment.sourceReference || null,
      createdAt: payment.createdAt
    })),
    payoutRelevance: {
      payoutCount: payouts.length,
      latestPayout: payouts[0]
        ? {
            payoutId: String(payouts[0]._id),
            status: payouts[0].status,
            amount: payouts[0].amount,
            currency: payouts[0].currency
          }
        : null
    },
    communicationHistory: emailEvents.map((evt) => mapEmailEventToCommunicationCompatible(evt)),
    arrivalLifecycle: {
      arrivalStatus: booking.status === 'confirmed' ? 'sent' : null,
      viewedAt: null,
      completedAt: null
    },
    conflictContext: {
      hasHardConflict: availability.some((b) => b.status === 'active' && b.blockType !== 'external_hold'),
      hasWarning: availability.some((b) => b.status === 'active' && b.blockType === 'external_hold')
    },
    auditSummary: {
      totalRecentEvents: auditSummary.length,
      latestEventAt: auditSummary[0]?.happenedAt || null,
      events: auditSummary.map((evt) => ({
        id: String(evt._id),
        happenedAt: evt.happenedAt,
        action: evt.action,
        actorType: evt.actorType
      }))
    },
    notes: {
      backing: 'source_truth',
      items: notes.map((note) => ({
        noteId: String(note._id),
        content: note.content,
        author: {
          actorType: note.author?.actorType || null,
          actorId: note.author?.actorId || null,
          role: note.author?.role || null
        },
        createdAt: note.createdAt,
        editedAt: note.editedAt || null
      }))
    },
    degraded: {
      guestEntityMissing: !guest,
      payoutLinkageIncomplete: payouts.length === 0
    },
    provenance: booking.provenance || null,
    manualReservationPurpose: booking.manualReservationPurpose || null,
    sendGuestConfirmationEmail:
      booking.sendGuestConfirmationEmail === true || booking.sendGuestConfirmationEmail === false
        ? booking.sendGuestConfirmationEmail
        : null,
    outboundCalendar: {
      publicIcsStrictEligibility: strictIcs,
      exportSafetyEnforced: isPublicIcsExportSafetyEnforced(),
      exportSafety,
      eligibleForSingleCabinOutboundIcs: outboundIcsEligible
    }
  };
}

module.exports = {
  getReservationDetailReadModel,
  mapSplitPaymentPanel,
  mapCancellationSettlementForOps
};
