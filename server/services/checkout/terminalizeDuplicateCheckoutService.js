'use strict';

/**
 * B3.0 — Terminalize a duplicate/orphan paid checkout for controlled refund.
 *
 * Safety-first: before marking a session `refund_required` + its job `terminal`,
 * this verifies the Stripe financial evidence (PaymentIntent succeeded, charge
 * captured/succeeded, exact amount + currency, not already refunded, and payment
 * ownership — the charge belongs to the session's canonical PaymentIntent).
 *
 * Terminalization is atomic (single Mongo transaction) and idempotent (re-runs
 * are no-ops). It never refunds, never touches the original booking/payment.
 */
const mongoose = require('mongoose');
const CheckoutSession = require('../../models/CheckoutSession');
const CheckoutFinalizationJob = require('../../models/CheckoutFinalizationJob');
const PaymentResolutionIssue = require('../../models/PaymentResolutionIssue');
const Booking = require('../../models/Booking');
const Payment = require('../../models/Payment');
const { INCOMPLETE_RECOVERY_STATUSES } = require('./checkoutFinalizationJobService');

const DEFAULT_REASON = 'duplicate_stay_conflict_terminalized_for_controlled_refund';
const DUPLICATE_CONFLICT_CODE = 'DUPLICATE_STAY_CONFLICT';

function normalizeCurrency(value) {
  return String(value || 'eur').trim().toLowerCase();
}

/**
 * Verify the duplicate is a captured, unrefunded, correctly-owned Stripe charge.
 * Throws on any mismatch (never terminalizes on unverified evidence).
 */
async function verifyDuplicateRefundTarget({ session, stripe }) {
  if (!stripe || typeof stripe.paymentIntents?.retrieve !== 'function') {
    throw new Error('Stripe client is required for financial verification');
  }
  const piId = String(session.canonicalPaymentIntentId || '').trim();
  if (!piId) throw new Error('Session has no canonical PaymentIntent');

  const pi = await stripe.paymentIntents.retrieve(piId);
  if (String(pi.status || '').toLowerCase() !== 'succeeded') {
    throw new Error(`PaymentIntent ${piId} is not succeeded (status=${pi.status})`);
  }
  if (Number(pi.amount) !== Number(session.stripeAmountCents)) {
    throw new Error(`Amount mismatch: PI ${pi.amount} != session ${session.stripeAmountCents}`);
  }
  if (normalizeCurrency(pi.currency) !== normalizeCurrency(session.currency)) {
    throw new Error(`Currency mismatch: PI ${pi.currency} != session ${session.currency}`);
  }

  const chargeId = pi.latest_charge || (pi.charges?.data?.[0]?.id);
  if (!chargeId) throw new Error('PaymentIntent has no charge');
  const charge = await stripe.charges.retrieve(chargeId);
  if (String(charge.payment_intent || '') !== piId) {
    throw new Error('Charge does not belong to the canonical PaymentIntent');
  }
  if (charge.captured !== true) throw new Error('Charge is not captured');
  if (String(charge.status || '') !== 'succeeded') throw new Error('Charge is not succeeded');
  if (charge.refunded === true || Number(charge.amount_refunded || 0) > 0) {
    throw new Error('Charge is already (partially) refunded');
  }
  if (Number(charge.amount) !== Number(session.stripeAmountCents)) {
    throw new Error(`Charge amount ${charge.amount} != session ${session.stripeAmountCents}`);
  }
  if (normalizeCurrency(charge.currency) !== normalizeCurrency(session.currency)) {
    throw new Error(`Charge currency ${charge.currency} != session ${session.currency}`);
  }
  return { pi, charge };
}

/**
 * Read-only orphan/linkage preconditions for a verified duplicate. Verifies
 * that the session still resolves no booking, that the canonical Payment ledger
 * row is unlinked and paid, and that the expected duplicate-conflict job
 * (failed_permanent + DUPLICATE_STAY_CONFLICT) exists. Throws on any mismatch;
 * performs no writes. Shared by the terminalization service and the dry-run CLI.
 */
async function verifyDuplicateOrphanPreconditions({ session }) {
  const piId = String(session.canonicalPaymentIntentId || '').trim();

  // Booking linkage: a duplicate stay conflict must have no booking for either
  // the canonical PaymentIntent or the checkout.
  const linkedBooking = await Booking.findOne({
    $or: [
      { stripePaymentIntentId: piId },
      { checkoutId: session.checkoutId }
    ]
  }).lean();
  if (linkedBooking) {
    throw new Error(`Session ${session.checkoutId} resolves a booking ${linkedBooking._id}; not a duplicate orphan`);
  }

  // Payment linkage: the canonical Payment must be an unlinked, paid ledger row.
  const payment = await Payment.findOne({ provider: 'stripe', providerReference: piId }).lean();
  if (!payment) {
    throw new Error(`No Payment ledger row for ${piId}; cannot terminalize`);
  }
  if (payment.reservationId) {
    throw new Error(`Payment ${piId} is linked to reservation ${payment.reservationId}; not a duplicate orphan`);
  }
  if (String(payment.status || '') !== 'paid') {
    throw new Error(`Payment ${piId} is not paid (status=${payment.status})`);
  }

  // Expected duplicate-conflict job state: the terminalization target must have
  // a durable failed_permanent job carrying the stay-conflict error for the
  // session's exact canonical PaymentIntent, and must not be inside an active
  // multi-unit paid-orphan recovery (that recovery owns the job).
  const job = await CheckoutFinalizationJob.findOne({
    checkoutId: session.checkoutId,
    paymentIntentId: piId,
    status: 'failed_permanent',
    lastErrorCode: DUPLICATE_CONFLICT_CODE,
    recoveryStatus: { $nin: INCOMPLETE_RECOVERY_STATUSES }
  })
    .sort({ createdAt: -1 })
    .lean();
  if (!job) {
    throw new Error(
      `Session ${session.checkoutId} has no failed_permanent ${DUPLICATE_CONFLICT_CODE} job for ${piId} outside an active recovery; not a verified duplicate`
    );
  }

  return { payment, job };
}

/**
 * Atomic + idempotent terminalization of a verified duplicate.
 */
async function terminalizeDuplicateCheckout({
  checkoutId = null,
  paymentIntentId = null,
  reason = DEFAULT_REASON,
  stripe = null,
  now = new Date(),
  _testHookBeforeSessionWrite = null
} = {}) {
  const query = {};
  if (paymentIntentId) query.canonicalPaymentIntentId = String(paymentIntentId).trim();
  if (checkoutId) query.checkoutId = String(checkoutId).trim();
  if (Object.keys(query).length === 0) {
    throw new Error('Provide checkoutId or paymentIntentId');
  }

  const session = await CheckoutSession.findOne(query).lean();
  if (!session) throw new Error('No CheckoutSession matched the supplied identifiers');

  if (session.bookingId) {
    throw new Error(`Session ${session.checkoutId} already links booking ${session.bookingId}; not an orphan`);
  }
  if (String(session.paymentStatus || '') !== 'paid') {
    throw new Error(`Session ${session.checkoutId} is not paid (paymentStatus=${session.paymentStatus})`);
  }

  // Financial evidence + ownership.
  const { charge } = await verifyDuplicateRefundTarget({ session, stripe });

  const piId = String(session.canonicalPaymentIntentId || '').trim();

  // Read-only orphan/linkage preconditions (Booking, Payment, job).
  const { job } = await verifyDuplicateOrphanPreconditions({ session });

  const terminalReason = String(reason).slice(0, 500);
  const at = now instanceof Date ? now : new Date(now);

  // Atomic: session disposition + job terminal + issue stays needs_review (active OPS signal).
  const mongoSession = await mongoose.startSession();
  try {
    await mongoSession.withTransaction(async () => {
      // Re-assert Booking + Payment linkage inside the transaction snapshot so a
      // concurrent finalization that linked a booking/payment between the read
      // above and this transaction is observed and aborts.
      const linkedBooking = await Booking.findOne({
        $or: [
          { stripePaymentIntentId: piId },
          { checkoutId: session.checkoutId }
        ]
      })
        .session(mongoSession)
        .lean();
      if (linkedBooking) {
        throw new Error(
          `Session ${session.checkoutId} resolves a booking ${linkedBooking._id}; transaction aborted`
        );
      }
      const livePayment = await Payment.findOne({ provider: 'stripe', providerReference: piId })
        .session(mongoSession)
        .lean();
      if (!livePayment || livePayment.reservationId || String(livePayment.status || '') !== 'paid') {
        throw new Error(
          `Payment ${piId} linkage/state changed during terminalization; transaction aborted`
        );
      }

      // Test-only injection point (no-op in production): lets a race test commit
      // a concurrent write AFTER the transaction's snapshot reads but BEFORE its
      // write, exercising MongoDB write-conflict + retry.
      if (typeof _testHookBeforeSessionWrite === 'function') {
        await _testHookBeforeSessionWrite();
      }

      // Conditional update re-asserts the orphan + paid + canonical-ownership
      // preconditions at write time. If a concurrent writer linked a booking,
      // changed payment state, or replaced the canonical PaymentIntent between
      // the read above and this write, matchedCount is 0 and the whole
      // transaction aborts.
      const sessionResult = await CheckoutSession.updateOne(
        {
          _id: session._id,
          bookingId: null,
          paymentStatus: 'paid',
          canonicalPaymentIntentId: piId
        },
        { $set: { paymentDisposition: 'refund_required' } },
        { session: mongoSession }
      );
      if (sessionResult.matchedCount !== 1) {
        throw new Error(
          `Session ${session.checkoutId} ownership/orphan state changed during terminalization; transaction aborted`
        );
      }

      // Job terminalization is also conditional on the exact duplicate-conflict
      // identity (checkout, PaymentIntent, failed_permanent + conflict code, no
      // active recovery); a concurrent writer that cleared the failure state or
      // started a recovery aborts.
      const jobResult = await CheckoutFinalizationJob.updateOne(
        {
          _id: job._id,
          checkoutId: session.checkoutId,
          paymentIntentId: piId,
          status: 'failed_permanent',
          lastErrorCode: DUPLICATE_CONFLICT_CODE,
          recoveryStatus: { $nin: INCOMPLETE_RECOVERY_STATUSES }
        },
        { $set: { resolutionStatus: 'terminal', terminalAt: at, terminalReason } },
        { session: mongoSession }
      );
      if (jobResult.matchedCount !== 1) {
        throw new Error(
          `Job ${job._id} no longer matches the duplicate-conflict state; transaction aborted`
        );
      }

      // Keep (or create) the PaymentResolutionIssue so a pending refund stays an
      // actively-monitored, open OPS case — not merely a session field.
      await PaymentResolutionIssue.updateOne(
        { paymentIntentId: session.canonicalPaymentIntentId },
        {
          $setOnInsert: {
            paymentIntentId: session.canonicalPaymentIntentId,
            status: 'needs_review',
            issueType: 'paid_booking_conflict',
            errorCode: 'DUPLICATE_STAY_CONFLICT',
            occurrenceCount: 1,
            firstFailedAt: at
          },
          $set: {
            lastFailedAt: at,
            errorSummary: 'Duplicate/orphan captured payment; refund required (B3.0 terminalized)'
          }
        },
        { upsert: true, session: mongoSession }
      );
    });
  } finally {
    await mongoSession.endSession();
  }

  return {
    checkoutId: session.checkoutId,
    canonicalPaymentIntentId: session.canonicalPaymentIntentId,
    chargeId: charge.id,
    amountCents: Number(charge.amount),
    currency: charge.currency,
    refunded: false,
    terminalReason,
    terminalizedAt: at.toISOString()
  };
}

module.exports = {
  DEFAULT_REASON,
  verifyDuplicateRefundTarget,
  verifyDuplicateOrphanPreconditions,
  terminalizeDuplicateCheckout
};
