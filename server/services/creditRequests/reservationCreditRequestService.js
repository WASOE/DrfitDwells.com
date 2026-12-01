'use strict';

const Booking = require('../../models/Booking');
const ReservationCreditRequest = require('../../models/ReservationCreditRequest');
const { appendAuditEvent } = require('../auditWriter');
const featureFlags = require('../../utils/featureFlags');
const {
  evaluateEligibility,
  toGuestEligibilityView
} = require('./reservationCreditEligibilityService');

const { OPEN_STATUSES } = require('../../models/ReservationCreditRequest');

const DEFAULT_PROCESSING_LEASE_MS = 15 * 60 * 1000;
const AUDIT_ENTITY = 'reservationCreditRequest';

class ReservationCreditRequestError extends Error {
  constructor(code, message, details = null) {
    super(message);
    this.name = 'ReservationCreditRequestError';
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

function isOpenStatus(status) {
  return OPEN_STATUSES.includes(status);
}

async function findOpenRequest(bookingId) {
  return ReservationCreditRequest.findOne({ bookingId, status: { $in: OPEN_STATUSES } });
}

async function findLatestRequest(bookingId) {
  return ReservationCreditRequest.findOne({ bookingId }).sort({ requestedAt: -1 });
}

/**
 * Durable audit with atomic rollback protection.
 *
 * After a state transition is applied via findOneAndUpdate, this function writes
 * the audit event. If the audit write fails, it reverts the request to its
 * original state using the exact (status, processingFence) filter — a concurrent
 * writer that bumped the fence cannot be reverted. If a revert succeeds, the
 * caller sees AUDIT_WRITE_FAILED and the request is back to the original state.
 * If a concurrent mutation advanced past us, the revert silently fails (request
 * already carries a later state) and AUDIT_WRITE_FAILED surfaces without
 * corrupting data.
 *
 * The dedupeKey on the audit event provides idempotent recovery: if a writer
 * crashes after the transition but before the revert, a recovery worker finds
 * the audit event already exists (dedupeKey collision → MongoDB 11000) and
 * knows the transition is accounted for.
 */
async function writeAuditDurable({ request, action, originalStatus, newFence, beforeSnapshot, afterSnapshot, metadata, reason, actorType = 'system', actorId = null, actorRole = 'guest', now = new Date() }) {
  const dedupeKey = `reservation-credit-request:${String(request._id)}:${action}`;
  try {
    await appendAuditEvent({
      happenedAt: now,
      actorType,
      actorId,
      actorRole,
      entityType: AUDIT_ENTITY,
      entityId: String(request._id),
      action,
      beforeSnapshot: beforeSnapshot || null,
      afterSnapshot: afterSnapshot || null,
      metadata: metadata || {},
      dedupeKey,
      reason: reason || null
    });
  } catch (auditError) {
    const revertFilter = { _id: request._id, status: request.status, processingFence: newFence };
    const revertResult = await ReservationCreditRequest.findOneAndUpdate(
      revertFilter,
      { $set: { status: originalStatus } },
      { new: true }
    );
    if (revertResult) {
      throw new ReservationCreditRequestError(
        'AUDIT_WRITE_FAILED',
        `Audit write failed for ${action} on request ${request._id}; transition reverted to ${originalStatus}`,
        { auditError: auditError?.message || String(auditError) }
      );
    }
    throw new ReservationCreditRequestError(
      'AUDIT_WRITE_FAILED',
      `Audit write failed for ${action} on request ${request._id}; could not revert (concurrent mutation)`,
      { auditError: auditError?.message || String(auditError) }
    );
  }
}

async function getStateForBooking(booking, { now = new Date() } = {}) {
  const [openRequest, latest] = await Promise.all([
    findOpenRequest(booking._id),
    findLatestRequest(booking._id)
  ]);
  const eligibility = await evaluateEligibility({
    booking,
    existingOpenRequest: openRequest || null,
    ownRequestId: openRequest ? openRequest._id : null,
    now
  });
  return {
    request: openRequest || latest || null,
    openRequest: openRequest || null,
    eligibility,
    view: toGuestEligibilityView(eligibility)
  };
}

async function createRequest({
  booking,
  tokenId = null,
  reasonCode = null,
  reasonNote = null,
  actorContext = {},
  now = new Date()
} = {}) {
  if (!featureFlags.isReservationCreditRequestsEnabled()) {
    return { ok: false, code: 'CREDIT_REQUESTS_DISABLED' };
  }
  if (!booking || !booking._id) {
    return { ok: false, code: 'RESERVATION_NOT_FOUND' };
  }

  const existingOpen = await findOpenRequest(booking._id);
  if (existingOpen) {
    return { ok: true, request: existingOpen, duplicate: true };
  }

  const eligibility = await evaluateEligibility({ booking, now });
  if (!eligibility.eligible) {
    return {
      ok: false,
      code: 'NOT_ELIGIBLE',
      reasons: eligibility.blockingReasons,
      eligibility
    };
  }

  let request;
  try {
    request = await ReservationCreditRequest.create({
      bookingId: booking._id,
      destinationKey: eligibility.destinationKey || null,
      guestEmailNormalized: booking.guestInfo?.email
        ? String(booking.guestInfo.email).trim().toLowerCase()
        : null,
      status: 'pending',
      reasonCode: reasonCode || null,
      reasonNote: reasonNote || null,
      eligibilitySnapshot: {
        eligible: eligibility.eligible,
        destinationKey: eligibility.destinationKey,
        technical: eligibility.technical,
        commercial: {
          ok: eligibility.commercial.ok,
          policy: eligibility.commercial.policy,
          policyRef: eligibility.commercial.policyRef || null,
          reasons: eligibility.commercial.reasons
        },
        operational: eligibility.operational,
        financial: eligibility.financial,
        evaluatedAt: now
      },
      requestedAt: now,
      openSlot: String(booking._id),
      processingFence: 0
    });
  } catch (error) {
    if (error && error.code === 11000) {
      const raced = await findOpenRequest(booking._id);
      if (raced) return { ok: true, request: raced, duplicate: true };
    }
    throw error;
  }

  await writeAuditDurable({
    request,
    action: 'reservation_credit_request.create',
    originalStatus: null,
    newFence: 0,
    beforeSnapshot: null,
    afterSnapshot: { status: 'pending', bookingId: String(booking._id) },
    metadata: {
      source: 'public_credit_request',
      tokenId: tokenId ? String(tokenId) : null,
      destinationKey: request.destinationKey,
      reasonCode: request.reasonCode,
      requestActor: actorContext.actor || 'guest'
    },
    reason: 'guest_reservation_credit_request',
    now
  });

  return { ok: true, request, duplicate: false };
}

async function withdrawRequest({
  requestId,
  bookingId = null,
  actorContext = {},
  now = new Date()
} = {}) {
  const filter = { _id: requestId, status: 'pending' };
  if (bookingId) filter.bookingId = bookingId;
  const updated = await ReservationCreditRequest.findOneAndUpdate(
    filter,
    { $set: { status: 'withdrawn', withdrawnAt: now, openSlot: null } },
    { new: true }
  );
  if (!updated) {
    const current = await ReservationCreditRequest.findById(requestId).lean();
    if (!current) return { ok: false, code: 'REQUEST_NOT_FOUND' };
    return {
      ok: false,
      code: 'WITHDRAWAL_NOT_ALLOWED',
      status: current.status,
      reasons: ['WITHDRAWAL_ONLY_BEFORE_PROCESSING']
    };
  }

  await writeAuditDurable({
    request: updated,
    action: 'reservation_credit_request.withdraw',
    originalStatus: 'pending',
    newFence: updated.processingFence,
    beforeSnapshot: { status: 'pending' },
    afterSnapshot: { status: 'withdrawn' },
    metadata: { source: 'public_credit_request', requestActor: actorContext.actor || 'guest' },
    reason: 'guest_withdrawal',
    now
  });

  return { ok: true, request: updated };
}

/**
 * Atomically claim a pending request for processing (approval begins) with a
 * durable execution identity and a fresh fencing token. No financial execution.
 */
async function claimForProcessing({
  requestId,
  owner = 'ops',
  now = new Date(),
  leaseMs = DEFAULT_PROCESSING_LEASE_MS
} = {}) {
  const executionId = ReservationCreditRequest.generateExecutionId(requestId);
  const leaseExpiresAt = new Date(now.getTime() + Math.max(1, leaseMs));
  const claimed = await ReservationCreditRequest.findOneAndUpdate(
    { _id: requestId, status: 'pending' },
    {
      $set: {
        status: 'processing',
        processingClaimedAt: now,
        processingOwner: owner,
        processingLeaseExpiresAt: leaseExpiresAt,
        executionId
      },
      $inc: { processingFence: 1 }
    },
    { new: true }
  );
  if (!claimed) {
    const current = await ReservationCreditRequest.findById(requestId).lean();
    return {
      ok: false,
      code: current ? 'CLAIM_CONFLICT' : 'REQUEST_NOT_FOUND',
      status: current ? current.status : null
    };
  }

  await writeAuditDurable({
    request: claimed,
    action: 'reservation_credit_request.claim',
    originalStatus: 'pending',
    newFence: claimed.processingFence,
    beforeSnapshot: { status: 'pending' },
    afterSnapshot: { status: 'processing', executionId, fence: claimed.processingFence },
    metadata: { owner, leaseExpiresAt },
    actorType: 'user',
    actorId: owner,
    actorRole: 'admin',
    now
  });

  return { ok: true, request: claimed, executionId, fence: claimed.processingFence };
}

/**
 * Atomically recover expired processing leases. Preserves the single execution
 * identity and increments the fencing token so stale workers can no longer
 * finalize. Returns the recovered requests with their new fences.
 */
async function recoverExpiredProcessing({
  requestId = null,
  owner = 'recovery',
  now = new Date(),
  leaseMs = DEFAULT_PROCESSING_LEASE_MS
} = {}) {
  const leaseExpiresAt = new Date(now.getTime() + Math.max(1, leaseMs));
  const filter = {
    status: 'processing',
    processingLeaseExpiresAt: { $lt: now }
  };
  if (requestId) filter._id = requestId;

  const candidates = await ReservationCreditRequest.find(filter).select('_id').lean();
  const recovered = [];
  for (const candidate of candidates) {
    // Works within each document: we first get it, detect the expired lease, update it.
    const doc = await ReservationCreditRequest.findById(candidate._id);
    if (!doc || doc.status !== 'processing' || (doc.processingLeaseExpiresAt?.getTime() || 0) >= now.getTime()) continue;
    const originalStatus = 'processing';
    const updated = await ReservationCreditRequest.findOneAndUpdate(
      { _id: candidate._id, status: 'processing', processingLeaseExpiresAt: { $lt: now } },
      {
        $set: {
          processingClaimedAt: now,
          processingOwner: owner,
          processingLeaseExpiresAt: leaseExpiresAt,
          executionId: ReservationCreditRequest.generateExecutionId(candidate._id)
        },
        $inc: { processingFence: 1 }
      },
      { new: true }
    );
    if (updated) {
      await writeAuditDurable({
        request: updated,
        action: 'reservation_credit_request.recover',
        originalStatus,
        newFence: updated.processingFence,
        beforeSnapshot: { status: 'processing' },
        afterSnapshot: { status: 'processing', fence: updated.processingFence },
        metadata: { owner, priorLeaseExpired: true },
        actorType: 'system',
        actorId: 'recovery',
        actorRole: 'admin',
        now
      });
      recovered.push({ requestId: String(updated._id), fence: updated.processingFence });
    }
  }
  return recovered;
}

/**
 * Resume a needs_review request for another processing attempt, keeping its
 * duplicate-prevention slot and incrementing the fence.
 */
async function resumeFromNeedsReview({
  requestId,
  owner = 'ops',
  now = new Date(),
  leaseMs = DEFAULT_PROCESSING_LEASE_MS
} = {}) {
  const leaseExpiresAt = new Date(now.getTime() + Math.max(1, leaseMs));
  const resumed = await ReservationCreditRequest.findOneAndUpdate(
    { _id: requestId, status: 'needs_review' },
    {
      $set: {
        status: 'processing',
        processingClaimedAt: now,
        processingOwner: owner,
        processingLeaseExpiresAt: leaseExpiresAt,
        executionId: ReservationCreditRequest.generateExecutionId(requestId)
      },
      $inc: { processingFence: 1 }
    },
    { new: true }
  );
  if (!resumed) {
    const current = await ReservationCreditRequest.findById(requestId).lean();
    return {
      ok: false,
      code: current ? 'RESUME_NOT_ALLOWED' : 'REQUEST_NOT_FOUND',
      status: current ? current.status : null
    };
  }

  await writeAuditDurable({
    request: resumed,
    action: 'reservation_credit_request.resume',
    originalStatus: 'needs_review',
    newFence: resumed.processingFence,
    beforeSnapshot: { status: 'needs_review' },
    afterSnapshot: { status: 'processing', fence: resumed.processingFence },
    metadata: { owner },
    actorType: 'user',
    actorId: owner,
    actorRole: 'admin',
    now
  });

  return { ok: true, request: resumed, fence: resumed.processingFence };
}

async function denyPending({ requestId, decidedByActorId = null, decisionReason = null, now = new Date() } = {}) {
  const denied = await ReservationCreditRequest.findOneAndUpdate(
    { _id: requestId, status: 'pending' },
    { $set: { status: 'denied', decidedAt: now, decidedByActorId, decisionReason, openSlot: null } },
    { new: true }
  );
  if (!denied) {
    const current = await ReservationCreditRequest.findById(requestId).lean();
    return {
      ok: false,
      code: current ? 'DENIAL_NOT_ALLOWED' : 'REQUEST_NOT_FOUND',
      status: current ? current.status : null
    };
  }

  await writeAuditDurable({
    request: denied,
    action: 'reservation_credit_request.deny',
    originalStatus: 'pending',
    newFence: denied.processingFence,
    beforeSnapshot: { status: 'pending' },
    afterSnapshot: { status: 'denied' },
    metadata: { decidedByActorId },
    reason: decisionReason,
    actorType: 'user',
    actorId: decidedByActorId,
    actorRole: 'admin',
    now
  });

  return { ok: true, request: denied };
}

/**
 * Finalize a claimed (processing) request. Requires the caller's fencing token
 * to match, so a stale worker whose lease was recovered cannot finalize.
 */
async function finalizeProcessing({
  requestId,
  outcome,
  expectedFence,
  execution = null,
  decidedByActorId = null,
  decisionReason = null,
  now = new Date()
} = {}) {
  if (!['approved', 'denied', 'needs_review'].includes(outcome)) {
    throw new ReservationCreditRequestError('INVALID_OUTCOME', `Unsupported finalize outcome: ${outcome}`);
  }
  if (!Number.isInteger(Number(expectedFence))) {
    throw new ReservationCreditRequestError('INVALID_FENCE', 'expectedFence is required to finalize');
  }
  const set = {
    status: outcome,
    decidedAt: now,
    decidedByActorId,
    decisionReason,
    processingLeaseExpiresAt: null
  };
  if (outcome !== 'needs_review') {
    set.openSlot = null;
  }
  if (execution != null) set.execution = execution;

  const updated = await ReservationCreditRequest.findOneAndUpdate(
    { _id: requestId, status: 'processing', processingFence: Number(expectedFence) },
    { $set: set },
    { new: true }
  );
  if (!updated) {
    const current = await ReservationCreditRequest.findById(requestId).lean();
    return {
      ok: false,
      code: current ? 'STALE_OR_INVALID_FENCE' : 'REQUEST_NOT_FOUND',
      status: current ? current.status : null,
      fence: current ? current.processingFence : null
    };
  }

  await writeAuditDurable({
    request: updated,
    action: `reservation_credit_request.finalize_${outcome}`,
    originalStatus: 'processing',
    newFence: updated.processingFence,
    beforeSnapshot: { status: 'processing' },
    afterSnapshot: { status: outcome, execution },
    metadata: { execution: execution || null, fence: updated.processingFence },
    reason: decisionReason,
    actorType: 'user',
    actorId: decidedByActorId,
    actorRole: 'admin',
    now
  });

  return { ok: true, request: updated };
}

async function revalidateForApproval({ requestId, now = new Date() } = {}) {
  const request = await ReservationCreditRequest.findById(requestId).lean();
  if (!request) return { ok: false, code: 'REQUEST_NOT_FOUND' };
  const booking = await Booking.findById(request.bookingId);
  if (!booking) return { ok: false, code: 'RESERVATION_NOT_FOUND' };
  const eligibility = await evaluateEligibility({
    booking,
    existingOpenRequest: request,
    ownRequestId: request._id,
    now
  });
  return { ok: eligibility.eligible, eligibility, booking, request };
}

async function listStaleProcessing({ now = new Date() } = {}) {
  return ReservationCreditRequest.find({
    status: 'processing',
    processingLeaseExpiresAt: { $lt: now }
  }).lean();
}

module.exports = {
  ReservationCreditRequestError,
  DEFAULT_PROCESSING_LEASE_MS,
  isOpenStatus,
  findOpenRequest,
  findLatestRequest,
  getStateForBooking,
  createRequest,
  withdrawRequest,
  claimForProcessing,
  recoverExpiredProcessing,
  resumeFromNeedsReview,
  denyPending,
  finalizeProcessing,
  revalidateForApproval,
  listStaleProcessing
};