'use strict';

/**
 * Management-approved reservation credit conversion orchestrator (Batch 3).
 *
 * Ownership: every run acquires an EXCLUSIVE processing lease (fresh fence) via
 * claim / resume / expired-lease recovery. A run never reuses another worker's
 * active fence. Every execution-progress write and every financial mutation is
 * fenced on the owning fence, so a concurrent worker can never clobber state.
 *
 * Durability: the approved financial breakdown and execution progress are
 * persisted BEFORE any financial mutation. Recovery continues from recorded
 * progress and requires durable, execution-specific evidence before treating a
 * prior cancellation as successfully executed (a cancellation from another flow
 * is never claimed as this execution's work).
 *
 * Fail-closed: Stripe invoice neutralization failures and concurrent installment
 * payments abort the conversion into `needs_review` instead of completing with
 * unverified obligations. Credit amounts below the €100 issuance minimum are
 * rejected into `needs_review` BEFORE any mutation.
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
  recoverExpiredProcessing,
  resumeFromNeedsReview,
  revalidateForApproval,
  finalizeProcessing
} = require('./reservationCreditRequestService');
const { restoreRedeemedValue } = require('./reservationCreditRestorationService');
const { projectRequestEvents } = require('./reservationCreditAuditProjectionService');
const {
  sendCreditApprovalNotification,
  sendCreditDeniedNotification
} = require('./reservationCreditNotificationService');
const { transitionReservation } = require('../ops/domain/reservationWriteService');

/** Server-side stay-credit issuance minimum (€100), shared with the settlement engine. */
const MIN_CREDIT_AMOUNT_CENTS = 10000;

class ReservationCreditApprovalError extends Error {
  constructor(code, message, details = null) {
    super(message);
    this.name = 'ReservationCreditApprovalError';
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

/**
 * Fenced execution-progress write. Only the worker that still owns `fence`
 * can persist progress; a lost fence aborts the run instead of clobbering
 * another worker's state.
 */
async function persistExecutionProgress(requestId, fence, patch) {
  const current = await ReservationCreditRequest.findById(requestId).lean();
  if (!current || current.status !== 'processing') {
    throw new ReservationCreditApprovalError('FENCE_LOST', 'Processing lease no longer held');
  }
  const execution = {
    executionId: current.executionId || ReservationCreditRequest.generateExecutionId(requestId),
    ...(current.execution && typeof current.execution === 'object' ? current.execution : {}),
    ...patch
  };
  const updated = await ReservationCreditRequest.findOneAndUpdate(
    { _id: requestId, status: 'processing', processingFence: Number(fence) },
    { $set: { execution } },
    { new: true }
  );
  if (!updated) {
    throw new ReservationCreditApprovalError('FENCE_LOST', 'Processing lease no longer held');
  }
  return updated;
}

/** Persist progress, returning false (instead of throwing) when the fence is lost. */
async function tryPersistExecutionProgress(requestId, fence, patch) {
  try {
    await persistExecutionProgress(requestId, fence, patch);
    return true;
  } catch (error) {
    console.error('[credit-approval] progress write lost the fence', error?.message || error);
    return false;
  }
}

/**
 * Validate issuance limits and financial prerequisites before any mutation.
 */
function validateIssuancePrerequisites(breakdown) {
  const newCreditCents = Number(breakdown?.newCreditCents);
  const restorationCents = Number(breakdown?.restorationCents);
  const totalRecoverableCents = Number(breakdown?.totalRecoverableCents);
  if (!Number.isInteger(newCreditCents) || newCreditCents < 0) {
    return { ok: false, code: 'INVALID_NEW_CREDIT_AMOUNT' };
  }
  if (!Number.isInteger(restorationCents) || restorationCents < 0) {
    return { ok: false, code: 'INVALID_RESTORATION_AMOUNT' };
  }
  if (newCreditCents === 0 && restorationCents === 0) {
    return { ok: false, code: 'NOTHING_TO_CONVERT' };
  }
  if (newCreditCents + restorationCents !== totalRecoverableCents) {
    return { ok: false, code: 'BREAKDOWN_INCONSISTENT' };
  }
  // Explicit handling for amounts below the €100 stay-credit issuance minimum:
  // never silently issue, never crash mid-flight — requires human review.
  if (newCreditCents > 0 && newCreditCents < MIN_CREDIT_AMOUNT_CENTS) {
    return { ok: false, code: 'NEW_CREDIT_BELOW_MINIMUM', minimumCreditAmountCents: MIN_CREDIT_AMOUNT_CENTS };
  }
  return { ok: true };
}

/**
 * Durable, execution-specific evidence that THIS flow already executed the
 * canonical cancellation. A booking merely being cancelled is NOT enough — the
 * settlement must carry the internal credit-conversion marker with the exact
 * approved amount.
 */
function conversionCancellationEvidence(booking, approvedBreakdown) {
  const settlement = booking?.cancellationSettlement;
  if (booking?.status !== 'cancelled') return null;
  if (!settlement || settlement.internalCreditConversion !== true) return null;
  if (Number(settlement.creditAmountCents) !== Number(approvedBreakdown?.newCreditCents)) return null;
  return {
    cancelledAt: settlement.settlementRecordedAt || null,
    settlementOutcome: settlement.outcome || 'credits_issued',
    creditAmountCents: Number(settlement.creditAmountCents)
  };
}

/**
 * Complete the durable notification + audit recovery for an already-approved
 * request (crash after finalize, before notification/projection).
 */
async function completeApprovedRecovery({ request, bookingId, now = new Date() }) {
  const recovered = { notificationSent: false, projected: 0 };

  // Audit recovery (idempotent projection of any unprojected events).
  try {
    const projection = await projectRequestEvents(String(request._id));
    recovered.projected = projection.projected || 0;
  } catch (error) {
    console.error('[credit-approval] audit recovery failed', error?.message || error);
  }

  // Notification recovery: resend only when a durable send was never recorded.
  const execution = request.execution && typeof request.execution === 'object' ? request.execution : {};
  if (execution.notification && execution.notification.status === 'sent') return recovered;
  const booking = await Booking.findById(bookingId || request.bookingId);
  if (!booking) return recovered;
  // The usable credit code is read from either durable location: the pending
  // notification marker (normal flow) or the settled execution record.
  const voucherCode =
    execution.notification?.compensationVoucherCode || execution.compensationVoucherCode || null;
  try {
    await sendCreditApprovalNotification({
      booking,
      newCreditCents: Number(execution.approvedBreakdown?.newCreditCents) || 0,
      restorationCents: Number(execution.restoration?.restoredCents) || 0,
      compensationVoucherCode: voucherCode,
      restoredStayCreditCodes: execution.restoration?.stayCreditCodes || [],
      restoredVoucherCodes: execution.restoration?.giftVoucherCodes || []
    });
    // Record the durable send so future retries do not resend.
    await ReservationCreditRequest.updateOne(
      { _id: request._id, status: 'approved' },
      { $set: { 'execution.notification.status': 'sent', 'execution.notification.sentAt': now } }
    );
    recovered.notificationSent = true;
  } catch (error) {
    console.error('[credit-approval] notification recovery failed', error?.message || error);
  }
  return recovered;
}

/**
 * Move a fenced processing request into needs_review (fail closed) with a
 * recorded reason. Never throws: failure to park is logged and surfaced by
 * the returned code.
 */
async function parkToNeedsReview(requestId, fence, reason, now) {
  try {
    const parked = await finalizeProcessing({
      requestId,
      outcome: 'needs_review',
      expectedFence: fence,
      decidedByActorId: 'ops',
      decisionReason: reason,
      now
    });
    return parked.ok;
  } catch (error) {
    console.error('[credit-approval] needs_review parking failed', error?.message || error);
    return false;
  }
}

/**
 * Approve a pending credit request and execute the conversion.
 * @returns {Promise<{ ok:boolean, code?:string, request?:object }>}
 */
async function approveReservationCreditRequest({ requestId, ctx = {}, stripe = null, now = new Date() } = {}) {
  let request = await ReservationCreditRequest.findById(requestId);
  if (!request) return { ok: false, code: 'REQUEST_NOT_FOUND' };

  // Idempotent: already approved → recover any incomplete notification/audit.
  if (request.status === 'approved') {
    const recovery = await completeApprovedRecovery({ request, now });
    return { ok: true, request, alreadyApproved: true, recovery };
  }
  if (!['pending', 'processing', 'needs_review'].includes(request.status)) {
    return { ok: false, code: 'NOT_APPROVABLE', status: request.status };
  }

  // Resolve the financial breakdown: recovery runs reuse the DURABLE approval
  // decision; fresh approvals re-derive it from live eligibility.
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

  // Issuance limits and financial prerequisites are validated BEFORE any
  // mutation (including the claim when the request is already parked).
  const prerequisites = validateIssuancePrerequisites(breakdown);
  if (!prerequisites.ok && prerequisites.code === 'NEW_CREDIT_BELOW_MINIMUM') {
    if (request.status === 'needs_review') {
      return { ok: false, code: prerequisites.code, minimumCreditAmountCents: prerequisites.minimumCreditAmountCents };
    }
    const claimed = await acquireOwnership({ request, ctx, now });
    if (!claimed.ok) return claimed;
    await tryPersistExecutionProgress(requestId, claimed.fence, {
      phase: 'blocked_below_minimum',
      approvedBreakdown: breakdown,
      blockedCode: prerequisites.code,
      blockedAt: now
    });
    const parked = await parkToNeedsReview(requestId, claimed.fence, prerequisites.code, now);
    if (!parked) return { ok: false, code: 'PARK_CONFLICT', status: 'processing' };
    return {
      ok: false,
      code: prerequisites.code,
      status: 'needs_review',
      minimumCreditAmountCents: prerequisites.minimumCreditAmountCents
    };
  }
  if (!prerequisites.ok) {
    return { ok: false, code: prerequisites.code };
  }

  const newCreditCents = Number(breakdown.newCreditCents);
  const restorationCents = Number(breakdown.restorationCents);

  // Acquire EXCLUSIVE ownership (fresh fence). Never reuses an active lease.
  const owned = await acquireOwnership({ request, ctx, now });
  if (!owned.ok) return owned;
  const fence = owned.fence;

  try {
    // Persist the approved financial breakdown + execution identity BEFORE mutations.
    await persistExecutionProgress(requestId, fence, {
      phase: 'claim_persisted',
      approvedBreakdown: {
        newCreditCents,
        restorationCents,
        totalRecoverableCents: Number(breakdown.totalRecoverableCents)
      },
      startedAt: now
    });

    // Restore previously redeemed value via original instruments (idempotent).
    // Cumulative results are preserved across retries.
    const priorRestoration =
      request.execution && request.execution.restoration ? request.execution.restoration : null;
    const restoration = await restoreRedeemedValue({ bookingId: request.bookingId, requestId });
    await persistExecutionProgress(requestId, fence, {
      phase: 'restored',
      restoration: {
        restoredCents:
          Math.max(Number(priorRestoration?.restoredCents) || 0, restoration.cumulativeRestoredCents),
        stayCreditIds: Array.from(
          new Set([...(priorRestoration?.stayCreditIds || []), ...restoration.stayCreditIds])
        ),
        giftVoucherIds: Array.from(
          new Set([...(priorRestoration?.giftVoucherIds || []), ...restoration.giftVoucherIds])
        ),
        stayCreditCodes: Array.from(
          new Set([...(priorRestoration?.stayCreditCodes || []), ...restoration.stayCreditCodes])
        ),
        giftVoucherCodes: Array.from(
          new Set([...(priorRestoration?.giftVoucherCodes || []), ...restoration.giftVoucherCodes])
        )
      }
    });

    // Canonical cancellation. Recovery requires durable, execution-specific
    // evidence before treating an existing cancellation as executed.
    let booking = await Booking.findById(request.bookingId);
    let settlementResult = null;
    const existingEvidence = conversionCancellationEvidence(booking, breakdown);
    if (existingEvidence) {
      await persistExecutionProgress(requestId, fence, {
        phase: 'settled',
        cancelledAt: existingEvidence.cancelledAt,
        settlementOutcome: existingEvidence.settlementOutcome,
        settlementEvidence: existingEvidence
      });
    } else if (booking.status === 'cancelled' || booking.status === 'completed') {
      // Cancelled/completed by ANOTHER flow — never claim it as this
      // execution's work. Fail closed for human review.
      await persistExecutionProgress(requestId, fence, {
        phase: 'blocked_external_cancellation',
        blockedCode: 'CANCELLED_BY_OTHER_FLOW',
        blockedAt: now
      });
      const parked = await parkToNeedsReview(requestId, fence, 'CANCELLED_BY_OTHER_FLOW', now);
      if (!parked) return { ok: false, code: 'PARK_CONFLICT', status: 'processing' };
      return { ok: false, code: 'CANCELLED_BY_OTHER_FLOW', status: 'needs_review' };
    } else {
      await persistExecutionProgress(requestId, fence, { phase: 'cancelling' });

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
      await persistExecutionProgress(requestId, fence, {
        phase: 'settled',
        cancelledAt: booking?.status === 'cancelled' ? now : null,
        settlementOutcome: settlementResult?.cancellationSettlement?.outcome || 'credits_issued',
        compensationGiftVoucherId: settlementResult?.compensationVoucher?.giftVoucherId || null,
        compensationVoucherCode: settlementResult?.compensationVoucher?.code || null,
        voidedInstallmentIds: settlementResult?.cancellationSettlement?.voidedInstallmentIds || []
      });
    }

    // Finalize the request only once all required operations are complete.
    const finalizedRequest = await ReservationCreditRequest.findById(requestId);
    const finalized = await finalizeProcessing({
      requestId,
      outcome: 'approved',
      expectedFence: fence,
      execution: finalizedRequest.execution,
      decidedByActorId: ctx.actorId || 'ops',
      decisionReason: ctx.reason || 'management_approved_credit_conversion',
      now
    });
    if (!finalized.ok) {
      // A concurrent finisher won; treat as approved if it reached approved.
      const current = await ReservationCreditRequest.findById(requestId).lean();
      if (current && current.status === 'approved') {
        return { ok: true, request: current };
      }
      return { ok: false, code: finalized.code || 'FINALIZE_CONFLICT' };
    }

    // Durable guest notification: mark the send PENDING (with the usable credit
    // code) before sending, and SENT after, so a crash never loses the email.
    const settledExecution = finalized.request?.execution || finalizedRequest.execution;
    try {
      await ReservationCreditRequest.updateOne(
        { _id: requestId, status: 'approved' },
        {
          $set: {
            'execution.notification': {
              status: 'pending',
              compensationVoucherCode: settledExecution?.compensationVoucherCode || null,
              attemptAt: now
            }
          }
        }
      );
      await sendCreditApprovalNotification({
        booking,
        newCreditCents,
        restorationCents:
          Number(settledExecution?.restoration?.restoredCents) || restorationCents,
        compensationVoucherCode: settledExecution?.compensationVoucherCode || null,
        restoredStayCreditCodes: settledExecution?.restoration?.stayCreditCodes || [],
        restoredVoucherCodes: settledExecution?.restoration?.giftVoucherCodes || []
      });
      await ReservationCreditRequest.updateOne(
        { _id: requestId, status: 'approved' },
        { $set: { 'execution.notification.status': 'sent', 'execution.notification.sentAt': now } }
      );
    } catch (error) {
      console.error('[credit-approval] notification failed', error?.message || error);
      // The durable pending marker keeps the notification recoverable.
    }

    // Audit projection (idempotent, non-fatal).
    try {
      await projectRequestEvents(requestId);
    } catch (error) {
      console.error('[credit-approval] audit projection failed', error?.message || error);
    }

    return { ok: true, request: finalized.request };
  } catch (error) {
    // Fail closed on Stripe invoice neutralization failures and concurrent
    // installment payments: park for review instead of completing.
    const failClosedCodes = ['INVOICE_NEUTRALIZATION_FAILED', 'CONCURRENT_INSTALLMENT_PAYMENT'];
    if (error && failClosedCodes.includes(error.code)) {
      await tryPersistExecutionProgress(requestId, fence, {
        phase: 'blocked_settlement_failure',
        blockedCode: error.code,
        blockedAt: now,
        blockedDetails: error.details || null
      });
      await parkToNeedsReview(requestId, fence, error.code, now);
      return { ok: false, code: error.code, status: 'needs_review', details: error.details || null };
    }
    // A lost fence means another worker owns the execution — surface a
    // conflict, never a silent clobber.
    if (error && error.code === 'FENCE_LOST') {
      return { ok: false, code: 'FENCE_LOST', status: 'processing' };
    }
    throw error;
  }
}

/**
 * Acquire EXCLUSIVE processing ownership with a fresh fence. Never reuses
 * another worker's active lease: a processing request is only taken over when
 * its lease has expired.
 */
async function acquireOwnership({ request, ctx, now }) {
  const owner = ctx.actorId || 'ops';
  if (request.status === 'pending') {
    const claimed = await claimForProcessing({ requestId: request._id, owner, now });
    if (!claimed.ok) return { ok: false, code: claimed.code || 'CLAIM_CONFLICT', status: claimed.status || null };
    return { ok: true, fence: claimed.fence };
  }
  if (request.status === 'needs_review') {
    const resumed = await resumeFromNeedsReview({ requestId: request._id, owner, now });
    if (!resumed.ok) return { ok: false, code: resumed.code || 'RESUME_CONFLICT', status: resumed.status || null };
    return { ok: true, fence: resumed.fence };
  }
  // processing: only an EXPIRED lease may be recovered, with a fresh fence.
  const recovered = await recoverExpiredProcessing({ requestId: request._id, owner, now });
  const recoveredEntry = recovered.find((entry) => String(entry.requestId) === String(request._id));
  if (!recoveredEntry) {
    return { ok: false, code: 'LEASE_ACTIVE', status: 'processing' };
  }
  return { ok: true, fence: recoveredEntry.fence };
}

/**
 * Deny a pending credit request. The reservation is left unchanged and the guest
 * is notified automatically. Denial is permitted only before processing begins.
 */
async function denyReservationCreditRequest({ requestId, ctx = {}, now = new Date() } = {}) {
  const { denyPending } = require('./reservationCreditRequestService');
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
