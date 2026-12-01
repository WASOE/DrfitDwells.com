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
    this.details = details;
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
 * Guest/state view for a booking: current request + guest-safe eligibility.
 */
async function getStateForBooking(booking, { now = new Date() } = {}) {
  const [openRequest, latest] = await Promise.all([
    findOpenRequest(booking._id),
    findLatestRequest(booking._id)
  ]);
  const eligibility = await evaluateEligibility({
    booking,
    existingOpenRequest: openRequest || null,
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
 * Create a pending credit request. Idempotent: an existing open request is
 * returned instead of creating a duplicate. Never cancels or mutates the
 * reservation or its payment obligations.
 */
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
      openSlot: String(booking._id)
    });
  } catch (error) {
    if (error && error.code === 11000) {
      const raced = await findOpenRequest(booking._id);
      if (raced) return { ok: true, request: raced, duplicate: true };
    }
    throw error;
  }

  await appendAuditEvent({
    actorType: 'system',
    actorRole: 'guest',
    entityType: AUDIT_ENTITY,
    entityId: request._id,
    action: 'reservation_credit_request.create',
    afterSnapshot: { status: request.status, bookingId: String(booking._id) },
    metadata: {
      source: 'public_credit_request',
      tokenId: tokenId ? String(tokenId) : null,
      destinationKey: request.destinationKey,
      reasonCode: request.reasonCode,
      requestActor: actorContext.actor || 'guest'
    },
    reason: 'guest_reservation_credit_request'
  });

  return { ok: true, request, duplicate: false };
}

/**
 * Withdraw a pending request. Permitted only before processing begins.
 */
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

  await appendAuditEvent({
    actorType: 'system',
    actorRole: 'guest',
    entityType: AUDIT_ENTITY,
    entityId: updated._id,
    action: 'reservation_credit_request.withdraw',
    beforeSnapshot: { status: 'pending' },
    afterSnapshot: { status: 'withdrawn' },
    metadata: { source: 'public_credit_request', requestActor: actorContext.actor || 'guest' },
    reason: 'guest_withdrawal'
  });

  return { ok: true, request: updated };
}

/**
 * Atomically claim a pending request for processing (approval begins).
 * Durable execution identity is assigned exactly once. No financial execution
 * occurs here (Batch 3).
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
      }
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

  await appendAuditEvent({
    actorType: 'user',
    actorId: owner,
    entityType: AUDIT_ENTITY,
    entityId: claimed._id,
    action: 'reservation_credit_request.claim',
    beforeSnapshot: { status: 'pending' },
    afterSnapshot: { status: 'processing', executionId },
    metadata: { owner, leaseExpiresAt }
  });

  return { ok: true, request: claimed, executionId };
}

/**
 * Deny a pending request (denial permitted only before processing begins).
 */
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
  await appendAuditEvent({
    actorType: 'user',
    actorId: decidedByActorId,
    entityType: AUDIT_ENTITY,
    entityId: denied._id,
    action: 'reservation_credit_request.deny',
    beforeSnapshot: { status: 'pending' },
    afterSnapshot: { status: 'denied' },
    reason: decisionReason
  });
  return { ok: true, request: denied };
}

/**
 * Finalize a claimed (processing) request. `execution` carries Batch 3 financial
 * references. Only approved/denied release the open slot; needs_review keeps it.
 */
async function finalizeProcessing({
  requestId,
  outcome,
  execution = null,
  decidedByActorId = null,
  decisionReason = null,
  now = new Date()
} = {}) {
  if (!['approved', 'denied', 'needs_review'].includes(outcome)) {
    throw new ReservationCreditRequestError('INVALID_OUTCOME', `Unsupported finalize outcome: ${outcome}`);
  }
  const set = {
    status: outcome,
    decidedAt: now,
    decidedByActorId,
    decisionReason
  };
  if (outcome === 'needs_review') {
    set.processingLeaseExpiresAt = null;
  } else {
    set.openSlot = null;
    set.processingLeaseExpiresAt = null;
  }
  if (execution != null) set.execution = execution;

  const updated = await ReservationCreditRequest.findOneAndUpdate(
    { _id: requestId, status: 'processing' },
    { $set: set },
    { new: true }
  );
  if (!updated) {
    const current = await ReservationCreditRequest.findById(requestId).lean();
    return {
      ok: false,
      code: current ? 'FINALIZE_NOT_ALLOWED' : 'REQUEST_NOT_FOUND',
      status: current ? current.status : null
    };
  }
  await appendAuditEvent({
    actorType: 'user',
    actorId: decidedByActorId,
    entityType: AUDIT_ENTITY,
    entityId: updated._id,
    action: `reservation_credit_request.finalize_${outcome}`,
    beforeSnapshot: { status: 'processing' },
    afterSnapshot: { status: outcome },
    metadata: { execution: execution || null },
    reason: decisionReason
  });
  return { ok: true, request: updated };
}

/**
 * Recovery contract: list processing requests whose lease has expired.
 */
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
  denyPending,
  finalizeProcessing,
  listStaleProcessing
};
