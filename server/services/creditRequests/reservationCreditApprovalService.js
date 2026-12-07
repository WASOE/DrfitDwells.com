'use strict';

/**
 * Management-approved reservation credit conversion orchestrator (Batch 3).
 *
 * Uses the request's existing `executionId` as the authoritative execution
 * identity. Persists the approved financial breakdown and execution progress
 * BEFORE any financial mutation, so an interrupted run can be recovered without
 * double-issuing credit or rejecting a completed cancellation as ineligible.
 *
 * Canonical cancellation (inventory release, outstanding installment voiding,
 * booking status, audit) is executed by transitionReservation. Restoration of
 * previously redeemed value happens through the original instruments and is
 * idempotent per request.
 */

const Booking = require('../../models/Booking');
const ReservationCreditRequest = require('../../models/ReservationCreditRequest');
const {
  claimForProcessing,
  revalidateForApproval,
  finalizeProcessing,
  ReservationCreditRequestError
} = require('./reservationCreditRequestService');
const { restoreRedeemedValue } = require('./reservationCreditRestorationService');
const { projectRequestEvents } = require('./reservationCreditAuditProjectionService');
const { sendCreditApprovalNotification } = require('./reservationCreditNotificationService');
const { transitionReservation } = require('../ops/domain/reservationWriteService');

class ReservationCreditApprovalError extends Error {
  constructor(code, message, details = null) {
    super(message);
    this.name = 'ReservationCreditApprovalError';
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

function buildExecutionUpdate(request, patch) {
  const current = request.execution && typeof request.execution === 'object' ? request.execution : {};
  return {
    executionId: ReservationCreditRequest.generateExecutionId(request._id),
    ...current,
    ...patch
  };
}

/**
 * Approve a pending credit request and execute the conversion.
 * @returns {Promise<{ ok:boolean, code?:string, request?:object }>}
 */async function approveReservationCreditRequest({ requestId, ctx = {}, stripe = null, now = new Date() } = {}) {
  let request = await ReservationCreditRequest.findById(requestId);
  if (!request) return { ok: false, code: 'REQUEST_NOT_FOUND' };

  // Idempotent: already approved → return without re-executing.
  if (request.status === 'approved') {
    return { ok: true, request, alreadyApproved: true };
  }
  if (!['pending', 'processing', 'needs_review'].includes(request.status)) {
    return { ok: false, code: 'NOT_APPROVABLE', status: request.status };
  }

  // Revalidate eligibility at execution time — but only until the approval
  // decision is durable. Once the approved breakdown is persisted in
  // `execution`, recovery continues from recorded progress and must NOT
  // re-derive eligibility (a completed cancellation would otherwise be
  // rejected as ineligible on an interrupted run).
  const hasDurableApproval = Boolean(
    request.execution &&
      request.execution.approvedBreakdown &&
      Number.isFinite(Number(request.execution.approvedBreakdown.newCreditCents))
  );
  let breakdown;
  if (hasDurableApproval) {
    breakdown = request.execution.approvedBreakdown;
  } else {
    const revalidation = await revalidateForApproval({ requestId, now });
    if (!revalidation.ok) {
      return { ok: false, code: 'NOT_ELIGIBLE', reasons: revalidation.eligibility?.blockingReasons || [] };
    }
    breakdown = revalidation.eligibility.financial.breakdown;
  }
  const newCreditCents = breakdown.newCreditCents;
  const restorationCents = breakdown.restorationCents;

  // Claim (pending → processing) if needed; resume needs_review.
  let fence;
  if (request.status === 'pending') {
    const claimed = await claimForProcessing({ requestId, owner: ctx.actorId || 'ops', now });
    if (!claimed.ok) return { ok: false, code: claimed.code || 'CLAIM_CONFLICT' };
    fence = claimed.fence;
  } else if (request.status === 'needs_review') {
    const { resumeFromNeedsReview } = require('./reservationCreditRequestService');
    const resumed = await resumeFromNeedsReview({ requestId, owner: ctx.actorId || 'ops', now });
    if (!resumed.ok) return { ok: false, code: resumed.code || 'RESUME_CONFLICT' };
    fence = resumed.fence;
  } else {
    // processing: recover with a fresh fence.
    const { recoverExpiredProcessing } = require('./reservationCreditRequestService');
    const recovered = await recoverExpiredProcessing({ requestId, owner: ctx.actorId || 'ops', now });
    fence = recovered[0]?.fence;
    if (!fence) {
      request = await ReservationCreditRequest.findById(requestId);
      fence = request.processingFence;
    }
  }

  // Persist the approved financial breakdown + execution identity BEFORE mutations.
  request = await ReservationCreditRequest.findById(requestId);
  request.execution = buildExecutionUpdate(request, {
    phase: 'claim_persisted',
    executionId: ReservationCreditRequest.generateExecutionId(requestId),
    approvedBreakdown: {
      newCreditCents,
      restorationCents,
      totalRecoverableCents: breakdown.totalRecoverableCents
    },
    startedAt: now
  });
  request.markModified('execution');
  await request.save();

  // Restore previously redeemed value via original instruments (idempotent).
  const restoration = await restoreRedeemedValue({ bookingId: request.bookingId, requestId });
  request.execution = buildExecutionUpdate(request, {
    phase: 'restored',
    restoration: {
      restoredCents: restoration.restoredCents,
      stayCreditIds: restoration.stayCreditIds,
      giftVoucherIds: restoration.giftVoucherIds
    }
  });
  request.markModified('execution');
  await request.save();

  // Canonical cancellation (unless already cancelled from a prior interrupted run).
  let booking = await Booking.findById(request.bookingId);
  let settlementResult = null;
  if (booking.status !== 'cancelled' && booking.status !== 'completed') {
    request.execution = buildExecutionUpdate(request, { phase: 'cancelling' });
    request.markModified('execution');
    await request.save();

    settlementResult = await transitionReservation({
      bookingId: request.bookingId,
      kind: 'cancel',
      reason: ctx.reason || 'management_approved_credit_conversion',
      settlement: {
        internalCreditConversion: true,
        creditAmountCents: newCreditCents
      },
      ctx: {
        user: ctx.user || { id: ctx.actorId || 'ops', role: 'admin' },
        req: ctx.req || null,
        actorId: ctx.actorId || 'ops',
        stripe,
        internalCreditConversion: true,
        suppressLifecycleEmail: true,
        idempotencyKey: `reservation-credit-approval:${requestId}`
      }
    });
    booking = await Booking.findById(request.bookingId);
  }

  request.execution = buildExecutionUpdate(request, {
    phase: 'settled',
    cancelledAt: booking?.status === 'cancelled' ? now : (request.execution?.cancelledAt || null),
    settlementOutcome: settlementResult?.cancellationSettlement?.outcome || request.execution?.settlementOutcome || 'credits_issued',
    compensationGiftVoucherId:
      settlementResult?.compensationVoucher?.giftVoucherId ||
      request.execution?.compensationGiftVoucherId ||
      null
  });
  request.markModified('execution');
  await request.save();

  // Finalize the request only once all required operations are complete.
  const finalized = await finalizeProcessing({
    requestId,
    outcome: 'approved',
    expectedFence: fence,
    execution: request.execution,
    decidedByActorId: ctx.actorId || 'ops',
    decisionReason: ctx.reason || 'management_approved_credit_conversion',
    now
  });
  if (!finalized.ok) {
    // A concurrent finisher won; treat as approved if it reached approved.
    const current = await ReservationCreditRequest.findById(requestId).lean();
    if (current && current.status === 'approved') return { ok: true, request: current };
    return { ok: false, code: finalized.code || 'FINALIZE_CONFLICT' };
  }

  // Audit projection + single coherent guest notification (best-effort, non-fatal).
  try {
    await projectRequestEvents(requestId);
  } catch (error) {
    console.error('[credit-approval] audit projection failed', error?.message || error);
  }
  try {
    await sendCreditApprovalNotification({
      booking,
      newCreditCents,
      restorationCents,
      compensationVoucherId: finalized.request?.execution?.compensationGiftVoucherId || null
    });
  } catch (error) {
    console.error('[credit-approval] notification failed', error?.message || error);
  }

  return { ok: true, request: finalized.request };
}

/**
 * Deny a pending credit request. The reservation is left unchanged and the guest
 * is notified automatically. Denial is permitted only before processing begins.
 */
async function denyReservationCreditRequest({ requestId, ctx = {}, now = new Date() } = {}) {
  const { denyPending } = require('./reservationCreditRequestService');
  const { sendCreditDeniedNotification } = require('./reservationCreditNotificationService');
  const denied = await denyPending({
    requestId,
    decidedByActorId: ctx.actorId || 'ops',
    decisionReason: ctx.reason || null,
    now
  });
  if (!denied.ok) return { ok: false, code: denied.code || 'DENIAL_NOT_ALLOWED', status: denied.status };

  const booking = await Booking.findById(denied.request.bookingId);
  try {
    await projectRequestEvents(requestId);
  } catch (error) {
    console.error('[credit-deny] audit projection failed', error?.message || error);
  }
  try {
    await sendCreditDeniedNotification({ booking, reason: ctx.reason || null });
  } catch (error) {
    console.error('[credit-deny] notification failed', error?.message || error);
  }
  return { ok: true, request: denied.request };
}

module.exports = {
  ReservationCreditApprovalError,
  approveReservationCreditRequest,
  denyReservationCreditRequest
};
