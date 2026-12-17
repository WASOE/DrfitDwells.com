const crypto = require('crypto');
const Booking = require('../../../models/Booking');
const Payment = require('../../../models/Payment');
const Payout = require('../../../models/Payout');
const StripeEventEvidence = require('../../../models/StripeEventEvidence');
const PaymentFinalization = require('../../../models/PaymentFinalization');
const { openManualReviewItem } = require('./manualReviewService');
const { activatePaidVoucherFromStripeEvent } = require('../../giftVouchers/giftVoucherPaymentService');
const { linkStripePaymentToBooking, verifyPaymentLinkedToBooking } = require('../../payments/paymentLinkingService');
const {
  resolvePaymentUnlinkedReviewsForNonPaidPayment
} = require('../../payments/paymentReviewResolutionService');
const {
  isDefinitivelySuccessfulPaymentStatus,
  shouldRequireBookingLinkage,
  shouldResolvePaymentUnlinkedAsNonPaid
} = require('../../payments/paymentLinkageRequirementPolicy');
const { notifyOpsPushPaymentAlert } = require('../push/opsPushEventNotifications');
const {
  buildPaymentUnlinkedObservabilityEvidence
} = require('../../payments/paidBookingFinalizationObservability');
const {
  isAccommodationPaymentIntentSucceededEvent,
  syncAccommodationCheckoutPaidFromWebhook
} = require('../../checkout/paidCheckoutWebhookSyncService');
const {
  backfillCheckoutFinalizationJobPaymentLinkedAt
} = require('../../checkout/checkoutFinalizationJobService');

function digestEvent(event) {
  return crypto.createHash('sha256').update(JSON.stringify(event)).digest('hex');
}

function mapPaymentStatusFromStripeEvent(event) {
  const type = event.type;
  const obj = event.data?.object || {};
  if (type === 'payment_intent.succeeded') return 'paid';
  if (type === 'payment_intent.payment_failed') return 'failed';
  if (type === 'payment_intent.canceled') return 'failed';
  if (type === 'payment_intent.created') return 'unpaid';
  if (type === 'payment_intent.processing' || type === 'payment_intent.requires_action') {
    return 'unpaid';
  }
  if (type === 'charge.dispute.created') return 'disputed';
  if (type === 'charge.refunded') {
    const amount = Number(obj.amount || 0);
    const amountRefunded = Number(obj.amount_refunded || 0);
    return amountRefunded > 0 && amountRefunded < amount ? 'partial' : 'refunded';
  }
  if (type === 'refund.created' || type === 'refund.updated' || type === 'refund.failed') {
    if (obj.status === 'failed' || type === 'refund.failed') return 'failed';
    // A refund that is already `succeeded` may still be a PARTIAL refund; the
    // refund object alone cannot prove it is full. Map conservatively to
    // `partial` and let `charge.refunded` (which carries amount + amount_refunded)
    // advance a full refund to `refunded`.
    if (obj.status === 'succeeded') return 'partial';
    // Pending refund (refund.created/updated with status pending) must not change
    // the Payment status: the money has not moved yet.
    return null;
  }
  // Fallback for other payment_intent.* events using Stripe PI status.
  if (obj.object === 'payment_intent' && typeof type === 'string' && type.startsWith('payment_intent.')) {
    const stripeStatus = String(obj.status || '').toLowerCase();
    if (isDefinitivelySuccessfulPaymentStatus(stripeStatus)) return 'paid';
    if (stripeStatus === 'canceled' || stripeStatus === 'cancelled') return 'failed';
    if (
      stripeStatus === 'requires_payment_method'
      || stripeStatus === 'requires_confirmation'
      || stripeStatus === 'requires_action'
      || stripeStatus === 'processing'
    ) {
      return 'unpaid';
    }
  }
  return null;
}

function extractPaymentReference(event) {
  const obj = event.data?.object || {};
  if (obj.object === 'payment_intent') return obj.id || null;
  if (obj.object === 'charge') return obj.payment_intent || obj.id || null;
  if (obj.object === 'refund') return obj.payment_intent || obj.charge || obj.id || null;
  return obj.payment_intent || null;
}

function extractCanonicalPaymentIntentId(event) {
  const obj = event.data?.object || {};
  if (obj.object === 'payment_intent') return obj.id || null;
  if (typeof obj.payment_intent === 'string') return obj.payment_intent || null;
  if (obj.payment_intent && typeof obj.payment_intent === 'object') return obj.payment_intent.id || null;
  const meta = obj.metadata || {};
  return meta.paymentIntentId || meta.stripePaymentIntentId || meta.id || null;
}

function isPaidLikeStatus(status) {
  // Auto-link attempts: paid money or remaining partial capture/refund residue.
  return isDefinitivelySuccessfulPaymentStatus(status) || status === 'partial';
}

function amountsMatchWithCentTolerance(left, right) {
  if (!Number.isFinite(left) || !Number.isFinite(right)) return false;
  return Math.abs(Number(left) - Number(right)) <= 0.01;
}

function isGiftVoucherPaymentMetadata(metadata) {
  if (!metadata || typeof metadata !== 'object') return false;
  if (metadata.type === 'gift_voucher') return true;
  if (metadata.giftVoucherId) return true;
  const purchaseRequestId = metadata.purchaseRequestId;
  if (typeof purchaseRequestId === 'string' && purchaseRequestId.startsWith('gvr_')) return true;
  return false;
}

const STRIPE_BILLING_PAYMENT_UNLINKED_RESOLUTION_NOTE =
  'stripe_billing_payment_intent_handled_by_invoice_ingestion';

function isStripeBillingPaymentIntent(event) {
  const obj = event?.data?.object || {};
  if (obj.object !== 'payment_intent') return false;
  // Stripe Billing-generated PaymentIntents are handled by invoice ingestion, which
  // carries the booking/installment linkage. Some Stripe API versions omit `invoice`
  // from PI webhook payloads but retain Stripe's canonical description.
  const invoiceId = typeof obj.invoice === 'string' ? obj.invoice : obj.invoice?.id;
  if (invoiceId) return true;

  return String(obj.description || '').trim().toLowerCase() === 'payment for invoice';
}

function isRefundEvent(event) {
  const type = event?.type;
  return (
    type === 'refund.created' ||
    type === 'refund.updated' ||
    type === 'refund.failed' ||
    type === 'charge.refunded'
  );
}

function extractPayoutReference(event) {
  const obj = event.data?.object || {};
  if (obj.object === 'payout') return obj.id || null;
  return null;
}

async function ensureStripeEventEvidence(event) {
  const eventId = event.id;
  const newDigest = digestEvent(event);
  const existing = await StripeEventEvidence.findOne({ eventId }).lean();
  if (existing) {
    if (existing.payloadDigest !== newDigest) {
      await openManualReviewItem({
        category: 'provider_reference_inconsistent',
        severity: 'critical',
        entityType: 'StripeEventEvidence',
        entityId: existing._id,
        title: 'Duplicate Stripe event ID with mismatched payload digest',
        details: `Event ${eventId} was received with differing payload digests`,
        provenance: {
          source: 'stripe_webhook',
          sourceReference: eventId
        },
        evidence: {
          existingDigest: existing.payloadDigest,
          newDigest
        }
      });
    }
    return { alreadyProcessed: true, evidence: existing };
  }
  const payloadDigest = newDigest;
  const evidence = await StripeEventEvidence.create({
    eventId,
    eventType: event.type,
    objectType: event.data?.object?.object || null,
    objectId: event.data?.object?.id || null,
    createdAtProvider: new Date((event.created || Date.now() / 1000) * 1000),
    livemode: Boolean(event.livemode),
    payloadDigest,
    metadata: {
      apiVersion: event.api_version || null
    }
  });
  return { alreadyProcessed: false, evidence };
}

async function upsertCanonicalPaymentFromEvent(event) {
  const paymentStatus = mapPaymentStatusFromStripeEvent(event);
  if (!paymentStatus) return null;

  const providerReference = extractPaymentReference(event);
  if (!providerReference) {
    // Missing reference is not a paid-unlinked case; do not open payment_unlinked.
    await openManualReviewItem({
      category: 'provider_reference_inconsistent',
      severity: 'high',
      entityType: 'Payment',
      entityId: null,
      title: 'Stripe event without payment reference',
      details: `Event ${event.id} (${event.type}) did not include a payment reference`,
      provenance: {
        source: 'stripe_webhook',
        sourceReference: event.id
      },
      evidence: {
        eventType: event.type
      }
    });
    return null;
  }

  if (isStripeBillingPaymentIntent(event)) {
    // Do not duplicate a split-installment invoice payment in the accommodation PI
    // ledger. Preserve any historical row for audit and close an older false alert.
    const existingPayment = await Payment.findOne({
      provider: 'stripe',
      providerReference: String(providerReference)
    })
      .select('_id')
      .lean();
    await resolvePaymentUnlinkedReviewsForNonPaidPayment({
      paymentId: existingPayment?._id || null,
      paymentIntentId: providerReference,
      resolvedBy: 'stripe_ingestion_billing_classifier',
      note: STRIPE_BILLING_PAYMENT_UNLINKED_RESOLUTION_NOTE
    });
    return null;
  }

  const obj = event.data?.object || {};
  const metadata = obj.metadata || {};
  const reservationId = metadata.bookingId || metadata.reservationId || null;
  const amount =
    typeof obj.amount_received === 'number'
      ? obj.amount_received / 100
      : typeof obj.amount === 'number'
      ? obj.amount / 100
      : null;
  const currency = (obj.currency || 'eur').toLowerCase();

  const paymentIntentId = extractCanonicalPaymentIntentId(event);
  const incomingReservationId = reservationId || null;
  const paymentMetadata = {
    ...(obj.metadata || {}),
    stripeObjectType: obj.object || null,
    stripeEventType: event.type
  };
  if (incomingReservationId) {
    paymentMetadata.linkageConfidence = 'high';
  }

  const providerEventAt = new Date(
    (Number(event.created) || Date.now() / 1000) * 1000
  );
  const paymentFields = {
    status: paymentStatus,
    amount: amount ?? 0,
    currency,
    source: 'webhook',
    sourceReference: event.id,
    importedAt: providerEventAt,
    metadata: paymentMetadata
  };

  let payment = null;
  for (let attempt = 0; attempt < 3 && !payment; attempt += 1) {
    const existing = await Payment.findOne({
      provider: 'stripe',
      providerReference: String(providerReference)
    });
    if (!existing) {
      try {
        payment = await Payment.create({
          provider: 'stripe',
          providerReference: String(providerReference),
          ...paymentFields
        });
        break;
      } catch (err) {
        if (err?.code !== 11000) throw err;
        continue;
      }
    }

    const currentStatus = String(existing.status || '');
    const currentEventAt = existing.importedAt
      ? new Date(existing.importedAt)
      : new Date(0);
    const staleEvent = providerEventAt.getTime() < currentEventAt.getTime();
    const successfulState = ['paid', 'partial', 'refunded', 'disputed'].includes(
      currentStatus
    );
    const incomingNonSuccess = ['unpaid', 'failed'].includes(paymentStatus);
    const currentSuccessfulState = ['paid', 'partial', 'refunded', 'disputed'].includes(
      currentStatus
    );
    const mustPreserveSuccessfulState = currentSuccessfulState && incomingNonSuccess;
    const mustPreserveTerminalSuccess =
      ['partial', 'refunded', 'disputed'].includes(currentStatus) &&
      paymentStatus === 'paid';
    const mustPreserveLaterTerminalState =
      staleEvent &&
      successfulState &&
      ['paid', 'partial', 'refunded', 'disputed'].includes(paymentStatus);
    // A `refunded` Payment is terminal for refunds: a repeated, later-arriving
    // or equal-timestamp refund event (which maps to `partial`) must never
    // regress it.
    const mustPreserveRefunded =
      currentStatus === 'refunded' && paymentStatus === 'partial';

    if (
      mustPreserveSuccessfulState ||
      mustPreserveTerminalSuccess ||
      mustPreserveLaterTerminalState ||
      mustPreserveRefunded
    ) {
      payment = existing;
      break;
    }

    const update = { ...paymentFields };
    if (isRefundEvent(event)) {
      // Preserve the original ledger amounts: a refund changes only the status
      // (and metadata), never the original amount or currency.
      delete update.amount;
      delete update.currency;
    }
    if (staleEvent) {
      delete update.importedAt;
      if (currentSuccessfulState && incomingNonSuccess) {
        delete update.status;
      }
    }
    const filter = {
      _id: existing._id,
      status: existing.status,
      importedAt: existing.importedAt
    };
    const updated = await Payment.findOneAndUpdate(filter, { $set: update }, { new: true });
    if (updated) {
      payment = updated;
    }
  }
  if (!payment) {
    throw new Error('Stripe Payment upsert did not converge after concurrent updates');
  }

  if (incomingReservationId) {
    await Payment.updateOne(
      {
        _id: payment._id,
        $or: [{ reservationId: null }, { reservationId: { $exists: false } }]
      },
      {
        $set: { reservationId: incomingReservationId }
      }
    );
  }

  const isGiftVoucher = isGiftVoucherPaymentMetadata(paymentMetadata);
  if (isGiftVoucher) {
    return payment;
  }

  const requiresBookingLinkage = shouldRequireBookingLinkage({
    paymentStatus: payment.status,
    amountReceived: amount,
    isGiftVoucher: false
  });

  if (!requiresBookingLinkage) {
    if (shouldResolvePaymentUnlinkedAsNonPaid(payment.status)) {
      await resolvePaymentUnlinkedReviewsForNonPaidPayment({
        paymentId: payment._id,
        paymentIntentId: paymentIntentId || providerReference
      });
    }
    return payment;
  }

  const paymentLatest = await Payment.findById(payment._id).select('_id reservationId providerReference amount status').lean();
  const existingReservationId = paymentLatest?.reservationId || null;
  const reservationConflictDetected = Boolean(
    incomingReservationId
    && existingReservationId
    && String(existingReservationId) !== String(incomingReservationId)
  );

  let linkedReservationId = existingReservationId ? String(existingReservationId) : null;
  let unlinkedReviewHandled = false;
  if (reservationConflictDetected) {
    unlinkedReviewHandled = true;
    await openManualReviewItem({
      category: 'payment_unlinked',
      severity: 'high',
      entityType: 'Payment',
      entityId: payment._id,
      title: 'Stripe webhook reservation metadata conflicts with existing linkage',
      details: `Payment ${payment.providerReference} has conflicting reservation linkage metadata`,
      provenance: {
        source: 'stripe_webhook',
        sourceReference: event.id
      },
      evidence: {
        providerReference: paymentLatest?.providerReference || payment.providerReference,
        paymentIntentId,
        paymentId: String(paymentLatest?._id || payment._id),
        existingReservationId: String(existingReservationId),
        incomingReservationId: String(incomingReservationId),
        eventId: event.id
      }
    });
  }
  if (!linkedReservationId && isPaidLikeStatus(paymentStatus)) {
    if (paymentIntentId) {
      const bookingCandidates = await Booking.find({
        stripePaymentIntentId: String(paymentIntentId),
        isTest: { $ne: true },
        status: { $in: ['confirmed', 'in_house', 'completed', 'cancelled'] },
        $or: [{ archivedAt: null }, { archivedAt: { $exists: false } }]
      })
        .select(
          '_id stripePaymentIntentId totalPrice stripePaidAmountCents status isTest archivedAt checkoutId'
        )
        .lean();

      const compatibleCandidates = bookingCandidates.filter((candidate) => {
        let targetAmount = null;
        if (
          Object.prototype.hasOwnProperty.call(candidate, 'stripePaidAmountCents')
          && Number.isFinite(candidate.stripePaidAmountCents)
        ) {
          targetAmount = Number(candidate.stripePaidAmountCents) / 100;
        } else if (Number.isFinite(candidate.totalPrice)) {
          targetAmount = Number(candidate.totalPrice);
        }
        return amountsMatchWithCentTolerance(Number(payment.amount), targetAmount);
      });

      if (compatibleCandidates.length === 1) {
        const booking = compatibleCandidates[0];
        const linkResult = await linkStripePaymentToBooking({
          booking,
          linkedBy: 'stripe_webhook_reconciliation'
        });
        if (linkResult.status === 'linked' || linkResult.status === 'already_linked') {
          linkedReservationId = String(booking._id);
          // Telemetry-only: backfill paymentLinkedAt when finalize earlier left it null.
          try {
            const verified = await verifyPaymentLinkedToBooking({
              booking,
              paymentIntentId
            });
            if (!verified.linked) {
              console.warn(
                JSON.stringify({
                  source: 'stripe-ingestion',
                  phase: 'payment_linked_at_backfill',
                  bookingId: String(booking._id),
                  paymentIntentId: String(paymentIntentId),
                  checkoutId: booking.checkoutId ? String(booking.checkoutId) : null,
                  result: 'ledger_unverified',
                  verifyReason: verified.reason || null
                })
              );
            } else {
              const backfill = await backfillCheckoutFinalizationJobPaymentLinkedAt({
                bookingId: booking._id,
                paymentIntentId,
                checkoutId: booking.checkoutId || null,
                now: new Date()
              });
              if (!backfill.updated) {
                // not_found / already_set_or_raced are expected; warn on unexpected outcomes.
                if (
                  backfill.reason &&
                  backfill.reason !== 'not_found' &&
                  backfill.reason !== 'already_set_or_raced'
                ) {
                  console.warn(
                    JSON.stringify({
                      source: 'stripe-ingestion',
                      phase: 'payment_linked_at_backfill',
                      bookingId: String(booking._id),
                      paymentIntentId: String(paymentIntentId),
                      checkoutId: booking.checkoutId ? String(booking.checkoutId) : null,
                      result: 'skipped',
                      reason: backfill.reason,
                      jobId: backfill.jobId || null
                    })
                  );
                }
              }
            }
          } catch (telemetryErr) {
            console.warn(
              JSON.stringify({
                source: 'stripe-ingestion',
                phase: 'payment_linked_at_backfill',
                bookingId: String(booking._id),
                paymentIntentId: String(paymentIntentId),
                checkoutId: booking.checkoutId ? String(booking.checkoutId) : null,
                result: 'error',
                error: telemetryErr?.message || String(telemetryErr)
              })
            );
          }
        } else if (linkResult.status === 'conflict') {
          unlinkedReviewHandled = true;
          await openManualReviewItem({
            category: 'payment_unlinked',
            severity: 'high',
            entityType: 'Payment',
            entityId: payment._id,
            title: 'Stripe webhook payment linkage conflict',
            details: `Payment ${payment.providerReference} conflicts with existing reservation linkage`,
            provenance: {
              source: 'stripe_webhook',
              sourceReference: event.id
            },
            evidence: {
              providerReference: payment.providerReference,
              paymentIntentId,
              paymentId: String(payment._id),
              bookingCandidateId: String(booking._id),
              linkResult
            }
          });
        }
      } else if (compatibleCandidates.length > 1) {
        unlinkedReviewHandled = true;
        await openManualReviewItem({
          category: 'payment_unlinked',
          severity: 'high',
          entityType: 'Payment',
          entityId: payment._id,
          title: 'Stripe webhook payment matches multiple bookings',
          details: `Payment ${payment.providerReference} matched multiple booking candidates`,
          provenance: {
            source: 'stripe_webhook',
            sourceReference: event.id
          },
          evidence: {
            providerReference: payment.providerReference,
            paymentIntentId,
            paymentId: String(payment._id),
            bookingCandidateIds: compatibleCandidates.map((candidate) => String(candidate._id))
          }
        });
      }
    }
  }

  if (!linkedReservationId && !unlinkedReviewHandled) {
    await openManualReviewItem({
      category: 'payment_unlinked',
      severity: 'high',
      entityType: 'Payment',
      entityId: payment._id,
      title: 'Payment ingested without reservation linkage',
      details: `Payment ${payment.providerReference} has no reservation linkage`,
      provenance: {
        source: 'stripe_webhook',
        sourceReference: event.id
      },
      evidence: buildPaymentUnlinkedObservabilityEvidence({
        payment,
        paymentIntentId,
        eventId: event.id,
        metadata: paymentMetadata
      })
    });
  }

  return payment;
}

function mapPayoutStatus(event) {
  const type = event.type;
  if (type === 'payout.created') return 'pending';
  if (type === 'payout.paid') return 'paid';
  if (type === 'payout.failed') return 'failed';
  if (type === 'payout.reconciliation_completed') return 'reconciliation_completed';
  return null;
}

async function upsertCanonicalPayoutFromEvent(event) {
  const payoutStatus = mapPayoutStatus(event);
  if (!payoutStatus) return null;

  const obj = event.data?.object || {};
  const providerReference = extractPayoutReference(event);
  if (!providerReference) {
    await openManualReviewItem({
      category: 'payout_unlinked',
      severity: 'high',
      entityType: 'Payout',
      entityId: null,
      title: 'Payout event missing payout reference',
      details: `Event ${event.id} (${event.type}) missing payout reference`,
      provenance: { source: 'stripe_webhook', sourceReference: event.id },
      evidence: { eventType: event.type }
    });
    return null;
  }

  const payout = await Payout.findOneAndUpdate(
    { provider: 'stripe', providerReference: providerReference },
    {
      $set: {
        status: payoutStatus,
        amount: typeof obj.amount === 'number' ? obj.amount / 100 : 0,
        currency: (obj.currency || 'eur').toLowerCase(),
        expectedArrivalDate: obj.arrival_date ? new Date(obj.arrival_date * 1000) : null,
        paidAt: obj.arrival_date && payoutStatus === 'paid' ? new Date(obj.arrival_date * 1000) : null,
        source: 'webhook',
        sourceReference: event.id,
        importedAt: new Date((event.created || Date.now() / 1000) * 1000),
        metadata: {
          ...(obj.metadata || {}),
          stripeEventType: event.type
        }
      },
      $setOnInsert: {
        provider: 'stripe'
      }
    },
    { new: true, upsert: true }
  );

  if (!payout.metadata?.reservationId) {
    await openManualReviewItem({
      category: 'payout_unlinked',
      severity: 'medium',
      entityType: 'Payout',
      entityId: payout._id,
      title: 'Payout ingested without reservation linkage',
      details: `Payout ${payout.providerReference} has no reservation linkage`,
      provenance: {
        source: 'stripe_webhook',
        sourceReference: event.id
      },
      evidence: {
        providerReference: payout.providerReference,
        status: payout.status
      }
    });
  }

  return payout;
}

async function applyLegacyFinalizationCompatibility(event) {
  const type = event.type;
  const obj = event.data?.object || {};
  const getPaymentIntentId = () => {
    const pi = obj.payment_intent;
    return typeof pi === 'string' ? pi : pi?.id;
  };
  const paymentIntentId = getPaymentIntentId();
  if (!paymentIntentId) return;

  if (type === 'refund.created' && obj.status === 'pending') {
    await PaymentFinalization.updateOne(
      { paymentIntentId, status: 'finalization_failed' },
      { $set: { status: 'refund_pending', stripeRefundId: obj.id, updatedAt: new Date() } }
    );
  }
  // A pending refund.created must NOT advance to `refunded`: only a FULL refund
  // marks the finalization refunded. A full refund is proven by `charge.refunded`
  // (amount_refunded === amount) or, for refund-object events, by a succeeded
  // refund whose amount equals the finalization's original amountCents.
  const isFullChargeRefund =
    type === 'charge.refunded' && Number(obj.amount_refunded || 0) === Number(obj.amount || 0);
  const isSucceededRefundObject =
    (type === 'refund.created' && obj.status === 'succeeded') ||
    (type === 'refund.updated' && obj.status === 'succeeded');
  if (isFullChargeRefund || isSucceededRefundObject) {
    if (!isFullChargeRefund) {
      // Refund-object events: confirm the succeeded refund is full before
      // advancing; a partial success stays pending/actionable.
      const pf = await PaymentFinalization.findOne({ paymentIntentId })
        .select('amountCents status')
        .lean();
      const fullRefund = pf && Number(obj.amount || 0) === Number(pf.amountCents || 0);
      if (!fullRefund) return;
    }
    await PaymentFinalization.updateOne(
      { paymentIntentId, status: { $in: ['refund_pending', 'finalization_failed'] } },
      { $set: { status: 'refunded', updatedAt: new Date() } }
    );
  }
  if ((type === 'refund.updated' && obj.status === 'failed') || type === 'refund.failed') {
    // A stale failure event must never regress an already-refunded finalization:
    // only transition from a pending/not-yet-refunded state.
    await PaymentFinalization.updateOne(
      { paymentIntentId, status: { $in: ['refund_pending', 'finalization_failed'] } },
      {
        $set: {
          status: 'refund_failed',
          refundError: obj.failure_reason || 'Stripe refund failed',
          updatedAt: new Date()
        }
      }
    );
  }
}

async function processStripeWebhookEvent(event) {
  /**
   * Execution order (Batch 3 crash-safety):
   * 1. Persist StripeEventEvidence (dedupe key).
   * 2. Gift-voucher activation (idempotent) — always, even on retries.
   * 3. If alreadyProcessed:
   *    - For accommodation payment_intent.succeeded: re-run Payment upsert + paid session sync
   *      (idempotent mark-paid + ensure job) so a crash after evidence cannot leave session/job unrepaired.
   *    - For split installment invoice.* events: re-run invoice handler (idempotent converge).
   *    - Otherwise return deduped without re-running unrelated side effects.
   * 4. First pass: Payment + Payout upsert, legacy finalization compatibility.
   * 5. Accommodation paid sync (mark paid + ensure scheduled job).
   * 6. Split installment invoice sync (SP6).
   * 7. Ops push payment alert (first pass only).
   *
   * Never creates Booking, never claims/executes CheckoutFinalizationJob, never waits on email.
   */
  const { alreadyProcessed, evidence } = await ensureStripeEventEvidence(event);
  const isGiftVoucherSucceeded =
    event?.type === 'payment_intent.succeeded'
    && event?.data?.object?.object === 'payment_intent'
    && event?.data?.object?.metadata?.type === 'gift_voucher';
  const isAccommodationSucceeded = isAccommodationPaymentIntentSucceededEvent(event);
  const isBillingPaymentIntent = isStripeBillingPaymentIntent(event);
  const {
    isSplitInstallmentInvoiceEvent,
    processSplitInstallmentInvoiceEvent
  } = require('../../splitPaymentInvoiceWebhookService');
  const isSplitInvoice = isSplitInstallmentInvoiceEvent(event);

  if (isGiftVoucherSucceeded) {
    await activatePaidVoucherFromStripeEvent(event);
  }

  if (alreadyProcessed) {
    let paymentId = null;
    let accommodationSync = null;
    let splitInvoiceSync = null;
    if (isBillingPaymentIntent) {
      // Re-run the classifier on duplicate delivery so deployments can converge
      // historical false alerts without mutating the correct invoice ledger.
      await upsertCanonicalPaymentFromEvent(event);
    }
    if (isAccommodationSucceeded) {
      const payment = await upsertCanonicalPaymentFromEvent(event);
      paymentId = payment ? String(payment._id) : null;
      accommodationSync = await syncAccommodationCheckoutPaidFromWebhook({
        event,
        payment
      });
      assertAccommodationHandoffComplete(accommodationSync);
    }
    if (isSplitInvoice) {
      splitInvoiceSync = await processSplitInstallmentInvoiceEvent({ event });
    }
    // Refund events: re-converge BOTH the Payment row and the PaymentFinalization
    // on replay (both idempotent) so an interrupted first pass — evidence
    // persisted but Payment/PaymentFinalization not yet advanced — still converges.
    if (isRefundEvent(event)) {
      const payment = await upsertCanonicalPaymentFromEvent(event);
      if (payment) paymentId = String(payment._id);
      await applyLegacyFinalizationCompatibility(event);
    }
    return {
      ok: true,
      deduped: true,
      eventId: event.id,
      paymentId,
      accommodationSync,
      splitInvoiceSync
    };
  }

  const [payment, payout] = await Promise.all([
    upsertCanonicalPaymentFromEvent(event),
    upsertCanonicalPayoutFromEvent(event)
  ]);
  await applyLegacyFinalizationCompatibility(event);

  let accommodationSync = null;
  if (isAccommodationSucceeded) {
    accommodationSync = await syncAccommodationCheckoutPaidFromWebhook({
      event,
      payment
    });
    assertAccommodationHandoffComplete(accommodationSync);
  }

  let splitInvoiceSync = null;
  if (isSplitInvoice) {
    splitInvoiceSync = await processSplitInstallmentInvoiceEvent({ event });
  }

  if (!alreadyProcessed && payment?._id) {
    void notifyOpsPushPaymentAlert({
      eventId: event.id,
      eventType: event.type,
      paymentId: payment._id
    });
  }

  return {
    ok: true,
    deduped: false,
    eventId: event.id,
    paymentId: payment ? String(payment._id) : null,
    payoutId: payout ? String(payout._id) : null,
    evidenceId: String(evidence._id),
    accommodationSync,
    splitInvoiceSync
  };
}

function assertAccommodationHandoffComplete(result) {
  if (
    result?.retryable === true ||
    (result?.ok !== true && result?.permanent !== true)
  ) {
    const err = new Error(
      `Retryable paid-checkout handoff failure: ${result?.errorCode || 'unknown'}`
    );
    err.code = result?.errorCode || 'PAID_CHECKOUT_HANDOFF_RETRYABLE';
    err.retryable = true;
    throw err;
  }
}

module.exports = {
  processStripeWebhookEvent,
  isStripeBillingPaymentIntent,
  mapPaymentStatusFromStripeEvent,
  applyLegacyFinalizationCompatibility,
  STRIPE_BILLING_PAYMENT_UNLINKED_RESOLUTION_NOTE
};
