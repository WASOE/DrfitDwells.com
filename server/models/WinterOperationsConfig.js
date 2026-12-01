'use strict';

const mongoose = require('mongoose');

const WINTER_CONFIG_STATUSES = Object.freeze(['draft', 'active', 'retired']);
const DEFAULT_ACCOMMODATION_KEYS = Object.freeze(['a-frame', 'lux-cabin', 'stone-house']);

const winterOperationsConfigSchema = new mongoose.Schema(
  {
    key: {
      type: String,
      required: true,
      trim: true,
      lowercase: true,
      default: 'winter-operations'
    },
    destinationKey: {
      type: String,
      required: true,
      enum: ['cabin', 'valley'],
      index: true
    },
    version: {
      type: Number,
      required: true,
      min: 1
    },
    status: {
      type: String,
      required: true,
      enum: WINTER_CONFIG_STATUSES,
      default: 'draft',
      index: true
    },
    startsOn: {
      type: String,
      required: true,
      match: [/^\d{4}-\d{2}-\d{2}$/, 'startsOn must be YYYY-MM-DD']
    },
    endsOn: {
      type: String,
      required: true,
      match: [/^\d{4}-\d{2}-\d{2}$/, 'endsOn must be YYYY-MM-DD']
    },
    propertyKind: {
      type: String,
      required: true,
      enum: ['cabin', 'valley']
    },
    accommodationKeys: {
      type: [{ type: String, trim: true, lowercase: true }],
      default: []
    },
    /** Destination-specific guest-facing winter conditions/disclosure. */
    disclosure: {
      en: { type: String, required: true },
      bg: { type: String, required: true }
    },
    conditions: {
      type: mongoose.Schema.Types.Mixed,
      required: true,
      default: {}
    },
    conditionsVersion: {
      type: String,
      required: true,
      trim: true
    },
    disclosureVersion: {
      type: String,
      required: true,
      trim: true
    },
    policyCode: {
      type: String,
      required: true,
      trim: true,
      lowercase: true,
      default: 'normal-stay-standard'
    },
    policyVersion: {
      type: Number,
      required: true,
      min: 1,
      default: 3
    },
    creditRequestsEnabled: {
      type: Boolean,
      required: true,
      default: false
    },
    legalReviewStatus: {
      type: String,
      required: true,
      enum: ['pending', 'approved', 'rejected'],
      default: 'pending'
    },
    legalApprovalMetadata: {
      reviewedAt: { type: Date, default: null },
      reviewedBy: { type: String, default: null, trim: true },
      notes: { type: String, default: null, maxlength: 2000 }
    }
  },
  { timestamps: true }
);

winterOperationsConfigSchema.index({ destinationKey: 1, version: 1 }, { unique: true });
winterOperationsConfigSchema.index(
  { destinationKey: 1, status: 1 },
  {
    unique: true,
    partialFilterExpression: { status: 'active' },
    name: 'winter_config_one_active_per_destination'
  }
);

module.exports = mongoose.model('WinterOperationsConfig', winterOperationsConfigSchema);
module.exports.WINTER_CONFIG_STATUSES = WINTER_CONFIG_STATUSES;
module.exports.DEFAULT_ACCOMMODATION_KEYS = DEFAULT_ACCOMMODATION_KEYS;
