const mongoose = require('mongoose');
const { MANUAL_RESERVATION_PURPOSES } = require('../services/ops/manualReservationEmailPolicy');

const cancellationSettlementSchema = new mongoose.Schema(
  {
    outcome: {
      type: String,
      enum: [
        'unresolved',
        'resolution_pending',
        'payment_retained',
        'credits_issued',
        'cash_refund_pending',
        'cash_refunded',
        'rebooked_or_moved'
      ]
    },
    reason: {
      type: String,
      trim: true,
      maxlength: [500, 'Settlement reason cannot exceed 500 characters'],
      default: null
    },
    settlementRecordedAt: { type: Date, default: null },
    settlementRecordedByActorId: { type: String, trim: true, default: null },
    creditAmountCents: { type: Number, default: null, min: [0, 'creditAmountCents cannot be negative'] },
    compensationGiftVoucherId: { type: mongoose.Schema.Types.ObjectId, ref: 'GiftVoucher', default: null },
    cashRefundAmountCents: { type: Number, default: null, min: [0, 'cashRefundAmountCents cannot be negative'] },
    cashRefundNote: {
      type: String,
      trim: true,
      maxlength: [500, 'cashRefundNote cannot exceed 500 characters'],
      default: null
    },
    cashRefundEvidence: {
      type: new mongoose.Schema(
        {
          amountCents: { type: Number, default: null, min: [0, 'cashRefundEvidence.amountCents cannot be negative'] },
          method: {
            type: String,
            enum: ['bank_transfer', 'stripe_manual', 'cash', 'other', null],
            default: null
          },
          reference: { type: String, trim: true, maxlength: [200, 'cashRefundEvidence.reference cannot exceed 200 characters'], default: null },
          stripeRefundId: { type: String, trim: true, default: null },
          stripeChargeId: { type: String, trim: true, default: null },
          stripePaymentIntentId: { type: String, trim: true, default: null },
          recordedAt: { type: Date, default: null },
          recordedByActorId: { type: String, trim: true, default: null },
          note: { type: String, trim: true, maxlength: [500, 'cashRefundEvidence.note cannot exceed 500 characters'], default: null }
        },
        { _id: false }
      ),
      default: null
    },
    offer: {
      type: new mongoose.Schema(
        {
          cashRefundAmountCents: { type: Number, default: null, min: [0, 'offer.cashRefundAmountCents cannot be negative'] },
          stayCreditAmountCents: { type: Number, default: null, min: [0, 'offer.stayCreditAmountCents cannot be negative'] },
          offeredAt: { type: Date, default: null },
          expiresAt: { type: Date, default: null },
          note: { type: String, trim: true, maxlength: [500, 'offer.note cannot exceed 500 characters'], default: null }
        },
        { _id: false }
      ),
      default: null
    },
    replacementBookingId: { type: mongoose.Schema.Types.ObjectId, ref: 'Booking', default: null },
    financialSnapshot: {
      type: new mongoose.Schema(
        {
          bookingTotalCents: { type: Number, default: null, min: [0, 'financialSnapshot.bookingTotalCents cannot be negative'] },
          stripePaidAmountCents: { type: Number, default: null, min: [0, 'financialSnapshot.stripePaidAmountCents cannot be negative'] },
          voucherAppliedCents: { type: Number, default: null, min: [0, 'financialSnapshot.voucherAppliedCents cannot be negative'] },
          netCashPaidCents: { type: Number, default: null, min: [0, 'financialSnapshot.netCashPaidCents cannot be negative'] },
          currency: { type: String, enum: ['EUR'], default: 'EUR' },
          capturedAt: { type: Date, default: null }
        },
        { _id: false }
      ),
      default: null
    },
    /**
     * SP7: deterministic split installment allocation (stay credit / cash / forfeit / voids).
     * Stored as Mixed so allocations remain auditable without schema churn.
     */
    splitSettlement: {
      type: mongoose.Schema.Types.Mixed,
      default: undefined
    },

    /**
     * Batch 3 durable evidence: this cancellation was executed by the
     * management-approved credit-conversion flow (never client-controlled).
     * Recovery requires this marker plus the exact approved amount before
     * treating an existing cancellation as this execution's work.
     */
    internalCreditConversion: { type: Boolean, default: null },

    /** Batch 3: outstanding installments voided by the conversion. */
    voidedInstallmentIds: { type: [String], default: [] },

    /** Batch 3: exact execution identity of the approving credit-conversion run. */
    executionId: { type: String, default: null },

    /** Batch 3: usable compensation credit code issued by the conversion. */
    compensationVoucherCode: { type: String, default: null },

    /**
     * Batch 3: compensation issuance is deferred until AFTER the cancellation
     * is durably persisted (cleared once the voucher is issued).
     */
    creditIssuancePending: { type: Boolean, default: null },

    /**
     * Credit issuance minimum applied to THIS internal conversion. Set only by
     * the server approval orchestrator (Valley winter choice: lower minimum);
     * absent means the standard EUR 100 minimum.
     */
    minimumCreditAmountCents: { type: Number, default: null, min: [1, 'minimumCreditAmountCents must be positive'] }
  },
  { _id: false }
);

const bookingSchema = new mongoose.Schema({
  // Legacy single-cabin bookings (Stone House, Lux Cabin, Bachevo)
  cabinId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Cabin',
    required: function() {
      // Required only if this is NOT an A-frame booking (no cabinTypeId)
      return !this.cabinTypeId;
    }
  },
  // A-frame multi-unit bookings
  cabinTypeId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'CabinType',
    required: function() {
      // Required only if this is an A-frame booking (no cabinId)
      return !this.cabinId;
    }
  },
  unitId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Unit',
    // Optional - can be assigned later by assignment engine
    default: null
  },
  checkIn: {
    type: Date,
    required: [true, 'Check-in date is required'],
    validate: {
      validator: function(v) {
        // Binding: Europe/Sofia calendar-day — same-day check-in allowed.
        const { formatSofiaDateOnly } = require('../utils/dateTime');
        const checkInDay = formatSofiaDateOnly(v);
        const today = formatSofiaDateOnly(new Date());
        if (!checkInDay || !today) return false;
        return checkInDay >= today;
      },
      message: 'Check-in date must be today or in the future (Europe/Sofia)'
    }
  },
  checkOut: {
    type: Date,
    required: [true, 'Check-out date is required'],
    validate: {
      validator: function(v) {
        const { formatSofiaDateOnly } = require('../utils/dateTime');
        if (!this.checkIn) return false;
        const outDay = formatSofiaDateOnly(v);
        const inDay = formatSofiaDateOnly(this.checkIn);
        if (!outDay || !inDay) return false;
        return outDay > inDay;
      },
      message: 'Check-out date must be after check-in date'
    }
  },
  adults: {
    type: Number,
    required: [true, 'Number of adults is required'],
    min: [1, 'At least 1 adult is required'],
    max: [10, 'Maximum 10 adults allowed']
  },
  children: {
    type: Number,
    default: 0,
    min: [0, 'Children count cannot be negative'],
    max: [10, 'Maximum 10 children allowed']
  },
  status: {
    type: String,
    enum: ['pending', 'confirmed', 'in_house', 'completed', 'cancelled'],
    default: 'pending'
  },
  /** Explicit gate for public outbound ICS; null/absent uses resolveBookingExportSafety() rules. */
  isProductionSafe: {
    type: Boolean,
    required: false
  },
  /** Demo / lab / fixture bookings — never exported on public ICS when true. */
  isTest: {
    type: Boolean,
    default: false
  },
  /** Soft-archive (maintenance); hidden from default OPS/admin/public lists. */
  archivedAt: {
    type: Date,
    default: null,
    index: true
  },
  archivedReason: {
    type: String,
    trim: true,
    maxlength: [500, 'Archive reason cannot exceed 500 characters'],
    default: null
  },
  guestInfo: {
    firstName: {
      type: String,
      required: [true, 'First name is required'],
      trim: true,
      maxlength: [50, 'First name cannot exceed 50 characters']
    },
    lastName: {
      type: String,
      required: [true, 'Last name is required'],
      trim: true,
      maxlength: [50, 'Last name cannot exceed 50 characters']
    },
    email: {
      type: String,
      required: [true, 'Email is required'],
      trim: true,
      lowercase: true,
      validate: {
        validator: function(v) {
          return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v);
        },
        message: 'Please provide a valid email address'
      }
    },
    phone: {
      type: String,
      required: [true, 'Phone number is required'],
      trim: true
    }
  },
  legalAcceptance: {
    termsVersion: {
      type: String,
      required: false,
      trim: true
    },
    activityRiskVersion: {
      type: String,
      required: false,
      trim: true
    },
    cancellationPolicyCode: {
      type: String,
      required: false,
      trim: true
    },
    cancellationPolicyVersion: {
      type: Number,
      required: false,
      min: 1
    },
    cancellationPolicyUrl: {
      type: String,
      required: false,
      trim: true
    },
    acceptedAt: {
      type: Date,
      required: false
    },
    firstName: {
      type: String,
      required: false,
      trim: true,
      maxlength: [50, 'Legal acceptance first name cannot exceed 50 characters']
    },
    lastName: {
      type: String,
      required: false,
      trim: true,
      maxlength: [50, 'Legal acceptance last name cannot exceed 50 characters']
    },
    ip: {
      type: String,
      required: false,
      trim: true,
      maxlength: [100, 'Legal acceptance IP cannot exceed 100 characters']
    },
    userAgent: {
      type: String,
      required: false,
      trim: true,
      maxlength: [500, 'Legal acceptance userAgent cannot exceed 500 characters']
    },
    locale: {
      type: String,
      required: false,
      trim: true,
      maxlength: [50, 'Legal acceptance locale cannot exceed 50 characters']
    },
    checkbox1TextSnapshot: {
      type: String,
      required: false,
      trim: true
    },
    checkbox2TextSnapshot: {
      type: String,
      required: false,
      trim: true
    }
  },
  legalConsentEvidenceStatus: {
    type: String,
    enum: ['recorded', 'missing_due_to_checkout_incident'],
    default: null
  },
  legalConsentEvidenceAudit: {
    type: mongoose.Schema.Types.Mixed,
    default: null
  },
  totalPrice: {
    type: Number,
    required: true,
    min: [0, 'Total price cannot be negative']
  },
  /** Lodging + extras before promo (matches pricingService total for the same inputs). */
  subtotalPrice: {
    type: Number,
    required: false,
    min: [0, 'Subtotal cannot be negative']
  },
  discountAmount: {
    type: Number,
    default: 0,
    min: [0, 'Discount cannot be negative']
  },
  subtotalCents: {
    type: Number,
    required: false,
    min: [0, 'subtotalCents cannot be negative']
  },
  discountAmountCents: {
    type: Number,
    required: false,
    min: [0, 'discountAmountCents cannot be negative']
  },
  giftVoucherAppliedCents: {
    type: Number,
    default: 0,
    min: [0, 'giftVoucherAppliedCents cannot be negative']
  },
  stripePaidAmountCents: {
    type: Number,
    default: 0,
    min: [0, 'stripePaidAmountCents cannot be negative']
  },
  /**
   * SP5: settlement vs commercial total. Kept separate from booking.status.
   * - paid_in_full: card (+voucher) covers commercial obligation
   * - partially_paid: split initial paid; future installments outstanding
   * - not_required: no card charge (e.g. full voucher)
   */
  paymentSettlementStatus: {
    type: String,
    enum: ['paid_in_full', 'partially_paid', 'not_required'],
    default: null
  },
  /**
   * SP5: immutable chosen split schedule (copied from CheckoutSession offer on select).
   * Absent for full-pay bookings.
   */
  chosenPaymentScheduleSnapshot: {
    type: mongoose.Schema.Types.Mixed,
    default: null
  },
  chosenPaymentScheduleSnapshotHash: {
    type: String,
    trim: true,
    default: null
  },
  futureChargeConsent: {
    type: new mongoose.Schema(
      {
        consentVersion: { type: Number, min: 1 },
        consentHash: { type: String, trim: true },
        acceptedAt: { type: Date },
        acceptedLocale: { type: String, trim: true, maxlength: 32 },
        displayedText: { type: String, trim: true, maxlength: 4000 }
      },
      { _id: false }
    ),
    default: null
  },
  stripeCustomerId: {
    type: String,
    trim: true,
    default: null
  },
  stripeReusablePaymentMethodId: {
    type: String,
    trim: true,
    default: null
  },
  /**
   * SP6: ops-only unpaid installment review. Never auto-cancels or releases inventory.
   */
  cancellationReview: {
    type: new mongoose.Schema(
      {
        status: {
          type: String,
          enum: ['open', 'resolved'],
          default: 'open'
        },
        reason: { type: String, trim: true, default: null },
        installmentSequence: { type: Number, min: 1, default: null },
        installmentId: {
          type: mongoose.Schema.Types.ObjectId,
          ref: 'BookingInstallment',
          default: null
        },
        openedAt: { type: Date, default: null },
        resolvedAt: { type: Date, default: null },
        resolvedNote: { type: String, trim: true, default: null },
        notes: {
          type: [
            new mongoose.Schema(
              {
                at: { type: Date, default: Date.now },
                actorId: { type: String, trim: true, default: null },
                text: { type: String, trim: true, required: true, maxlength: 2000 }
              },
              { _id: false }
            )
          ],
          default: undefined
        }
      },
      { _id: false }
    ),
    default: null
  },
  /**
   * SP7: successful date transfers (V1 max one). Append-only history.
   */
  dateTransferCount: {
    type: Number,
    default: 0,
    min: 0
  },
  dateTransferHistory: {
    type: [mongoose.Schema.Types.Mixed],
    default: undefined
  },
  /**
   * SP7B: durable resumable date-transfer operation (prepare → stripe → commit).
   * Booking dates remain unchanged until status === committed.
   */
  dateTransferOperation: {
    type: mongoose.Schema.Types.Mixed,
    default: null
  },
  /** SP7: stay credit applied at checkout (disables split; reduces card obligation). */
  stayCreditAppliedCents: {
    type: Number,
    default: 0,
    min: [0, 'stayCreditAppliedCents cannot be negative']
  },
  stayCreditId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'StayCredit',
    default: null
  },
  stayCreditCode: {
    type: String,
    trim: true,
    uppercase: true,
    default: null
  },
  totalValueCents: {
    type: Number,
    required: false,
    min: [0, 'totalValueCents cannot be negative']
  },
  giftVoucherRedemptionId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'GiftVoucherRedemption',
    default: null
  },
  paymentMethod: {
    type: String,
    enum: ['stripe', 'gift_voucher', 'stripe_plus_gift_voucher'],
    default: 'stripe'
  },
  promoCode: {
    type: String,
    trim: true,
    uppercase: true,
    default: null
  },
  promoSnapshot: {
    type: new mongoose.Schema(
      {
        code: { type: String, trim: true, uppercase: true },
        discountType: { type: String, enum: ['fixed', 'percent'] },
        discountValue: { type: Number },
        internalName: { type: String, trim: true }
      },
      { _id: false }
    ),
    default: null
  },
  specialRequests: {
    type: String,
    maxlength: [500, 'Special requests cannot exceed 500 characters']
  },
  /** Admin-authored cleaning note / special request for this booking (cleaning portal). */
  cleaningNotes: {
    type: String,
    default: null,
    trim: true,
    maxlength: [1000, 'Cleaning notes cannot exceed 1000 characters']
  },
  tripType: {
    type: String,
    trim: true
  },
  transportMethod: {
    type: String,
    trim: true
  },
  romanticSetup: {
    type: Boolean,
    default: false
  },
  // Future-proof craft object
  craft: {
    version: {
      type: Number,
      default: 1
    },
    tripType: {
      type: String,
      trim: true
    },
    transportMethod: {
      type: String,
      trim: true
    },
    extras: {
      type: Object,
      default: {}
    }
  },
  /** Intake and lifecycle provenance (optional; do not use for authorization). */
  provenance: {
    type: new mongoose.Schema(
      {
        source: { type: String, trim: true },
        channel: { type: String, trim: true, default: null },
        intakeRevision: { type: Number, default: 1 },
        lastTransitionAt: { type: Date, default: null },
        lastTransition: { type: String, trim: true, default: null },
        createdByRoute: { type: String, trim: true, default: null },
        convertedFromAvailabilityBlockId: {
          type: mongoose.Schema.Types.ObjectId,
          ref: 'AvailabilityBlock',
          default: null
        },
        convertedAt: { type: Date, default: null },
        conversionHooks: {
          status: {
            type: String,
            enum: ['pending', 'processing', 'completed', 'failed'],
            default: null
          },
          attemptCount: { type: Number, default: 0 },
          processingLeaseAt: { type: Date, default: null },
          processingOwner: { type: String, trim: true, maxlength: 80, default: null },
          completedAt: { type: Date, default: null },
          lastFailureAt: { type: Date, default: null },
          lastErrorCode: { type: String, trim: true, maxlength: 80, default: null },
          completedSteps: { type: [String], default: [] },
          sendGuestConfirmationEmail: { type: Boolean, default: false }
        }
      },
      { _id: false }
    ),
    default: undefined
  },
  cancellationSettlement: {
    type: cancellationSettlementSchema,
    default: undefined
  },
  /**
   * Valley winter choice: the guest confirmed they understand the winter
   * conditions and keep the booking. Exact statement and copy version kept.
   */
  winterAcknowledgement: {
    type: new mongoose.Schema(
      {
        acknowledgedAt: { type: Date, required: true },
        textVersion: { type: Number, required: true, min: 1 },
        locale: { type: String, enum: ['en', 'bg'], required: true },
        statement: { type: String, required: true, maxlength: 500 },
        accessTokenId: { type: mongoose.Schema.Types.ObjectId, default: null }
      },
      { _id: false }
    ),
    default: undefined
  },
  /** Permanent source-operation fence: only its REBOOK may consume this booking. */
  rebookSourceOwnerId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'StayChange',
    default: null
  },
  /**
   * REBOOK-S2: replacement Booking → StayChange financial link only.
   * Optional; no unique index (avoid surprise production index create).
   * S3 sets this when creating the replacement; S2 only adds the field.
   */
  settledByStayChangeId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'StayChange',
    default: null
  },
  /** Set when Stripe PaymentIntent was verified at booking creation (paid flow). */
  stripePaymentIntentId: {
    type: String,
    trim: true,
    default: null
  },
  /** Client-generated checkout attempt key for idempotent booking create replay safety. */
  checkoutId: {
    type: String,
    trim: true,
    default: null
  },
  /** C3 commercial-stay dedupe fingerprint (guest email + entity + stay dates). */
  commercialStayFingerprint: {
    type: String,
    trim: true,
    default: null
  },
  /** CheckoutSession row that finalized this booking (V2). */
  checkoutSessionId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'CheckoutSession',
    default: null
  },
  /** Guest booking_confirmed lifecycle email sent at (C3 email-once). */
  confirmationEmailSentAt: {
    type: Date,
    default: null
  },
  /** Whole-location buyout: links child stay rows to master LocationBooking. */
  locationBookingId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'LocationBooking',
    default: null
  },
  /**
   * True only when this Booking row is the commercial master (reserved for future use).
   * Whole-location masters live on LocationBooking; child rows keep false.
   */
  isMasterBooking: {
    type: Boolean,
    default: false
  },
  /** When true, skip automatic guest confirmation email (whole-location child rows). */
  suppressGuestEmail: {
    type: Boolean,
    default: false
  },
  /** Per-target allocated lodging share for reporting context on child rows. */
  childPriceShare: {
    type: Number,
    min: [0, 'childPriceShare cannot be negative'],
    default: null
  },
  /** When true, revenue reporting should count the master LocationBooking only. */
  excludeFromRevenueReporting: {
    type: Boolean,
    default: false
  },
  /**
   * Reporting projection for REBOOK replacements (cross-type reassignment).
   * The original's cash stays in its Payments (never moved); reporting counts
   * the replacement once and carries the money actually collected so far.
   * Not payment evidence: payment status and refunds never read these fields.
   */
  rebookReporting: {
    type: new mongoose.Schema(
      {
        /** Cash collected on all predecessor bookings (Stripe snapshot + recorded differences). */
        carriedCashCents: { type: Number, default: 0, min: 0 },
        /** Upgrade difference recorded as received on this booking. */
        differencePaidCents: { type: Number, default: 0, min: 0 },
        /** Every earlier booking in the move chain (for Payment reconciliation). */
        predecessorBookingIds: { type: [mongoose.Schema.Types.ObjectId], default: [] },
        /** provenance.source of the original booking (channel attribution). */
        originSource: { type: String, trim: true, default: null }
      },
      { _id: false }
    ),
    default: undefined
  },
  /** OPS-only guest room distribution for whole-location child rows. */
  roomAllocation: {
    type: mongoose.Schema.Types.Mixed,
    default: null
  },
  /** OPS manual reservation stay purpose (admin_manual / operator_manual only). */
  manualReservationPurpose: {
    type: String,
    enum: MANUAL_RESERVATION_PURPOSES,
    default: null
  },
  /**
   * OPS manual reservation: send automatic booking_confirmed on confirm/create.
   * null = legacy (send); false = skip automatic; true = send. Manual resend unaffected.
   */
  sendGuestConfirmationEmail: {
    type: Boolean,
    default: null
  },
  /**
   * Provenance for recovery of historical cancellation-policy evidence.
   * Records only where the exact accepted identity came from; it never
   * changes or rewrites contractual terms.
   */
  policyEvidenceRecovery: {
    type: new mongoose.Schema(
      {
        source: { type: String, trim: true, default: null },
        recoveredAt: { type: Date, default: null },
        recoveredBy: { type: String, trim: true, default: null },
        checkoutSessionId: { type: String, trim: true, default: null },
        finalizeIntentHash: { type: String, trim: true, default: null },
        quoteSnapshotHash: { type: String, trim: true, default: null },
        cancellationPolicyCode: { type: String, trim: true, default: null },
        cancellationPolicyVersion: { type: Number, default: null },
        cancellationPolicyUrl: { type: String, trim: true, default: null },
        evidenceDigest: { type: String, trim: true, default: null }
      },
      { _id: false }
    ),
    default: undefined
  },
  /**
   * Arrival Communications V2 automation state (PR2).
   * scheduleGeneration fences concurrent schedule writers.
   * communicationRevision is the durable correction identity (not a content hash).
   */
  arrivalCommsV2: {
    type: new mongoose.Schema(
      {
        scheduleGeneration: { type: Number, default: 0, min: 0 },
        communicationRevision: { type: Number, default: 0, min: 0 },
        lastCommunicatedRevision: { type: Number, default: null },
        lastCommunicatedStateKey: { type: String, trim: true, default: null },
        coalesceUntil: { type: Date, default: null },
        pendingCorrectionRevision: { type: Number, default: null },
        /**
         * T-24h access communication state (lock code / WiFi). Independent of
         * the T-3 arrival stream so neither can suppress the other.
         */
        accessCommunicationRevision: { type: Number, default: 0, min: 0 },
        lastAccessCommunicatedRevision: { type: Number, default: null },
        lastAccessCommunicatedStateKey: { type: String, trim: true, default: null },
        pendingAccessCorrectionRevision: { type: Number, default: null },
        accessCoalesceUntil: { type: Date, default: null },
        /**
         * Durable post-confirmation handoff intent. Written before the direct
         * scheduler call and cleared only after the scheduler ran. A resident
         * worker sweeps rows whose direct call was lost to a crash.
         */
        handoffPendingAt: { type: Date, default: null },
        handoffSource: { type: String, trim: true, default: null },
        handoffAttemptCount: { type: Number, default: 0, min: 0 },
        handoffLastAttemptAt: { type: Date, default: null },
        handoffLastError: { type: String, trim: true, default: null }
      },
      { _id: false }
    ),
    default: undefined
  },
  /** First-touch marketing params captured on the client (attribution / ads). */
  attribution: {
    type: new mongoose.Schema(
      {
        referralCode: { type: String, trim: true, lowercase: true, default: null },
        attributionSource: { type: String, trim: true, default: null },
        attributionCapturedAt: { type: Date, default: null },
        utmSource: { type: String, trim: true, default: null },
        utmMedium: { type: String, trim: true, default: null },
        utmCampaign: { type: String, trim: true, default: null },
        utmTerm: { type: String, trim: true, default: null },
        utmContent: { type: String, trim: true, default: null },
        gclid: { type: String, trim: true, default: null },
        gbraid: { type: String, trim: true, default: null },
        wbraid: { type: String, trim: true, default: null },
        fbclid: { type: String, trim: true, default: null },
        msclkid: { type: String, trim: true, default: null },
        referrer: { type: String, trim: true, default: null },
        landingPath: { type: String, trim: true, default: null }
      },
      { _id: false }
    ),
    default: undefined
  },
  /**
   * Browser context at booking submit for Meta CAPI (Purchase retry uses this, not success-page req).
   */
  metaClientContext: {
    type: new mongoose.Schema(
      {
        eventSourceUrl: { type: String, trim: true, default: null, maxlength: 2000 },
        fbp: { type: String, trim: true, default: null, maxlength: 500 },
        fbc: { type: String, trim: true, default: null, maxlength: 500 },
        sessionId: { type: String, trim: true, default: null, maxlength: 200 }
      },
      { _id: false }
    ),
    default: undefined
  },
  /** Meta CAPI Purchase succeeded at least once (set only on Graph API success, not when CAPI is skipped). */
  metaPurchaseSentAt: {
    type: Date,
    default: null
  },
  /**
   * Durable ops/review flags (e.g. paidOverlapConflict) — never used to delete a paid Booking.
   */
  metadata: {
    type: mongoose.Schema.Types.Mixed,
    default: null
  },
  /**
   * B8F4B — immutable lease-aware finalization snapshot (server session/lease evidence only).
   * Absent on legacy Bookings.
   */
  resourceFinalizationSnapshot: {
    type: new mongoose.Schema(
      {
        quoteSnapshotHash: { type: String, trim: true, default: null },
        resourceLeaseGeneration: { type: Number, default: null, min: 1 },
        resourceLeaseAttemptId: { type: String, trim: true, default: null },
        resourceLeaseValidUntil: { type: Date, default: null },
        accommodationLeaseId: { type: String, trim: true, default: null },
        accommodationLeaseGeneration: { type: Number, default: null, min: 1 },
        accommodationEntityType: {
          type: String,
          enum: ['unit', 'cabin', null],
          default: null
        },
        accommodationCabinId: {
          type: mongoose.Schema.Types.ObjectId,
          ref: 'Cabin',
          default: null
        },
        accommodationUnitId: {
          type: mongoose.Schema.Types.ObjectId,
          ref: 'Unit',
          default: null
        },
        canonicalPaymentIntentId: { type: String, trim: true, default: null },
        paymentAuthorityType: {
          type: String,
          enum: ['stripe', 'full_voucher', 'zero_due', null],
          default: null
        },
        voucherRedemptionId: {
          type: mongoose.Schema.Types.ObjectId,
          ref: 'GiftVoucherRedemption',
          default: null
        },
        voucherOperationId: { type: String, trim: true, default: null },
        expectedFacilityReservationIds: { type: [String], default: undefined },
        confirmedFacilityReservationIds: { type: [String], default: undefined },
        currency: { type: String, enum: ['EUR', null], default: null },
        totalCents: {
          type: Number,
          default: null,
          min: [0, 'resourceFinalizationSnapshot.totalCents cannot be negative']
        },
        giftVoucherAppliedCents: {
          type: Number,
          default: null,
          min: [0, 'resourceFinalizationSnapshot.giftVoucherAppliedCents cannot be negative']
        },
        remainingDueCents: {
          type: Number,
          default: null,
          min: [0, 'resourceFinalizationSnapshot.remainingDueCents cannot be negative']
        },
        stripeAmountCents: {
          type: Number,
          default: null,
          min: [0, 'resourceFinalizationSnapshot.stripeAmountCents cannot be negative']
        },
        bookingType: { type: String, trim: true, default: null },
        ratePlanCode: { type: String, trim: true, default: null },
        ratePlanVersion: { type: String, trim: true, default: null },
        packageDates: { type: mongoose.Schema.Types.Mixed, default: null },
        packageInclusions: { type: mongoose.Schema.Types.Mixed, default: null },
        participants: { type: mongoose.Schema.Types.Mixed, default: null },
        facilitySelections: { type: mongoose.Schema.Types.Mixed, default: null },
        cancellationPolicy: { type: mongoose.Schema.Types.Mixed, default: null },
        winterEvidence: { type: mongoose.Schema.Types.Mixed, default: null },
        nightlyPricing: { type: mongoose.Schema.Types.Mixed, default: null }
      },
      { _id: false }
    ),
    default: undefined
  }
}, {
  timestamps: true
});

// Index for better query performance
bookingSchema.index({ cabinId: 1, checkIn: 1, checkOut: 1 });
bookingSchema.index({ cabinTypeId: 1, checkIn: 1, checkOut: 1 });
bookingSchema.index({ unitId: 1, checkIn: 1, checkOut: 1 });
bookingSchema.index(
  { 'provenance.convertedFromAvailabilityBlockId': 1 },
  {
    unique: true,
    name: 'booking_conversion_source_block_unique_v1',
    partialFilterExpression: {
      'provenance.convertedFromAvailabilityBlockId': { $type: 'objectId' }
    }
  }
);
bookingSchema.index({ status: 1 });
bookingSchema.index({ 'guestInfo.email': 1 });
bookingSchema.index(
  { checkoutId: 1 },
  { unique: true, partialFilterExpression: { checkoutId: { $type: 'string' } } }
);
bookingSchema.index(
  { stripePaymentIntentId: 1 },
  {
    unique: true,
    partialFilterExpression: {
      stripePaymentIntentId: { $exists: true, $type: 'string', $gt: '' }
    }
  }
);
bookingSchema.index(
  { commercialStayFingerprint: 1, status: 1 },
  {
    partialFilterExpression: {
      commercialStayFingerprint: { $exists: true, $type: 'string', $gt: '' }
    }
  }
);
bookingSchema.index(
  { checkoutSessionId: 1 },
  {
    partialFilterExpression: {
      checkoutSessionId: { $exists: true, $type: 'objectId' }
    }
  }
);
bookingSchema.index(
  { locationBookingId: 1 },
  {
    partialFilterExpression: {
      locationBookingId: { $exists: true, $type: 'objectId' }
    }
  }
);

// Validation: Must have either cabinId OR cabinTypeId, not both
bookingSchema.pre('validate', function(next) {
  if (this.cabinId && this.cabinTypeId) {
    return next(new Error('Booking cannot have both cabinId and cabinTypeId'));
  }
  if (!this.cabinId && !this.cabinTypeId) {
    return next(new Error('Booking must have either cabinId or cabinTypeId'));
  }
  next();
});

// Virtual for total nights
bookingSchema.virtual('totalNights').get(function() {
  const timeDiff = this.checkOut.getTime() - this.checkIn.getTime();
  return Math.ceil(timeDiff / (1000 * 3600 * 24));
});

// Ensure virtual fields are serialized
bookingSchema.set('toJSON', { virtuals: true });

module.exports = mongoose.model('Booking', bookingSchema);
