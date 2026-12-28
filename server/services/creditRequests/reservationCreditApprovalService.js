'use strict';

/**
 * Management-approved reservation credit conversion orchestrator (Batch 3).
 *
 * Ownership: every run acquires an EXCLUSIVE processing lease (fresh fence) via
 * claim / resume / expired-lease recovery. A run never reuses another worker's
 * active fence. Ownership is RE-VERIFIED immediately before every financial
 * mutation (instrument restoration, canonical cancellation, finalization), not
 * only on progress writes.
 *
 * Durability: the approved financial breakdown and its financial fingerprint
 * are persisted BEFORE any financial mutation. Recovery never reuses stale
 * approved amounts following concurrent payments: the current financial state
 * is re-derived and compared against the durable fingerprint. A mismatch
 * reconciles forward when nothing has been executed yet, and fails closed when
 * a settlement has already been executed with the old amount.
 *
 * Cancellation evidence is exact and execution-specific: the settlement must
 * carry internalCreditConversion, the approved amount AND the exact
 * executionId. A foreign cancellation is never claimed as this execution's work.
 *
 * Restoration records ACTUAL restored amounts (headroom consumed) with durable
 * evidence per instrument, and the total is verified against the approved
 * restoration amount before approval.
 *
 * Notification delivery is deduplicated with an atomic send-claim and is only
 * marked SENT after a confirmed successful sendEmail result. Approval emails
 * contain usable credit codes recovered from durable settlement evidence.
 */

const crypto = require('crypto');
const mongoose = require('mongoose');
const Booking = require('../../models/Booking');
const GiftVoucher = require('../../models/GiftVoucher');
const ReservationCreditRequest = require('../../models/ReservationCreditRequest');
const {
  claimForProcessing,
  recoverExpiredProcessing,
  resumeFromNeedsReview,
  revalidateForApproval,
  finalizeProcessing
} = require('./reservationCreditRequestService');
const { computeConvertibleValueBreakdown } = require('./convertibleValueService');
const { restoreRedeemedValue } = require('./reservationCreditRestorationService');
const { projectRequestEvents } = require('./reservationCreditAuditProjectionService');
const {
  sendCreditApprovalNotification,
  sendCreditDeniedNotification
} = require('./reservationCreditNotificationService');
const {
  transitionReservation,
  completeDeferredCreditIssuance,
  publishReservationStatusTransition
} = require('../ops/domain/reservationWriteService');
const { canUseMongoTransactions } = require('../../utils/mongoTransactions');
const {
  ISSUANCE_SOURCE_CANCELLATION_COMPENSATION
} = require('../giftVouchers/giftVoucherIssuance');

/** Server-side stay-credit issuance minimum (€100), shared with the settlement engine. */
const MIN_CREDIT_AMOUNT_CENTS = 10000;
/**
 * Valley winter booking-choice conversions have no EUR 100 floor (any positive
 * credit). Applied only to requests created through that flow for a Valley stay
 * under the winter policy; every other credit keeps MIN_CREDIT_AMOUNT_CENTS.
 */
const WINTER_CHOICE_MIN_CREDIT_AMOUNT_CENTS = 1;

function minimumCreditAmountCentsForRequest(request) {
  const isWinterChoice =
    request?.origin === 'winter_choice' &&
    (request?.requestType || 'credit') === 'credit' &&
    request?.destinationKey === 'valley' &&
    request?.eligibilitySnapshot?.commercial?.policy === 'winter';
  return isWinterChoice ? WINTER_CHOICE_MIN_CREDIT_AMOUNT_CENTS : MIN_CREDIT_AMOUNT_CENTS;
}
/** A 'sending' marker older than this is treated as a crashed send and reclaimed. */
const NOTIFICATION_SEND_LEASE_MS = 60000;

class ReservationCreditApprovalError extends Error {
  constructor(code, message, details = null) {
    super(message);
    this.name = 'ReservationCreditApprovalError';
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

/** Financial fingerprint used to detect concurrent payments since the decision. */
function financialFingerprint(breakdown) {
  return {
    settledCashCents: Number(breakdown?.settledCashCents) || 0,
    redeemedVoucherCents: Number(breakdown?.redeemedVoucherCents) || 0,
    redeemedStayCreditCents: Number(breakdown?.redeemedStayCreditCents) || 0,
    confirmedRefundCents: Number(breakdown?.confirmedRefundCents) || 0,
    priorIssuanceCents: Number(breakdown?.priorIssuanceCents) || 0
  };
}

/**
 * Fenced execution-progress write. Only the worker that still owns `fence`
 * can persist progress; a lost fence aborts the run instead of clobbering.
 */
async function persistExecutionProgress(requestId, fence, patch, session = null) {
  const current = await ReservationCreditRequest.findById(requestId).session(session).lean();
  if (!current || current.status !== 'processing') {
    throw new ReservationCreditApprovalError('FENCE_LOST', 'Processing lease no longer held');
  }
  const execution = {
    executionId: current.executionId || ReservationCreditRequest.generateExecutionId(requestId),
    ...(current.execution && typeof current.execution === 'object' ? current.execution : {}),
    ...patch
  };
  const options = session ? { new: true, session } : { new: true };
  const updated = await ReservationCreditRequest.findOneAndUpdate(
    { _id: requestId, status: 'processing', processingFence: Number(fence) },
    { $set: { execution } },
    options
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
 * Re-verify exclusive ownership immediately BEFORE a financial mutation.
 * Accepts an optional session so the check and the mutation run in the SAME
 * transaction (no window between verification and mutation).
 */
async function assertOwnedFence(requestId, fence, owner, session = null) {
  const options = session ? { session } : {};
  const result = await ReservationCreditRequest.updateOne(
    { _id: requestId, status: 'processing', processingFence: Number(fence) },
    { $set: { processingOwner: owner || 'ops' } },
    options
  );
  if (result.matchedCount === 0) {
    throw new ReservationCreditApprovalError('FENCE_LOST', 'Processing lease no longer held');
  }
}

/**
 * Execute a financial mutation with ownership enforced AT the mutation
 * boundary. The ownership assertion and mutation run in ONE required
 * transaction, so a lost fence aborts the whole mutation instead of producing
 * a partial financial effect. Approval is unavailable on standalone MongoDB.
 */
async function withExecutionFence(requestId, fence, owner, work) {
  if (!(await canUseMongoTransactions())) {
    throw new ReservationCreditApprovalError(
      'CREDIT_APPROVAL_REQUIRES_TRANSACTIONS',
      'Reservation credit approval requires MongoDB transaction support'
    );
  }
  const session = await mongoose.startSession();
  try {
    let result;
    await session.withTransaction(async () => {
      await assertOwnedFence(requestId, fence, owner, session);
      result = await work(session);
    });
    return result;
  } finally {
    await session.endSession();
  }
}

/** Validate issuance limits and financial prerequisites before any mutation. */
function validateIssuancePrerequisites(breakdown, { minimumCreditAmountCents = MIN_CREDIT_AMOUNT_CENTS } = {}) {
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
  if (newCreditCents > 0 && newCreditCents < minimumCreditAmountCents) {
    return { ok: false, code: 'NEW_CREDIT_BELOW_MINIMUM', minimumCreditAmountCents };
  }
  return { ok: true };
}

/**
 * Durable, execution-specific evidence that THIS exact execution already
 * performed the canonical cancellation. Requires the internal marker, the
 * approved amount AND the exact executionId on the settlement.
 */
function conversionCancellationEvidence(booking, approvedBreakdown, executionId) {
  const settlement = booking?.cancellationSettlement;
  if (booking?.status !== 'cancelled') return null;
  if (!settlement || settlement.internalCreditConversion !== true) return null;
  if (Number(settlement.creditAmountCents) !== Number(approvedBreakdown?.newCreditCents)) return null;
  if (String(settlement.executionId || '') !== String(executionId)) return null;
  return {
    cancelledAt: settlement.settlementRecordedAt || null,
    settlementOutcome: settlement.outcome || 'credits_issued',
    creditAmountCents: Number(settlement.creditAmountCents),
    executionId: String(settlement.executionId),
    compensationVoucherCode: settlement.compensationVoucherCode || null
  };
}

/**
 * Verify that the compensation voucher actually EXISTS and its issuance
 * evidence is persisted BEFORE an approval is finalized. For an internal
 * credit conversion with a positive credit amount, the settlement must carry
 * the voucher id AND code, and the actual instrument must be active with the
 * exact approved amount. Anything else fails closed.
 */
async function verifyCreditIssuanceEvidence(booking) {
  const settlement = booking?.cancellationSettlement;
  if (!settlement || settlement.internalCreditConversion !== true) return { ok: true };
  const creditAmountCents = Number(settlement.creditAmountCents) || 0;
  if (creditAmountCents <= 0) return { ok: true };

  if (settlement.creditIssuancePending === true) {
    return { ok: false, code: 'CREDIT_ISSUANCE_PENDING' };
  }
  if (!settlement.compensationGiftVoucherId || !settlement.compensationVoucherCode) {
    return { ok: false, code: 'CREDIT_ISSUANCE_EVIDENCE_MISSING' };
  }
  const voucher = await GiftVoucher.findById(settlement.compensationGiftVoucherId).lean();
  if (!voucher) return { ok: false, code: 'CREDIT_ISSUANCE_VOUCHER_MISSING' };
  if (String(voucher.code || '') !== String(settlement.compensationVoucherCode)) {
    return { ok: false, code: 'CREDIT_ISSUANCE_CODE_MISMATCH' };
  }
  if (String(voucher.sourceReservationId || '') !== String(booking._id)) {
    return { ok: false, code: 'CREDIT_ISSUANCE_SOURCE_MISMATCH' };
  }
  if (voucher.issuanceSource !== ISSUANCE_SOURCE_CANCELLATION_COMPENSATION) {
    return { ok: false, code: 'CREDIT_ISSUANCE_SOURCE_MISMATCH' };
  }
  if (String(voucher.status) !== 'active') {
    return { ok: false, code: 'CREDIT_ISSUANCE_VOUCHER_NOT_ACTIVE' };
  }
  if (Number(voucher.amountOriginalCents) !== creditAmountCents) {
    return { ok: false, code: 'CREDIT_ISSUANCE_AMOUNT_MISMATCH' };
  }
  if (Number(voucher.balanceRemainingCents) !== creditAmountCents) {
    return { ok: false, code: 'CREDIT_ISSUANCE_AMOUNT_MISMATCH' };
  }
  return { ok: true };
}

/** Recover the issued voucher code from DURABLE settlement evidence. */
async function recoverVoucherCode({ booking, execution, now }) {
  const fromSettlement = booking?.cancellationSettlement?.compensationVoucherCode;
  if (fromSettlement) return fromSettlement;
  const fromNotification = execution?.notification?.compensationVoucherCode;
  if (fromNotification) return fromNotification;
  const fromExecution = execution?.compensationVoucherCode;
  if (fromExecution) return fromExecution;
  // Fall back to the instrument referenced by the settlement evidence.
  const voucherId = booking?.cancellationSettlement?.compensationGiftVoucherId;
  if (voucherId) {
    const voucher = await GiftVoucher.findById(voucherId).lean();
    if (voucher?.code) return voucher.code;
  }
  void now;
  return null;
}

/**
 * Deduplicated, durable approval notification with explicit delivery semantics:
 *
 *  - pending  : not delivered, safe to (re)attempt
 *  - sending  : claimed by an attempt (short lease, reclaimed only as ambiguous)
 *  - sent     : a confirmed successful sendEmail result
 *  - ambiguous: the send threw or crashed mid-attempt. Delivery is UNKNOWN, so
 *               it is NEVER automatically resent (prevents duplicate guest
 *               emails). Requires operator review.
 *  - failed   : a definite pre-send failure; safe to retry (alias of pending).
 *
 * Only a confirmed successful result marks SENT. Concurrent/recovery runs can
 * never both send: the claim is atomic.
 */
async function deliverApprovalNotification({ requestId, booking, newCreditCents, restorationCents, voucherCode, execution, now }) {
  const existing = execution?.notification;
  if (existing?.status === 'sent') return { delivered: false, alreadySent: true };
  if (existing?.status === 'ambiguous') {
    return { delivered: false, requiresManualReview: true, reason: 'ambiguous_delivery' };
  }

  const attemptId = crypto.randomUUID();
  const staleBefore = new Date(now.getTime() - NOTIFICATION_SEND_LEASE_MS);

  // A crashed 'sending' attempt has an UNKNOWN delivery outcome: mark it
  // ambiguous and do not resend automatically.
  if (existing?.status === 'sending' && existing.attemptAt && new Date(existing.attemptAt) < staleBefore) {
    await ReservationCreditRequest.updateOne(
      { _id: requestId, status: 'approved' },
      { $set: { 'execution.notification.status': 'ambiguous', 'execution.notification.ambiguousAt': now } }
    );
    return { delivered: false, requiresManualReview: true, reason: 'stale_attempt_ambiguous' };
  }

  const claim = await ReservationCreditRequest.updateOne(
    {
      _id: requestId,
      status: 'approved',
      'execution.notification.status': { $nin: ['sent', 'sending', 'ambiguous'] }
    },
    {
      $set: {
        'execution.notification': {
          status: 'sending',
          attemptId,
          attemptAt: now,
          attemptCount: (existing?.attemptCount || 0) + 1,
          compensationVoucherCode: voucherCode || null
        }
      }
    }
  );
  if (claim.modifiedCount === 0) {
    return { delivered: false, deduplicated: true };
  }

  // Reuse emailService's provider-attempt seam: the callback fires immediately
  // before transporter.sendMail, so it tells us whether the provider attempt
  // actually STARTED. Only an attempt that started can be ambiguous.
  let providerAttemptStarted = false;
  const markAttemptStarted = async () => {
    providerAttemptStarted = true;
  };

  let result;
  let thrown = null;
  try {
    result = await sendCreditApprovalNotification({
      booking,
      newCreditCents: Number(newCreditCents) || 0,
      restorationCents: Number(restorationCents) || 0,
      compensationVoucherCode: voucherCode || null,
      restoredStayCreditCodes: execution?.restoration?.stayCreditCodes || [],
      restoredVoucherCodes: execution?.restoration?.giftVoucherCodes || [],
      onProviderAttemptStarted: markAttemptStarted
    });
  } catch (error) {
    thrown = error;
  }

  if (!thrown && result && result.success === true) {
    await ReservationCreditRequest.updateOne(
      { _id: requestId, status: 'approved' },
      { $set: { 'execution.notification.status': 'sent', 'execution.notification.sentAt': now } }
    );
    return { delivered: true };
  }

  if (thrown || providerAttemptStarted) {
    // The provider attempt STARTED (or the send threw): delivery is UNKNOWN.
    // Mark ambiguous and never auto-resend, preventing duplicate guest emails.
    await ReservationCreditRequest.updateOne(
      { _id: requestId, status: 'approved' },
      {
        $set: {
          'execution.notification.status': 'ambiguous',
          'execution.notification.ambiguousAt': now,
          'execution.notification.lastError': thrown?.message || result?.error || 'provider_outcome_unknown'
        }
      }
    );
    return { delivered: false, requiresManualReview: true, reason: 'provider_outcome_unknown' };
  }

  // DEFINITE pre-send failure: the provider attempt never started (e.g.
  // transport unavailable, callback failed before sendMail). Safe to retry.
  await ReservationCreditRequest.updateOne(
    { _id: requestId, status: 'approved' },
    {
      $set: {
        'execution.notification.status': 'pending',
        'execution.notification.lastError': result?.error || 'send_failed_before_provider',
        'execution.notification.lastAttemptAt': now
      }
    }
  );
  return { delivered: false, failed: true };
}

/** Complete durable notification + audit recovery for an already-approved request. */
async function completeApprovedRecovery({ request, now = new Date() }) {
  const recovered = { notificationSent: false, deduplicated: false, projected: 0 };
  try {
    const projection = await projectRequestEvents(String(request._id));
    recovered.projected = projection.projected || 0;
  } catch (error) {
    console.error('[credit-approval] audit recovery failed', error?.message || error);
  }

  const execution = request.execution && typeof request.execution === 'object' ? request.execution : {};
  if (execution.notification && execution.notification.status === 'sent') return recovered;

  const booking = await Booking.findById(request.bookingId);
  if (!booking) return recovered;

  const voucherCode = await recoverVoucherCode({ booking, execution, now });
  const outcome = await deliverApprovalNotification({
    requestId: String(request._id),
    booking,
    newCreditCents: Number(execution.approvedBreakdown?.newCreditCents) || 0,
    restorationCents: Number(execution.restoration?.restoredCents) || 0,
    voucherCode,
    execution,
    now
  });
  recovered.notificationSent = outcome.delivered === true;
  recovered.deduplicated = outcome.deduplicated === true;
  recovered.requiresManualReview = outcome.requiresManualReview === true;
  return recovered;
}

/** Move a fenced processing request into needs_review (fail closed). */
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
  const entry = recovered.find((item) => String(item.requestId) === String(request._id));
  if (!entry) return { ok: false, code: 'LEASE_ACTIVE', status: 'processing' };
  return { ok: true, fence: entry.fence };
}

/**
 * Approve a pending credit request and execute the conversion.
 * @returns {Promise<{ ok:boolean, code?:string, request?:object }>}
 */
async function approveReservationCreditRequest({ requestId, ctx = {}, stripe = null, now = new Date() } = {}) {
  // Activation is fail-closed. Check before reading or claiming the request so
  // a standalone MongoDB deployment cannot begin an approval execution.
  if (!(await canUseMongoTransactions())) {
    return {
      ok: false,
      code: 'CREDIT_APPROVAL_REQUIRES_TRANSACTIONS',
      status: 'unavailable'
    };
  }

  let request = await ReservationCreditRequest.findById(requestId);
  if (!request) return { ok: false, code: 'REQUEST_NOT_FOUND' };
  // Date changes have their own approval (winterChoiceService); never convert them.
  if ((request.requestType || 'credit') !== 'credit') return { ok: false, code: 'NOT_A_CREDIT_REQUEST' };

  // Idempotent: already approved → recover any incomplete notification/audit.
  if (request.status === 'approved') {
    const recovery = await completeApprovedRecovery({ request, now });
    return { ok: true, request, alreadyApproved: true, recovery };
  }
  if (!['pending', 'processing', 'needs_review'].includes(request.status)) {
    return { ok: false, code: 'NOT_APPROVABLE', status: request.status };
  }

  const executionId = request.executionId || ReservationCreditRequest.generateExecutionId(requestId);
  const hasDurableApproval = Boolean(
    request.execution &&
      request.execution.approvedBreakdown &&
      Number.isFinite(Number(request.execution.approvedBreakdown.newCreditCents))
  );

  let breakdown;
  let booking = await Booking.findById(request.bookingId);
  const durable = hasDurableApproval ? request.execution.approvedBreakdown : null;

  if (!hasDurableApproval) {
    const revalidation = await revalidateForApproval({ requestId, now });
    if (!revalidation.ok) {
      return { ok: false, code: 'NOT_ELIGIBLE', reasons: revalidation.eligibility?.blockingReasons || [] };
    }
    breakdown = revalidation.eligibility.financial.breakdown;
  } else {
    // Recovery distinguishes THIS execution's own durable financial effects from
    // EXTERNAL financial changes. My own executed cancellation (exact
    // executionId on the settlement) is complete and is never re-executed or
    // invalidated by someone else's payment/redemption. When nothing of mine
    // has executed, the CURRENT financial state (which may include concurrent
    // external payments) is used, never the stale approved amounts.
    const ownEvidence = conversionCancellationEvidence(booking, durable, executionId);
    if (ownEvidence) {
      breakdown = durable;
    } else {
      const current = await computeConvertibleValueBreakdown({ booking, now });
      if (!current || current.ok !== true) {
        return { ok: false, code: 'FINANCIAL_EVIDENCE_UNVERIFIED', reasons: current?.reasons || [] };
      }
      breakdown = current;
    }
  }

  // Issuance limits and financial prerequisites are validated BEFORE any
  // mutation (including the claim when the request is already parked).
  const minimumCreditAmountCents = minimumCreditAmountCentsForRequest(request);
  const prerequisites = validateIssuancePrerequisites(breakdown, { minimumCreditAmountCents });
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
  const owner = ctx.actorId || 'ops';

  try {
    // Persist the approved financial breakdown + fingerprint BEFORE mutations.
    await persistExecutionProgress(requestId, fence, {
      phase: 'claim_persisted',
      approvedBreakdown: {
        newCreditCents,
        restorationCents,
        totalRecoverableCents: Number(breakdown.totalRecoverableCents),
        financialFingerprint: financialFingerprint(breakdown)
      },
      startedAt: now
    });

    // Pre-verify restoration totals BEFORE any financial mutation. A mismatch
    // parks the request with NOTHING executed (no cancellation, no restored
    // value spendable on a still-active reservation).
    const { computeRestorationPlan } = require('./reservationCreditRestorationService');
    const plan = await computeRestorationPlan({ bookingId: request.bookingId, requestId });
    if (Number(plan.totalExpectedRestoredCents) !== restorationCents) {
      await tryPersistExecutionProgress(requestId, fence, {
        phase: 'blocked_restoration_mismatch',
        blockedCode: 'RESTORATION_TOTAL_MISMATCH',
        blockedAt: now,
        expectedRestorationCents: restorationCents,
        actualRestoredCents: plan.totalExpectedRestoredCents
      });
      const parked = await parkToNeedsReview(requestId, fence, 'RESTORATION_TOTAL_MISMATCH', now);
      if (!parked) return { ok: false, code: 'PARK_CONFLICT', status: 'processing' };
      return {
        ok: false,
        code: 'RESTORATION_TOTAL_MISMATCH',
        status: 'needs_review',
        expectedRestorationCents: restorationCents,
        actualRestoredCents: plan.totalExpectedRestoredCents
      };
    }

    // Canonical cancellation. Recovery requires exact, execution-specific
    // evidence before treating an existing cancellation as executed.
    booking = await Booking.findById(request.bookingId);
    let settlementResult = null;
    const existingEvidence = conversionCancellationEvidence(booking, breakdown, executionId);
    if (existingEvidence) {
      await persistExecutionProgress(requestId, fence, {
        phase: 'settled',
        cancelledAt: existingEvidence.cancelledAt,
        settlementOutcome: existingEvidence.settlementOutcome,
        compensationVoucherCode: existingEvidence.compensationVoucherCode,
        settlementEvidence: existingEvidence
      });
    } else if (booking.status === 'cancelled' || booking.status === 'completed') {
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

      // Re-verify exclusive ownership inside the required transaction for the
      // canonical financial mutation.
      const previousStatus = booking.status;
      let cancellationCommitted = false;
      try {
        settlementResult = await withExecutionFence(requestId, fence, owner, async (session) =>
          transitionReservation({
            bookingId: request.bookingId,
            kind: 'cancel',
            reason: ctx.reason || 'management_approved_credit_conversion',
            settlement: {
              internalCreditConversion: true,
              creditAmountCents: newCreditCents,
              // Explicit; the settlement engine and the deferred issuer apply it.
              ...(minimumCreditAmountCents !== MIN_CREDIT_AMOUNT_CENTS ? { minimumCreditAmountCents } : {})
            },
            ctx: {
              user: ctx.user || { id: ctx.actorId || 'ops', role: 'admin' },
              req: ctx.req || null,
              actorId: ctx.actorId || 'ops',
              stripe,
              executionId,
              session,
              internalCreditConversion: true,
              suppressLifecycleEmail: true,
              idempotencyKey: `reservation-credit-approval:${requestId}`
            }
          })
        );
        cancellationCommitted = true;
      } catch (cancelError) {
        // A concurrent execution may have cancelled in the meantime. Re-read and
        // require exact, execution-specific evidence before treating the
        // existing cancellation as THIS execution's work.
        const racedBooking = await Booking.findById(request.bookingId);
        const racedEvidence = conversionCancellationEvidence(racedBooking, breakdown, executionId);
        if (!racedEvidence) {
          if (racedBooking.status === 'cancelled' || racedBooking.status === 'completed') {
            await tryPersistExecutionProgress(requestId, fence, {
              phase: 'blocked_external_cancellation',
              blockedCode: 'CANCELLED_BY_OTHER_FLOW',
              blockedAt: now
            });
            const parked = await parkToNeedsReview(requestId, fence, 'CANCELLED_BY_OTHER_FLOW', now);
            if (!parked) return { ok: false, code: 'PARK_CONFLICT', status: 'processing' };
            return { ok: false, code: 'CANCELLED_BY_OTHER_FLOW', status: 'needs_review' };
          }
          throw cancelError;
        }
        settlementResult = racedBooking.cancellationSettlement;
      }
      if (cancellationCommitted) {
        publishReservationStatusTransition({
          bookingId: request.bookingId,
          previousStatus,
          nextStatus: 'cancelled',
          transitionKind: 'cancel'
        });
      }
      booking = await Booking.findById(request.bookingId);
      await persistExecutionProgress(requestId, fence, {
        phase: 'settled',
        cancelledAt: booking?.status === 'cancelled' ? now : null,
        settlementOutcome: settlementResult?.cancellationSettlement?.outcome || 'credits_issued',
        compensationGiftVoucherId: settlementResult?.compensationVoucher?.giftVoucherId || null,
        compensationVoucherCode:
          booking?.cancellationSettlement?.compensationVoucherCode ||
          settlementResult?.compensationVoucher?.code ||
          null,
        voidedInstallmentIds: settlementResult?.cancellationSettlement?.voidedInstallmentIds || []
      });
    }

    // Restore previously redeemed value ONLY after the canonical cancellation
    // has durably succeeded, with ownership enforced AT the mutation boundary.
    const priorRestoration =
      request.execution && request.execution.restoration ? request.execution.restoration : null;
    const restoration = await withExecutionFence(requestId, fence, owner, async (session) =>
      restoreRedeemedValue({ bookingId: request.bookingId, requestId, session })
    );
    if (Number(restoration.cumulativeRestoredCents) !== restorationCents) {
      await tryPersistExecutionProgress(requestId, fence, {
        phase: 'blocked_restoration_apply_mismatch',
        blockedCode: 'RESTORATION_APPLY_TOTAL_MISMATCH',
        blockedAt: now,
        expectedRestorationCents: restorationCents,
        actualRestoredCents: restoration.cumulativeRestoredCents
      });
      const parked = await parkToNeedsReview(requestId, fence, 'RESTORATION_APPLY_TOTAL_MISMATCH', now);
      if (!parked) return { ok: false, code: 'PARK_CONFLICT', status: 'processing' };
      return {
        ok: false,
        code: 'RESTORATION_APPLY_TOTAL_MISMATCH',
        status: 'needs_review',
        expectedRestorationCents: restorationCents,
        actualRestoredCents: restoration.cumulativeRestoredCents
      };
    }
    await persistExecutionProgress(requestId, fence, {
      // Financial execution is complete once cancellation and restoration are
      // both durable. The final phase is 'settled'; the restoration evidence
      // is recorded alongside it.
      phase: 'settled',
      restoration: {
        restoredCents: restoration.cumulativeRestoredCents,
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

    // Complete deferred compensation issuance. The canonical cancellation is
    // durable by now (committed), so issuing here can never leave a voucher
    // spendable on an active reservation. A failure parks for review and is
    // recoverable on the next run (creditIssuancePending stays true).
    booking = await Booking.findById(request.bookingId);
    if (booking?.cancellationSettlement?.creditIssuancePending === true) {
      try {
        await withExecutionFence(requestId, fence, owner, async (session) =>
          completeDeferredCreditIssuance({
            bookingId: request.bookingId,
            actorId: ctx.actorId || 'ops',
            reason: ctx.reason || 'management_approved_credit_conversion',
            idempotencyKey: `reservation-credit-approval:${requestId}`,
            session
          })
        );
      } catch (issuanceError) {
        await tryPersistExecutionProgress(requestId, fence, {
          phase: 'blocked_issuance_failed',
          blockedCode: 'CREDIT_ISSUANCE_FAILED',
          blockedAt: now,
          blockedDetails: { message: issuanceError?.message || String(issuanceError) }
        });
        const parked = await parkToNeedsReview(requestId, fence, 'CREDIT_ISSUANCE_FAILED', now);
        if (!parked) return { ok: false, code: 'PARK_CONFLICT', status: 'processing' };
        return { ok: false, code: 'CREDIT_ISSUANCE_FAILED', status: 'needs_review' };
      }
      booking = await Booking.findById(request.bookingId);
      await persistExecutionProgress(requestId, fence, {
        compensationVoucherCode: booking.cancellationSettlement?.compensationVoucherCode || null
      });
    }

    // NEVER finalize approval until the actual compensation voucher exists and
    // its issuance evidence is persisted on the settlement.
    const issuanceCheck = await verifyCreditIssuanceEvidence(booking);
    if (!issuanceCheck.ok) {
      await tryPersistExecutionProgress(requestId, fence, {
        phase: 'blocked_issuance_incomplete',
        blockedCode: issuanceCheck.code,
        blockedAt: now
      });
      const parked = await parkToNeedsReview(requestId, fence, issuanceCheck.code, now);
      if (!parked) return { ok: false, code: 'PARK_CONFLICT', status: 'processing' };
      return { ok: false, code: issuanceCheck.code, status: 'needs_review' };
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
      const current = await ReservationCreditRequest.findById(requestId).lean();
      if (current && current.status === 'approved') {
        return { ok: true, request: current };
      }
      return { ok: false, code: finalized.code || 'FINALIZE_CONFLICT' };
    }

    // Deduplicated, durable guest notification with the code recovered from
    // durable settlement evidence. SENT only after a confirmed send.
    const settledExecution = finalized.request?.execution || finalizedRequest.execution;
    const voucherCode = await recoverVoucherCode({
      booking,
      execution: settledExecution,
      now
    });
    await deliverApprovalNotification({
      requestId: String(requestId),
      booking,
      newCreditCents,
      restorationCents:
        Number(settledExecution?.restoration?.restoredCents) || restorationCents,
      voucherCode,
      execution: settledExecution,
      now
    });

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
    if (error && error.code === 'FENCE_LOST') {
      return { ok: false, code: 'FENCE_LOST', status: 'processing' };
    }
    throw error;
  }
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
  denyReservationCreditRequest,
  MIN_CREDIT_AMOUNT_CENTS,
  WINTER_CHOICE_MIN_CREDIT_AMOUNT_CENTS,
  minimumCreditAmountCentsForRequest
};
