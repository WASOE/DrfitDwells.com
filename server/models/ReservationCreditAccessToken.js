'use strict';

const mongoose = require('mongoose');

/**
 * Opaque reservation-credit access token → one Booking.
 *
 * Raw token is never stored; only its SHA-256 hash. The token authorizes the
 * holder to view and act on the reservation-credit-request surface for exactly
 * one booking (least privilege). No guest account required.
 */
const schema = new mongoose.Schema(
  {
    tokenHash: { type: String, required: true, unique: true, index: true },
    bookingId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Booking',
      required: true,
      index: true
    },
    guestEmailNormalized: { type: String, required: true, trim: true, lowercase: true },
    purpose: {
      type: String,
      enum: ['reservation_credit_request'],
      default: 'reservation_credit_request',
      required: true
    },
    expiresAt: { type: Date, required: true, index: true },
    revokedAt: { type: Date, default: null },
    lastUsedAt: { type: Date, default: null },
    schemaVersion: { type: Number, default: 1 }
  },
  { timestamps: true }
);

schema.index({ bookingId: 1, expiresAt: -1 });

module.exports = mongoose.model('ReservationCreditAccessToken', schema);
