const mongoose = require('mongoose');
const { MIN_GIFT_VOUCHER_AMOUNT_CENTS } = require('../services/giftVouchers/giftVoucherConstants');
const { CARD_OCCASIONS, CARD_TEMPLATE_IDS, CARD_LOCALES, DELIVERY_OPTIONS, MESSAGE_MAX_LENGTH } = require('../services/giftVouchers/giftVoucherCustomizationConstants');
const { effectiveDeliveryOption, recipientEmailRequiredForOption } = require('../services/giftVouchers/giftVoucherDeliveryOption');

const VOUCHER_STATUSES = [
  'draft',
  'pending_payment',
  'active',
  'partially_redeemed',
  'redeemed',
  'expired',
  'voided',
  'refunded'
];

const DELIVERY_MODES = ['email', 'postal', 'manual'];

const ISSUANCE_SOURCES = ['purchase', 'cancellation_compensation', 'goodwill_ops'];

function isIntegerNumber(value) {
  return Number.isInteger(value);
}

function integerValidator(value) {
  if (value == null) return false;
  return isIntegerNumber(value);
}

const attributionSchema = new mongoose.Schema(
  {
    referralCode: { type: String, trim: true, lowercase: true, default: null },
    creatorPartnerId: { type: mongoose.Schema.Types.ObjectId, ref: 'CreatorPartner', default: null, index: true },
    landingPath: { type: String, trim: true, default: null },
    utmSource: { type: String, trim: true, default: null },
    utmMedium: { type: String, trim: true, default: null },
    utmCampaign: { type: String, trim: true, default: null },
    utmTerm: { type: String, trim: true, default: null },
    utmContent: { type: String, trim: true, default: null }
  },
  { _id: false }
);

const deliveryAddressSchema = new mongoose.Schema(
  {
    addressLine1: { type: String, trim: true, default: null },
    addressLine2: { type: String, trim: true, default: null },
    city: { type: String, trim: true, default: null },
    postalCode: { type: String, trim: true, default: null },
    country: { type: String, trim: true, default: null }
  },
  { _id: false }
);

const RESERVATION_LEDGER_OPERATION_STATES = Object.freeze([
  'pending',
  'debited',
  'restored',
  'voided'
]);

const reservationLedgerOperationSchema = new mongoose.Schema(
  {
    operationId: {
      type: String,
      required: true,
      trim: true,
      immutable: true
    },
    redemptionId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'GiftVoucherRedemption',
      required: true,
      immutable: true
    },
    reservationKey: {
      type: String,
      required: true,
      trim: true,
      immutable: true
    },
    amountCents: {
      type: Number,
      required: true,
      min: 1,
      immutable: true,
      validate: {
        validator: integerValidator,
        message: 'amountCents must be an integer'
      }
    },
    currency: {
      type: String,
      enum: ['EUR'],
      required: true,
      default: 'EUR',
      immutable: true
    },
    state: {
      type: String,
      enum: RESERVATION_LEDGER_OPERATION_STATES,
      required: true
    },
    /**
     * B8F2B1B: attempt ownership fence on the monetary op.
     * null/absent = unmarked (B8F2B1A / sealed).
     * Required when state === 'pending'.
     */
    acquisitionAttemptId: {
      type: String,
      trim: true,
      default: null
    },
    pendingAt: {
      type: Date,
      default: null
    },
    debitedAt: {
      type: Date,
      default: null
    },
    restoredAt: {
      type: Date,
      default: null
    },
    voidedAt: {
      type: Date,
      default: null
    },
    protocolVersion: {
      type: Number,
      required: true,
      enum: [1],
      default: 1,
      immutable: true
    }
  },
  { _id: false }
);

reservationLedgerOperationSchema.pre('validate', function validateOperationState(next) {
  const marker =
    this.acquisitionAttemptId != null && String(this.acquisitionAttemptId).trim() !== ''
      ? String(this.acquisitionAttemptId).trim()
      : null;

  if (this.state === 'pending') {
    if (!marker) {
      return next(new Error('pending ledger operation requires acquisitionAttemptId'));
    }
    if (this.debitedAt != null) {
      return next(new Error('pending ledger operation must not set debitedAt'));
    }
  }
  if (this.state === 'debited' && !(this.debitedAt instanceof Date)) {
    return next(new Error('debited ledger operation requires debitedAt'));
  }
  if (this.state === 'voided' && !(this.voidedAt instanceof Date)) {
    return next(new Error('voided ledger operation requires voidedAt'));
  }
  return next();
});

const giftVoucherSchema = new mongoose.Schema(
  {
    code: { type: String, default: null, trim: true, uppercase: true },
    amountOriginalCents: {
      type: Number,
      required: true,
      min: MIN_GIFT_VOUCHER_AMOUNT_CENTS,
      validate: {
        validator: integerValidator,
        message: 'amountOriginalCents must be an integer'
      }
    },
    balanceRemainingCents: {
      type: Number,
      required: true,
      min: 0,
      validate: {
        validator: integerValidator,
        message: 'balanceRemainingCents must be an integer'
      }
    },
    /** Idempotency guard for credit-request restoration top-ups (one per request). */
    restoredForCreditRequestIds: { type: [String], default: [] },
    /** Durable evidence of ACTUAL restored amounts applied per credit request. */
    restoredForCreditRequests: {
      type: [{
        requestId: { type: String, required: true },
        amountCents: { type: Number, required: true, min: 0 },
        restoredAt: { type: Date, default: Date.now }
      }],
      default: []
    },
    physicalCardFeeCents: {
      type: Number,
      default: 0,
      min: 0,
      validate: {
        validator: integerValidator,
        message: 'physicalCardFeeCents must be an integer'
      }
    },
    currency: {
      type: String,
      enum: ['EUR'],
      default: 'EUR',
      required: true
    },
    status: {
      type: String,
      enum: VOUCHER_STATUSES,
      default: 'draft',
      required: true,
      index: true
    },
    buyerName: { type: String, trim: true, default: null },
    buyerEmail: { type: String, trim: true, lowercase: true, default: null, index: true },
    recipientName: { type: String, trim: true, default: null },
    recipientEmail: { type: String, trim: true, lowercase: true, default: null, index: true },
    message: { type: String, trim: true, maxlength: MESSAGE_MAX_LENGTH, default: null },
    deliveryOption: { type: String, enum: DELIVERY_OPTIONS, default: null, index: true },
    deliveryMode: { type: String, enum: DELIVERY_MODES, default: 'email' },
    cardOccasion: { type: String, enum: CARD_OCCASIONS, default: null },
    cardTemplateId: { type: String, enum: CARD_TEMPLATE_IDS, default: null },
    cardLocale: { type: String, enum: CARD_LOCALES, default: null },
    cardAccessTokenHash: { type: String, trim: true, default: null, index: true },
    deliveryAddress: { type: deliveryAddressSchema, default: undefined },
    deliveryDate: { type: Date, default: null },
    scheduledDeliveryClaimedBy: { type: String, trim: true, default: null },
    scheduledDeliveryClaimedAt: { type: Date, default: null },
    scheduledDeliveryClaimExpiresAt: { type: Date, default: null },
    sentAt: { type: Date, default: null },
    expiresAt: { type: Date, default: null, index: true },
    purchaseRequestId: { type: String, trim: true, default: null },
    purchaseFingerprint: { type: String, trim: true, default: null, index: true },
    termsAcceptedAt: { type: Date, default: null },
    termsVersion: { type: String, trim: true, default: null },
    stripePaymentIntentId: { type: String, trim: true, default: null, index: true },
    stripeCheckoutSessionId: { type: String, trim: true, default: null },
    stripeEventIdsProcessed: { type: [String], default: [] },
    activatedAt: { type: Date, default: null },
    attribution: { type: attributionSchema, default: undefined },
    issuanceSource: {
      type: String,
      enum: ISSUANCE_SOURCES,
      default: 'purchase',
      required: true,
      index: true
    },
    sourceReservationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Booking',
      default: null
    },
    issuedByActorId: { type: String, trim: true, default: null },
    compensationNote: { type: String, trim: true, maxlength: 500, default: null },
    manualIssuanceKey: { type: String, trim: true, default: null, immutable: true },
    manualIssuanceFingerprint: { type: String, default: null, immutable: true },
    /**
     * B8F2B1A: amount-bound monetary ledger ops (protocol v1).
     * Authoritative for exactly-once debit/restore; not ID-only sets.
     */
    reservationLedgerOperations: {
      type: [reservationLedgerOperationSchema],
      default: []
    }
  },
  { timestamps: true }
);

giftVoucherSchema.pre('validate', function validateBalance(next) {
  if (!isIntegerNumber(this.amountOriginalCents)) {
    return next(new Error('amountOriginalCents must be an integer'));
  }
  if (!isIntegerNumber(this.balanceRemainingCents)) {
    return next(new Error('balanceRemainingCents must be an integer'));
  }
  if (this.amountOriginalCents < MIN_GIFT_VOUCHER_AMOUNT_CENTS) {
    return next(new Error(`amountOriginalCents must be at least ${MIN_GIFT_VOUCHER_AMOUNT_CENTS}`));
  }
  if (this.balanceRemainingCents < 0) {
    return next(new Error('balanceRemainingCents cannot be negative'));
  }
  if (this.balanceRemainingCents > this.amountOriginalCents) {
    return next(new Error('balanceRemainingCents cannot exceed amountOriginalCents'));
  }
  const deliveryOption = effectiveDeliveryOption(this);
  if (deliveryOption && recipientEmailRequiredForOption(deliveryOption) && !this.recipientEmail) {
    return next(new Error('recipientEmail is required for this delivery option'));
  }
  if (this.deliveryMode === 'postal' || deliveryOption === 'postal') {
    const address = this.deliveryAddress || {};
    if (!this.recipientName) {
      return next(new Error('recipientName is required for postal delivery mode'));
    }
    if (!address.addressLine1 || !address.city || !address.postalCode || !address.country) {
      return next(new Error('deliveryAddress.addressLine1, city, postalCode and country are required for postal delivery mode'));
    }
  }
  return next();
});

giftVoucherSchema.index(
  { code: 1 },
  {
    unique: true,
    partialFilterExpression: { code: { $type: 'string' } }
  }
);
giftVoucherSchema.index({ status: 1, createdAt: -1 });
const MANUAL_ISSUANCE_INDEX = {
  keys: { manualIssuanceKey: 1 },
  options: {
    unique: true,
    name: 'gift_voucher_manual_issuance_unique',
    partialFilterExpression: { manualIssuanceKey: { $type: 'string' } }
  }
};
giftVoucherSchema.index(MANUAL_ISSUANCE_INDEX.keys, MANUAL_ISSUANCE_INDEX.options);
giftVoucherSchema.index({ 'attribution.referralCode': 1 });
giftVoucherSchema.index({ issuanceSource: 1, createdAt: -1 });
giftVoucherSchema.index(
  { sourceReservationId: 1 },
  {
    partialFilterExpression: { sourceReservationId: { $type: 'objectId' } }
  }
);
giftVoucherSchema.index(
  { sourceReservationId: 1, issuanceSource: 1 },
  {
    unique: true,
    partialFilterExpression: {
      issuanceSource: 'cancellation_compensation',
      sourceReservationId: { $type: 'objectId' }
    }
  }
);
giftVoucherSchema.index(
  { purchaseRequestId: 1 },
  {
    unique: true,
    name: 'gift_voucher_purchase_request_unique',
    partialFilterExpression: { purchaseRequestId: { $type: 'string' } }
  }
);
giftVoucherSchema.index(
  { deliveryOption: 1, status: 1, sentAt: 1, deliveryDate: 1 },
  {
    partialFilterExpression: {
      deliveryOption: 'scheduled',
      sentAt: null
    }
  }
);

module.exports = mongoose.model('GiftVoucher', giftVoucherSchema);
module.exports.MANUAL_ISSUANCE_INDEX = MANUAL_ISSUANCE_INDEX;
module.exports.GIFT_VOUCHER_STATUSES = VOUCHER_STATUSES;
module.exports.GIFT_VOUCHER_DELIVERY_MODES = DELIVERY_MODES;
module.exports.GIFT_VOUCHER_DELIVERY_OPTIONS = DELIVERY_OPTIONS;
module.exports.GIFT_VOUCHER_ISSUANCE_SOURCES = ISSUANCE_SOURCES;
module.exports.RESERVATION_LEDGER_OPERATION_STATES = RESERVATION_LEDGER_OPERATION_STATES;
