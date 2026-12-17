'use strict';

/**
 * B3.0 — Complete a terminalized duplicate refund after verified Stripe success.
 *
 * The refund itself is a manual Stripe action. This service advances the
 * terminalized records (CheckoutSession.paymentDisposition `refund_required` →
 * `refunded`, PaymentResolutionIssue → `refunded`, and the linked
 * ManualReviewItem → `resolved`) ONLY after the Stripe charge is verified fully
 * refunded. Pending, partial or failed refunds are never advanced — they stay
 * `refund_required` / `needs_review` so the operator can keep acting on them.
 *
 * The write is a single Mongo transaction, conditional on the session still
 * being `refund_required` with the same canonical PaymentIntent, and idempotent
 * (re-runs are no-ops).
 */
const mongoose = require('mongoose');
const CheckoutSession = require('../../models/CheckoutSession');
const PaymentResolutionIssue = require('../../models/PaymentResolutionIssue');
const ManualReviewItem = require('../../models/ManualReviewItem');

/**
 * Verify the duplicate charge is fully refunded in Stripe. Throws unless the
 * charge belongs to the session's canonical PaymentIntent and is fully refunded
 * (refunded === true and amount_refunded === amount).
 */
async function verifyDuplicateRefundSucceeded({ session, stripe }) {
  if (!stripe || typeof stripe.paymentIntents?.retrieve !== 'function') {
    throw new Error('Stripe client is required for financial verification');
  }
  const piId = String(session.canonicalPaymentIntentId || '').trim();
  if (!piId) throw new Error('Session has no canonical PaymentIntent');

  const pi = await stripe.paymentIntents.retrieve(piId);
  const chargeId = pi.latest_charge || (pi.charges?.data?.[0]?.id);
  if (!chargeId) throw new Error('PaymentIntent has no charge');
  const charge = await stripe.charges.retrieve(chargeId);

  if (String(charge.payment_intent || '') !== piId) {
    throw new Error('Charge does not belong to the canonical PaymentIntent');
  }
  if (charge.refunded !== true || Number(charge.amount_refunded || 0) <= 0) {
    throw new Error(`Charge ${charge.id} is not refunded; refund not yet complete`);
  }
  if (Number(charge.amount_refunded || 0) !== Number(charge.amount || 0)) {
    throw new Error(
      `Charge ${charge.id} is only partially refunded (${charge.amount_refunded}/${charge.amount}); keep the refund actionable`
    );
  }
  return { pi, charge };
}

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

  // Verified financial success gates the disposition advancement.
  const { charge } = await verifyDuplicateRefundSucceeded({ session, stripe });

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

      // Resolve the linked manual-review item (auditable), if any.
      if (issueId) {
        await ManualReviewItem.updateMany(
          {
            category: 'payment_finalization_failure',
            status: 'open',
            entityType: 'PaymentResolutionIssue',
            entityId: issueId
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
  completeDuplicateRefund
};
