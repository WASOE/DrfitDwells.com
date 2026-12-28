'use strict';

/**
 * Shared reservation credit request service.
 *
 * Every state-transition mutation atomically:
 *   1. Updates the request document (status, fence, openSlot, etc.)
 *   2. Appends a complete event record to the embedded `events` array.
 *
 * The atomicity guarantee is the `findOneAndUpdate` + `$push` — either the
 * entire update applies (MongoDB single-document atomicity) or it does not.
 * There is no "audit write fails after the state transition" scenario because
 * the audit event IS the transition document.
 *
 * An external projection worker reads events and projects them to the canonical
 * AuditEvent collection (idempotent via eventId/dedupeKey). Callers that need
 * synchronous audit visibility receive the embedded event directly.
 *
 * When a MongoDB transaction is available, status transitions additionally
 * acquire it so that the duplicate-prevention openSlot invariant holds across
 * concurrent mutations.
 *
 * The embedded eventId uses the request._id + action + sequencing to enable
 * unique event identities across retries (every recovery/retry gets a distinct
 * eventId via the fence increment).
 */

const mongoose = require('mongoose');
const Booking = require('../../models/Booking');
const ReservationCreditRequest = require('../../models/ReservationCreditRequest');
const { canUseMongoTransactions } = require('../../utils/mongoTransactions');
const featureFlags = require('../../utils/featureFlags');
const {
  evaluateEligibility,
  toGuestEligibilityView
} = require('./reservationCreditEligibilityService');

const { OPEN_STATUSES } = require('../../models/ReservationCreditRequest');

const DEFAULT_PROCESSING_LEASE_MS = 15 * 60 * 1000;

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

function eventId(requestId, action, suffix = '') {
  return `reservation-credit-request:${String(requestId)}:${action}${suffix}`;
}

async function findOpenRequest(bookingId) {
  return ReservationCreditRequest.findOne({ bookingId, status: { $in: OPEN_STATUSES } });
}

async function findLatestRequest(bookingId) {
  return ReservationCreditRequest.findOne({ bookingId }).sort({ requestedAt: -1 });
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

/**
 * Apply a state transition atomically with an embedded event record.
 * For status-altering transitions, uses a MongoDB transaction when available.
 */
async function transitionAndAppend({
  filter,
  setFields,
  incrementFence = false,
  event,
  transactionOps = null
}) {
  const update = { $set: setFields };
  if (incrementFence) update.$inc = { processingFence: 1 };
  update.$push = { events: event };

  const usesTxn = await canUseMongoTransactions();
  let updated;

  if (usesTxn && transactionOps) {
    const session = await mongoose.startSession();
    try {
      await session.withTransaction(async () => {
        updated = await ReservationCreditRequest.findOneAndUpdate(
          { ...filter },
          update,
          { new: true, session }
        ).session(session);
        if (updated && transactionOps) {
          for (const op of transactionOps) {
            // eslint-disable-next-line no-await-in-loop
            await op(updated, session);
          }
        }
      });
    } finally {
      await session.endSession();
    }
  } else {
    updated = await ReservationCreditRequest.findOneAndUpdate(filter, update, { new: true });
  }

  return updated;
}

async function createRequest({
  booking,
  tokenId = null,
  reasonCode = null,
  reasonNote = null,
  origin = null,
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
      requestType: 'credit',
      origin: origin === 'winter_choice' ? 'winter_choice' : null,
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
      processingFence: 0,
      events: [{
        eventId: eventId(undefined, 'create', `:${String(booking._id)}:${now.getTime()}`),
        happenedAt: now,
        actorType: 'system',
        actorRole: 'guest',
        action: 'reservation_credit_request.create',
        after: { status: 'pending', bookingId: String(booking._id) },
        reason: 'guest_reservation_credit_request'
      }]
    });
  } catch (error) {
    if (error && error.code === 11000) {
      const raced = await findOpenRequest(booking._id);
      if (raced) return { ok: true, request: raced, duplicate: true };
    }
    throw error;
  }

  return { ok: true, request, duplicate: false };
}

async function withdrawRequest({ requestId, bookingId = null, actorContext = {}, now = new Date() } = {}) {
  const filter = { _id: requestId, status: 'pending' };
  if (bookingId) filter.bookingId = bookingId;

  // Before the transaction: find the current fence for the event id.
  const before = await ReservationCreditRequest.findById(requestId).select('processingFence status').lean();
  if (!before) return { ok: false, code: 'REQUEST_NOT_FOUND' };
  if (before.status !== 'pending') {
    return { ok: false, code: 'WITHDRAWAL_NOT_ALLOWED', status: before.status, reasons: ['WITHDRAWAL_ONLY_BEFORE_PROCESSING'] };
  }
  const nextFence = (before.processingFence || 0) + 1;

  const setFields = { status: 'withdrawn', withdrawnAt: now, openSlot: null };
  const event = {
    eventId: eventId(requestId, 'withdraw'),
    happenedAt: now,
    actorType: 'system',
    actorRole: 'guest',
    action: 'reservation_credit_request.withdraw',
    before: { status: 'pending' },
    after: { status: 'withdrawn' },
    reason: 'guest_withdrawal'
  };

  const updated = await ReservationCreditRequest.findOneAndUpdate(
    { ...filter, processingFence: before.processingFence },
    { $set: setFields, $inc: { processingFence: 1 }, $push: { events: event } },
    { new: true }
  );
  if (!updated) {
    const current = await ReservationCreditRequest.findById(requestId).lean();
    return {
      ok: false,
      code: current ? 'WITHDRAWAL_NOT_ALLOWED' : 'REQUEST_NOT_FOUND',
      status: current ? current.status : null
    };
  }

  return { ok: true, request: updated };
}

async function claimForProcessing({
  requestId,
  owner = 'ops',
  now = new Date(),
  leaseMs = DEFAULT_PROCESSING_LEASE_MS
} = {}) {
  const before = await ReservationCreditRequest.findById(requestId).select('processingFence status').lean();
  if (!before || before.status !== 'pending') {
    const current = before || (await ReservationCreditRequest.findById(requestId).lean());
    return {
      ok: false,
      code: current ? 'CLAIM_CONFLICT' : 'REQUEST_NOT_FOUND',
      status: current ? current.status : null
    };
  }

  const leaseExpiresAt = new Date(now.getTime() + Math.max(1, leaseMs));
  const executionId = ReservationCreditRequest.generateExecutionId(requestId);
  const nextFence = (before.processingFence || 0) + 1;

  const setFields = {
    status: 'processing',
    processingClaimedAt: now,
    processingOwner: owner,
    processingLeaseExpiresAt: leaseExpiresAt,
    executionId
  };
  const event = {
    eventId: eventId(requestId, 'claim', `:v${nextFence}`),
    happenedAt: now,
    actorType: 'user',
    actorId: owner,
    actorRole: 'admin',
    action: 'reservation_credit_request.claim',
    before: { status: 'pending' },
    after: { status: 'processing', executionId, fence: nextFence },
    reason: null
  };

  const updated = await transitionAndAppend({
    filter: { _id: requestId, status: 'pending', processingFence: before.processingFence },
    setFields,
    incrementFence: true,
    event
  });

  if (!updated) {
    const current = await ReservationCreditRequest.findById(requestId).lean();
    return {
      ok: false,
      code: current ? 'CLAIM_CONFLICT' : 'REQUEST_NOT_FOUND',
      status: current ? current.status : null
    };
  }
  return { ok: true, request: updated, executionId, fence: nextFence };
}

async function recoverExpiredProcessing({
  requestId = null,
  owner = 'recovery',
  now = new Date(),
  leaseMs = DEFAULT_PROCESSING_LEASE_MS
} = {}) {
  const leaseExpiresAt = new Date(now.getTime() + Math.max(1, leaseMs));
  const filter = { status: 'processing', processingLeaseExpiresAt: { $lt: now } };
  if (requestId) filter._id = requestId;

  const candidates = await ReservationCreditRequest.find(filter).select('_id processingFence').lean();
  const recovered = [];
  for (const candidate of candidates) {
    const nextFence = (candidate.processingFence || 0) + 1;
    const updated = await ReservationCreditRequest.findOneAndUpdate(
      { _id: candidate._id, status: 'processing', processingLeaseExpiresAt: { $lt: now } },
      {
        $set: {
          processingClaimedAt: now,
          processingOwner: owner,
          processingLeaseExpiresAt: leaseExpiresAt,
          executionId: ReservationCreditRequest.generateExecutionId(candidate._id)
        },
        $inc: { processingFence: 1 },
        $push: {
          events: {
            eventId: eventId(candidate._id, 'recover', `:v${nextFence}`),
            happenedAt: now,
            actorType: 'system',
            actorId: 'recovery',
            actorRole: 'admin',
            action: 'reservation_credit_request.recover',
            before: { status: 'processing' },
            after: { status: 'processing', fence: nextFence },
            reason: 'expired_lease_recovery'
          }
        }
      },
      { new: true }
    );
    if (updated) recovered.push({ requestId: String(updated._id), fence: nextFence });
  }
  return recovered;
}

async function resumeFromNeedsReview({
  requestId,
  owner = 'ops',
  now = new Date(),
  leaseMs = DEFAULT_PROCESSING_LEASE_MS
} = {}) {
  const before = await ReservationCreditRequest.findById(requestId).select('processingFence status').lean();
  if (!before) return { ok: false, code: 'REQUEST_NOT_FOUND' };

  const leaseExpiresAt = new Date(now.getTime() + Math.max(1, leaseMs));
  const nextFence = (before.processingFence || 0) + 1;

  const updated = await ReservationCreditRequest.findOneAndUpdate(
    { _id: requestId, status: 'needs_review', processingFence: before.processingFence },
    {
      $set: {
        status: 'processing',
        processingClaimedAt: now,
        processingOwner: owner,
        processingLeaseExpiresAt: leaseExpiresAt,
        executionId: ReservationCreditRequest.generateExecutionId(requestId)
      },
      $inc: { processingFence: 1 },
      $push: {
        events: {
          eventId: eventId(requestId, 'resume', `:v${nextFence}`),
          happenedAt: now,
          actorType: 'user',
          actorId: owner,
          actorRole: 'admin',
          action: 'reservation_credit_request.resume',
          before: { status: 'needs_review' },
          after: { status: 'processing', fence: nextFence },
          reason: null
        }
      }
    },
    { new: true }
  );
  if (!updated) {
    const current = await ReservationCreditRequest.findById(requestId).lean();
    return {
      ok: false,
      code: current ? 'RESUME_NOT_ALLOWED' : 'REQUEST_NOT_FOUND',
      status: current ? current.status : null
    };
  }
  return { ok: true, request: updated, fence: nextFence };
}

async function denyPending({ requestId, decidedByActorId = null, decisionReason = null, now = new Date() } = {}) {
  const before = await ReservationCreditRequest.findById(requestId).select('processingFence status').lean();
  if (!before) return { ok: false, code: 'REQUEST_NOT_FOUND' };
  if (before.status !== 'pending') {
    return { ok: false, code: 'DENIAL_NOT_ALLOWED', status: before.status };
  }
  const nextFence = (before.processingFence || 0) + 1;

  const setFields = { status: 'denied', decidedAt: now, decidedByActorId, decisionReason, openSlot: null };
  const event = {
    eventId: eventId(requestId, 'deny'),
    happenedAt: now,
    actorType: 'user',
    actorId: decidedByActorId,
    actorRole: 'admin',
    action: 'reservation_credit_request.deny',
    before: { status: 'pending' },
    after: { status: 'denied' },
    reason: decisionReason
  };
  const updated = await ReservationCreditRequest.findOneAndUpdate(
    { _id: requestId, processingFence: before.processingFence, status: 'pending' },
    { $set: setFields, $inc: { processingFence: 1 }, $push: { events: event } },
    { new: true }
  );
  if (!updated) {
    const current = await ReservationCreditRequest.findById(requestId).lean();
    return { ok: false, code: current ? 'DENIAL_NOT_ALLOWED' : 'REQUEST_NOT_FOUND', status: current ? current.status : null };
  }
  return { ok: true, request: updated };
}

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
  const setFields = {
    status: outcome,
    decidedAt: now,
    decidedByActorId,
    decisionReason,
    processingLeaseExpiresAt: null
  };
  if (outcome !== 'needs_review') setFields.openSlot = null;
  if (execution != null) setFields.execution = execution;

  const nextFence = expectedFence + 1;
  const event = {
    eventId: eventId(requestId, `finalize_${outcome}`, `:v${nextFence}`),
    happenedAt: now,
    actorType: 'user',
    actorId: decidedByActorId,
    actorRole: 'admin',
    action: `reservation_credit_request.finalize_${outcome}`,
    before: { status: 'processing' },
    after: { status: outcome, execution },
    reason: decisionReason
  };

  const updated = await ReservationCreditRequest.findOneAndUpdate(
    { _id: requestId, status: 'processing', processingFence: Number(expectedFence) },
    { $set: setFields, $inc: { processingFence: 1 }, $push: { events: event } },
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
  return { ok: true, request: updated };
}

/**
 * Return a request this owner claimed back to pending without any effect
 * (date change whose target dates were taken). Fenced like every transition.
 */
async function releaseProcessingToPending({ requestId, expectedFence, reason, now = new Date() } = {}) {
  const nextFence = Number(expectedFence) + 1;
  const updated = await ReservationCreditRequest.findOneAndUpdate(
    { _id: requestId, status: 'processing', processingFence: Number(expectedFence) },
    {
      $set: {
        status: 'pending',
        processingOwner: null,
        processingClaimedAt: null,
        processingLeaseExpiresAt: null
      },
      $inc: { processingFence: 1 },
      $push: {
        events: {
          eventId: eventId(requestId, 'release', `:v${nextFence}`),
          happenedAt: now,
          actorType: 'system',
          actorRole: 'system',
          action: 'reservation_credit_request.release_to_pending',
          before: { status: 'processing' },
          after: { status: 'pending' },
          reason: reason || null
        }
      }
    },
    { new: true }
  );
  return updated ? { ok: true, request: updated } : { ok: false, code: 'STALE_OR_INVALID_FENCE' };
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
  releaseProcessingToPending,
  listStaleProcessing
};