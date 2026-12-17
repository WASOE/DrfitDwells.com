'use strict';

/**
 * B3.0 — Complete a terminalized duplicate refund after verified Stripe success.
 *
 * The refund itself is a manual Stripe action. This service advances the
 * terminalized records (CheckoutSession.paymentDisposition `refund_required` →
 * `refunded`, PaymentResolutionIssue → `refunded`, and the linked
 * ManualReviewItem → `resolved`) ONLY after:
 *   - the Stripe PaymentIntent + charge are verified (identity, succeeded
 *     status, exact amount + currency, fully refunded), and
 *   - the Payment ledger row has converged to `refunded` and the finalization
 *     job is terminal.
 *
 * Pending, partial or failed refunds are never advanced — they stay actionable.
 * The write is a single Mongo transaction, conditional on the session still
 * being `refund_required` with the same canonical PaymentIntent, and idempotent.
 */
const mongoose = require('mongoose');
const CheckoutSession = require('../../models/CheckoutSession');
const PaymentResolutionIssue = require('../../models/PaymentResolutionIssue');
const ManualReviewItem = require('../../models/ManualReviewItem');
const Payment = require('../../models/Payment');
const CheckoutFinalizationJob = require('../../models/CheckoutFinalizationJob');

function normalizeCurrency(value) {
  return String(value || 'eur').trim().toLowerCase();
}

/**
 * Verify the duplicate PaymentIntent/charge is a fully refunded, correctly-owned
 * Stripe transaction with the exact amount and currency of the session. Throws
 * on any mismatch — a pending/partial/failed refund never advances.
 */
async function verifyDuplicateRefundSucceeded({ session, stripe }) {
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
    throw new Error(`PaymentIntent amount ${pi.amount} != session ${session.stripeAmountCents}`);
  }
  if (normalizeCurrency(pi.currency) !== normalizeCurrency(session.currency)) {
    throw new Error(`PaymentIntent currency ${pi.currency} != session ${session.currency}`);
  }

  const chargeId = pi.latest_charge || (pi.charges?.data?.[0]?.id);
  if (!chargeId) throw new Error('PaymentIntent has no charge');
  const charge = await stripe.charges.retrieve(chargeId);

  if (String(charge.payment_intent || '') !== piId) {
    throw new Error('Charge does not belong to the canonical PaymentIntent');
  }
  if (Number(charge.amount) !== Number(session.stripeAmountCents)) {
    throw new Error(`Charge amount ${charge.amount} != session ${session.stripeAmountCents}`);
  }
  if (normalizeCurrency(charge.currency) !== normalizeCurrency(session.currency)) {
    throw new Error(`Charge currency ${charge.currency} != session ${session.currency}`);
  }
  if (charge.refunded !== true || Number(charge.amount_refunded || 0) <= 0) {
    throw new Error(`Charge ${charge.id} is not refunded; refund not yet complete`);
  }
  if (Number(charge.amount_refunded || 0) !== Number(charge.amount || 0)) {
    throw new Error(
      `Charge ${charge.id} is only partially refunded (${charge.amount_refunded}/${charge.amount}); keep the refund actionable`
    );
  }

  // Verify the successful Stripe Refund object itself (not just the charge's
  // refunded flag): there must be a succeeded refund for the full charge amount
  // with the matching currency and charge identity.
  if (!stripe.refunds || typeof stripe.refunds.list !== 'function') {
    throw new Error('Stripe client must support refunds.list for refund verification');
  }
  const refunds = await stripe.refunds.list({ charge: chargeId, limit: 10 });
  const succeeded = (refunds?.data || []).find(
    (r) =>
      String(r.status || '') === 'succeeded' &&
      String(r.charge || '') === chargeId &&
      Number(r.amount) === Number(charge.amount)
  );
  if (!succeeded) {
    throw new Error(`No succeeded full-amount Stripe refund object for charge ${chargeId}`);
  }
  if (normalizeCurrency(succeeded.currency) !== normalizeCurrency(session.currency)) {
    throw new Error(`Refund currency ${succeeded.currency} != session ${session.currency}`);
  }

  return { pi, charge, refund: succeeded };
}

/**
 * Verify the local ledger has converged: the canonical Payment row is `refunded`
 * and the finalization job is `terminal`. Throws otherwise, so completion never
 * advances a session whose ledger/job have not caught up.
 */
async function verifyDuplicateRefundLedgerAndJob({ session }) {
  const piId = String(session.canonicalPaymentIntentId || '').trim();

  const payment = await Payment.findOne({ provider: 'stripe', providerReference: piId }).lean();
  if (!payment) {
    throw new Error(`No Payment ledger row for ${piId}; ledger not converged`);
  }
  if (String(payment.status || '') !== 'refunded') {
    throw new Error(`Payment ${piId} is not refunded (status=${payment.status}); ledger not converged`);
  }

  const job = await CheckoutFinalizationJob.findOne({
    checkoutId: session.checkoutId,
    paymentIntentId: piId
  }).lean();
  if (!job || String(job.resolutionStatus || '') !== 'terminal') {
    throw new Error(`Job for ${session.checkoutId} is not terminal; terminal ownership not established`);
  }

  return { payment, job };
}

/**
 * Verify an Ops operator JWT and return the authenticated actor identity. The
 * `actor` must come from a signed token (role admin/operator), not a free-text
 * argument.
 */

/**
 * Atomically complete a verified duplicate refund.
 */
async function completeDuplicateRefund({
  checkoutId = null,
  paymentIntentId = null,
  stripe = null,
  actor = 'ops',
  note = 'Duplicate payment fully refunded; terminalized records advanced to refunded',
  now = new Date()
} = {}) {
  const query = {};
  if (paymentIntentId) query.canonicalPaymentIntentId = String(paymentIntentId).trim();
  if (checkoutId) query.checkoutId = String(checkoutId).trim();
  if (Object.keys(query).length === 0) {
    throw new Error('Provide checkoutId or paymentIntentId');
  }

  const session = await CheckoutSession.findOne(query).lean();
  if (!session) throw new Error('No CheckoutSession matched the supplied identifiers');

  const piId = String(session.canonicalPaymentIntentId || '').trim();
  const disposition = String(session.paymentDisposition || 'none');

  if (disposition === 'refunded') {
    // Already completed — idempotent no-op.
    return {
      checkoutId: session.checkoutId,
      canonicalPaymentIntentId: piId,
      paymentDisposition: 'refunded',
      alreadyCompleted: true
    };
  }
  if (disposition !== 'refund_required') {
    throw new Error(
      `Session ${session.checkoutId} is not terminalized for refund (paymentDisposition=${disposition})`
    );
  }

  // Verified financial success + ledger/job convergence gate the advancement.
  const { charge } = await verifyDuplicateRefundSucceeded({ session, stripe });
  await verifyDuplicateRefundLedgerAndJob({ session });

  const at = now instanceof Date ? now : new Date(now);
  const resolutionNote = String(note).slice(0, 500);

  let issueId = null;
  const mongoSession = await mongoose.startSession();
  try {
    await mongoSession.withTransaction(async () => {
      // Advance the disposition only while it is still `refund_required` and the
      // canonical PaymentIntent is unchanged.
      const sessionResult = await CheckoutSession.updateOne(
        { _id: session._id, paymentDisposition: 'refund_required', canonicalPaymentIntentId: piId },
        { $set: { paymentDisposition: 'refunded' } },
        { session: mongoSession }
      );
      if (sessionResult.matchedCount !== 1) {
        throw new Error(
          `Session ${session.checkoutId} disposition changed during completion; transaction aborted`
        );
      }

      // Resolve the payment-resolution issue to `refunded` (auditable).
      const issue = await PaymentResolutionIssue.findOneAndUpdate(
        { paymentIntentId: piId, status: 'needs_review' },
        { $set: { status: 'refunded', resolvedAt: at, resolutionNote } },
        { new: true, session: mongoSession }
      );
      issueId = issue?._id ? String(issue._id) : null;

      // Resolve the linked manual-review item (auditable), if any. An active
      // S0-recovery resolution hold must be preserved: never resolve a held
      // review item out from under an in-flight multi-unit paid-orphan recovery.
      if (issueId) {
        await ManualReviewItem.updateMany(
          {
            category: 'payment_finalization_failure',
            status: 'open',
            entityType: 'PaymentResolutionIssue',
            entityId: issueId,
            $or: [
              { 'resolutionHold.status': { $exists: false } },
              { 'resolutionHold.status': null },
              { 'resolutionHold.status': 'released' }
            ]
          },
          {
            $set: {
              status: 'resolved',
              updatedAt: at,
              resolution: { resolvedAt: at, resolvedBy: String(actor).slice(0, 120), note: resolutionNote }
            }
          },
          { session: mongoSession }
        );
      }
    });
  } finally {
    await mongoSession.endSession();
  }

  return {
    checkoutId: session.checkoutId,
    canonicalPaymentIntentId: piId,
    chargeId: charge.id,
    amountRefundedCents: Number(charge.amount_refunded || 0),
    currency: charge.currency,
    paymentDisposition: 'refunded',
    issueId,
    completedAt: at.toISOString(),
    actor: String(actor).slice(0, 120)
  };
}

module.exports = {
  verifyDuplicateRefundSucceeded,
  verifyDuplicateRefundLedgerAndJob,
  completeDuplicateRefund
};
