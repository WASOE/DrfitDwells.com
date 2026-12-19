'use strict';

/**
 * CheckoutResourceAttempt — same-checkout resource-bundle orchestration fence.
 *
 * Coordination authority only (partial unique live fence per checkoutId).
 * Does NOT replace accommodation night claims or facility lane uniqueness.
 */
const mongoose = require('mongoose');

const ATTEMPT_STATUSES = Object.freeze(['open', 'released', 'failed', 'expired']);

const AUTHORITATIVE_LIVE_INDEX_SPEC = Object.freeze({
  keys: Object.freeze({ checkoutId: 1 }),
  options: Object.freeze({
    unique: true,
    partialFilterExpression: Object.freeze({ isLive: true }),
    name: 'checkoutResourceAttempt_checkoutId_live_unique'
  }),
  note: 'Live fence exclusivity; tests must createIndex explicitly; autoIndex false'
});

// B2 — cross-checkout commercial-stay live claim. Two public direct checkouts
// for the same guest/entity/dates can hold at most one live commercial-stay
// claim, even with different checkoutIds. The authoritative preparation fence
// also carries `commercialStayKey` while it is live; the durable claim document
// (namespaced checkoutId `commercial:<checkoutId>`) carries it through the
// chargeable PaymentIntent lifecycle after the preparation fence is released.
const COMMERCIAL_STAY_LIVE_INDEX_SPEC = Object.freeze({
  keys: Object.freeze({ commercialStayKey: 1 }),
  options: Object.freeze({
    unique: true,
    partialFilterExpression: Object.freeze({
      isLive: true,
      commercialStayKey: { $type: 'string', $gt: '' }
    }),
    name: 'checkoutResourceAttempt_commercialStay_live_unique'
  }),
  note: 'Cross-checkout commercial-stay exclusivity; tests must createIndex explicitly'
});

const checkoutResourceAttemptSchema = new mongoose.Schema(
  {
    attemptId: {
      type: String,
      required: true,
      trim: true,
      immutable: true
    },
    checkoutId: {
      type: String,
      required: true,
      trim: true,
      immutable: true
    },
    quoteSnapshotHash: {
      type: String,
      required: true,
      trim: true,
      immutable: true,
      validate: {
        validator(v) {
          return typeof v === 'string' && v.trim().length > 0;
        },
        message: 'quoteSnapshotHash must be a non-empty string'
      }
    },
    generation: {
      type: Number,
      required: true,
      min: 1,
      immutable: true,
      validate: {
        validator(v) {
          return Number.isInteger(v) && v >= 1;
        },
        message: 'generation must be an integer >= 1'
      }
    },
    status: {
      type: String,
      enum: ATTEMPT_STATUSES,
      required: true,
      default: 'open'
    },
    /** True iff status === open. Partial unique index uses equality on this field. */
    isLive: {
      type: Boolean,
      required: true,
      default: true
    },
    /**
     * B2 — normalized commercial-stay coordination key (guest email + entity type/id
     * + Sofia date-only stay). Null for non-public-direct attempts (OPS/manual/group,
     * multi-unit quantity products). Partial unique live index enforces one live claim.
     */
    commercialStayKey: {
      type: String,
      trim: true,
      default: null
    },
    startedAt: {
      type: Date,
      required: true
    },
    bundleValidUntil: {
      type: Date,
      required: true,
      immutable: true
    },
    releasedAt: {
      type: Date,
      default: null
    },
    failureCode: {
      type: String,
      default: null,
      trim: true
    }
  },
  { timestamps: true }
);

checkoutResourceAttemptSchema.index({ attemptId: 1 }, { unique: true });
checkoutResourceAttemptSchema.index({ checkoutId: 1, generation: 1 }, { unique: true });
checkoutResourceAttemptSchema.index(
  AUTHORITATIVE_LIVE_INDEX_SPEC.keys,
  { ...AUTHORITATIVE_LIVE_INDEX_SPEC.options }
);
checkoutResourceAttemptSchema.index(
  COMMERCIAL_STAY_LIVE_INDEX_SPEC.keys,
  { ...COMMERCIAL_STAY_LIVE_INDEX_SPEC.options }
);
checkoutResourceAttemptSchema.index({ status: 1, bundleValidUntil: 1 });
checkoutResourceAttemptSchema.index({ checkoutId: 1, generation: -1 });

checkoutResourceAttemptSchema.set('autoIndex', false);

checkoutResourceAttemptSchema.pre('validate', function syncIsLive(next) {
  if (this.status === 'open') {
    this.isLive = true;
  } else if (
    this.status === 'released' ||
    this.status === 'failed' ||
    this.status === 'expired'
  ) {
    this.isLive = false;
  }
  next();
});

module.exports = mongoose.model('CheckoutResourceAttempt', checkoutResourceAttemptSchema);
module.exports.ATTEMPT_STATUSES = ATTEMPT_STATUSES;
module.exports.AUTHORITATIVE_LIVE_INDEX_SPEC = AUTHORITATIVE_LIVE_INDEX_SPEC;
module.exports.COMMERCIAL_STAY_LIVE_INDEX_SPEC = COMMERCIAL_STAY_LIVE_INDEX_SPEC;
