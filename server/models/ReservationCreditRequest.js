'use strict';

const mongoose = require('mongoose');

/**
 * ReservationCreditRequest — generic, destination-agnostic request to convert a
 * reservation into stay credit.
 *
 * This is a REQUEST record only. A pending/processing request never cancels the
 * reservation, releases inventory or changes payment obligations. Financial and
 * cancellation execution belong to a later batch and must reuse the canonical
 * settlement engine.
 *
 * `destinationKey` is stored as a canonical destination identity string (e.g.
 * "cabin", "valley") but is intentionally NOT enum-restricted so new
 * destinations need no schema redesign.
 */

const RESERVATION_CREDIT_REQUEST_STATUSES = Object.freeze([
  'pending',
  'processing',
  'approved',
  'denied',
  'withdrawn',
  'expired',
  'needs_review'
]);

const RESERVATION_REQUEST_TYPES = Object.freeze(['credit', 'date_change']);

/** Statuses that hold the single "open" slot for a booking (duplicate prevention). */
const OPEN_STATUSES = Object.freeze(['pending', 'processing', 'needs_review']);

const schema = new mongoose.Schema(
  {
    bookingId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Booking',
      required: true,
      index: true
    },
    /** Canonical destination identity derived from the booking entity (not an enum). */
    destinationKey: { type: String, trim: true, default: null, index: true },
    guestEmailNormalized: {
      type: String,
      trim: true,
      lowercase: true,
      default: null,
      index: true
    },
    status: {
      type: String,
      enum: RESERVATION_CREDIT_REQUEST_STATUSES,
      required: true,
      default: 'pending',
      index: true
    },
    /**
     * 'credit' converts the stay into credit (existing flow). 'date_change'
     * moves the same booking to other dates of the same accommodation after
     * OPS approval. Both share the single open slot per booking.
     */
    requestType: {
      type: String,
      enum: RESERVATION_REQUEST_TYPES,
      default: 'credit',
      index: true
    },
    /** 'winter_choice' when created from the Valley winter booking-choice page. */
    origin: { type: String, trim: true, default: null },
    /** Guest decision email for a date change: one send per request ({ status, at }). */
    decisionNotification: { type: mongoose.Schema.Types.Mixed, default: null },
    /** date_change only: requested Sofia stay, same number of nights. */
    requestedCheckIn: { type: Date, default: null },
    requestedCheckOut: { type: Date, default: null },
    /** Extensible reason (never mandatory for the guest). */
    reasonCode: { type: String, trim: true, default: null },
    reasonNote: { type: String, trim: true, maxlength: 2000, default: null },

    /** Structured eligibility frozen at request time (evidence). */
    eligibilitySnapshot: { type: mongoose.Schema.Types.Mixed, default: null },

    requestedAt: { type: Date, required: true, default: Date.now },
    withdrawnAt: { type: Date, default: null },
    decidedAt: { type: Date, default: null },
    decidedByActorId: { type: String, trim: true, default: null },
    decisionReason: { type: String, trim: true, maxlength: 2000, default: null },

    /** Durable execution identity / lease for atomic approval (Batch 3 executes). */
    executionId: { type: String, trim: true, default: null },
    processingClaimedAt: { type: Date, default: null },
    processingOwner: { type: String, trim: true, default: null },
    processingLeaseExpiresAt: { type: Date, default: null, index: true },
    /** Monotonic fencing token; incremented on every claim/recovery. Stale workers are rejected. */
    processingFence: { type: Number, default: 0, min: 0 },

    /**
     * Embedded durable event log. Each transition atomically appends its
     * complete audit evidence to this array within the same updateOne.
     * Events are never mutated. The idempotent eventId (dedupeKey) prevents
     * duplicate projection. An external audit writer consumes + projects
     * events with dedupeKey to the canonical AuditEvent collection.
     */
    events: {
      type: [
        {
          eventId: { type: String, required: true },
          happenedAt: { type: Date, required: true },
          actorType: { type: String, required: true },
          actorId: { type: String, default: null },
          actorRole: { type: String, default: null },
          action: { type: String, required: true },
          before: { type: mongoose.Schema.Types.Mixed, default: null },
          after: { type: mongoose.Schema.Types.Mixed, default: null },
          reason: { type: String, default: null }
        }
      ],
      default: []
    },

    /** Financial execution references persisted by Batch 3 (null in Batch 2). */
    execution: { type: mongoose.Schema.Types.Mixed, default: null },

    /** Audit projection idempotency: embedded event ids already written to AuditEvent. */
    projectedEventIds: { type: [String], default: [] },

    /**
     * Open-slot sentinel: equals the bookingId string while status is open
     * (pending/processing/needs_review), and is removed when closed. A unique
     * partial index enforces at most one open request per booking.
     */
    openSlot: { type: String, trim: true, default: null },

    schemaVersion: { type: Number, default: 1 }
  },
  { timestamps: true }
);

schema.index({ bookingId: 1, requestedAt: -1 });
schema.index({ status: 1, requestedAt: 1 });
schema.index(
  { openSlot: 1 },
  {
    unique: true,
    partialFilterExpression: { openSlot: { $type: 'string' } },
    name: 'reservation_credit_request_open_slot_unique'
  }
);
schema.index(
  { executionId: 1 },
  {
    unique: true,
    partialFilterExpression: { executionId: { $type: 'string' } },
    name: 'reservation_credit_request_execution_id_unique'
  }
);

schema.statics.generateExecutionId = function generateExecutionId(requestId) {
  return `reservation-credit:execute:${String(requestId)}`;
};

module.exports = mongoose.model('ReservationCreditRequest', schema);
module.exports.RESERVATION_CREDIT_REQUEST_STATUSES = RESERVATION_CREDIT_REQUEST_STATUSES;
module.exports.OPEN_STATUSES = OPEN_STATUSES;
module.exports.RESERVATION_REQUEST_TYPES = RESERVATION_REQUEST_TYPES;
