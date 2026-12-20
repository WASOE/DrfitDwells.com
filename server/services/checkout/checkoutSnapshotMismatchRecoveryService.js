'use strict';

/**
 * P1 B2 hotfix — controlled restart for unpaid sessions whose persisted
 * quoteSnapshot no longer matches quoteSnapshotHash.
 *
 * Scope is intentionally narrow:
 * - only unpaid, open sessions with no canonical PaymentIntent
 * - no protected resource lease
 * - no blocking Booking and no paid/refunded/disputed Payment
 * - snapshot/hash pair left untouched as evidence
 *
 * Paid, finalized, leased or PI-bearing sessions are never eligible.
 */

const CheckoutSession = require('../../models/CheckoutSession');
const CheckoutResourceAttempt = require('../../models/CheckoutResourceAttempt');
const Booking = require('../../models/Booking');
const Payment = require('../../models/Payment');
const { hashQuoteSnapshot } = require('./checkoutSessionSnapshot');

const PROTECTED_LEASE_STATUSES = Object.freeze([
  'active',
  'cancel_pending',
  'paid',
  'needs_review'
]);

const BLOCKING_BOOKING_STATUSES = Object.freeze(['pending', 'confirmed', 'in_house']);
const FINANCIAL_PAYMENT_STATUSES = Object.freeze([
  'paid',
  'partial',
  'refunded',
  'disputed'
]);

function hasProtectedLease(session) {
  const status = session?.resourceLease?.status;
  return Boolean(status) && PROTECTED_LEASE_STATUSES.includes(String(status));
}

function hasCanonicalPaymentIntent(session) {
  return Boolean(
    session?.canonicalPaymentIntentId && String(session.canonicalPaymentIntentId).trim()
  );
}

function hasTerminalDisposition(session) {
  const value = session?.paymentDisposition;
  return value != null && String(value) !== '' && String(value) !== 'none';
}

async function assessSessionForSafeRestart(session, deps = {}) {
  const BookingModel = deps.Booking || Booking;
  const PaymentModel = deps.Payment || Payment;
  const AttemptModel = deps.CheckoutResourceAttempt || CheckoutResourceAttempt;

  if (!session) return { eligible: false, reason: 'session_missing' };
  if (!['pi_active', 'payment_required'].includes(String(session.status))) {
    return { eligible: false, reason: `status_${session.status || 'missing'}` };
  }
  if (String(session.paymentStatus) !== 'unpaid') {
    return { eligible: false, reason: `payment_status_${session.paymentStatus || 'missing'}` };
  }
  if (String(session.finalizeStatus) !== 'open') {
    return { eligible: false, reason: `finalize_status_${session.finalizeStatus || 'missing'}` };
  }
  if (hasCanonicalPaymentIntent(session)) {
    return { eligible: false, reason: 'canonical_payment_intent_present' };
  }
  if (session.bookingId) {
    return { eligible: false, reason: 'booking_linked' };
  }
  if (hasProtectedLease(session)) {
    return { eligible: false, reason: 'protected_resource_lease' };
  }
  const liveAttempt = await AttemptModel.exists({
    checkoutId: session.checkoutId,
    isLive: true
  });
  if (liveAttempt) {
    return { eligible: false, reason: 'live_resource_attempt' };
  }
  if (hasTerminalDisposition(session)) {
    return { eligible: false, reason: 'terminal_payment_disposition' };
  }
  if (!session.quoteSnapshot || typeof session.quoteSnapshot !== 'object') {
    return { eligible: false, reason: 'quote_snapshot_missing' };
  }

  const storedHash = String(session.quoteSnapshotHash || '').trim();
  const computedHash = hashQuoteSnapshot(session.quoteSnapshot);
  if (!storedHash) return { eligible: false, reason: 'stored_hash_missing' };
  if (computedHash === storedHash) {
    return { eligible: false, reason: 'snapshot_hash_consistent' };
  }

  const bookingQuery = {
    $or: [
      { checkoutId: session.checkoutId },
      ...(session.stayFingerprint
        ? [{ commercialStayFingerprint: session.stayFingerprint }]
        : [])
    ]
  };
  const bookings = await BookingModel.find(bookingQuery)
    .select('_id status archivedAt stripePaymentIntentId')
    .lean();
  const blockingBooking = bookings.find(
    (booking) =>
      BLOCKING_BOOKING_STATUSES.includes(String(booking.status)) && !booking.archivedAt
  );
  if (blockingBooking) {
    return { eligible: false, reason: 'blocking_booking_present' };
  }

  const paymentQuery = [];
  if (session.bookingId) paymentQuery.push({ reservationId: session.bookingId });
  if (session.canonicalPaymentIntentId) {
    paymentQuery.push({ providerReference: session.canonicalPaymentIntentId });
  }
  if (paymentQuery.length) {
    const payments = await PaymentModel.find({ $or: paymentQuery })
      .select('_id status')
      .lean();
    if (
      payments.some((payment) =>
        FINANCIAL_PAYMENT_STATUSES.includes(String(payment.status))
      )
    ) {
      return { eligible: false, reason: 'financial_payment_present' };
    }
  }

  return {
    eligible: true,
    reason: 'snapshot_hash_mismatch_unpaid_orphan',
    storedHash,
    computedHash
  };
}

async function retireSessionForSafeRestart(
  { checkoutId, expectedSessionVersion = null, now = new Date() },
  deps = {}
) {
  const SessionModel = deps.CheckoutSession || CheckoutSession;
  const id = String(checkoutId || '').trim();
  if (!id) return { retired: false, reason: 'checkout_id_required' };

  const session = await SessionModel.findOne({ checkoutId: id }).lean();
  const assessment = await assessSessionForSafeRestart(session, deps);
  if (!assessment.eligible) {
    return { retired: false, reason: assessment.reason, assessment };
  }

  const expectedVersion =
    expectedSessionVersion != null
      ? Number(expectedSessionVersion)
      : Number(session.sessionVersion);

  const updated = await SessionModel.findOneAndUpdate(
    {
      _id: session._id,
      checkoutId: id,
      sessionVersion: expectedVersion,
      status: session.status,
      paymentStatus: 'unpaid',
      finalizeStatus: 'open',
      quoteSnapshotHash: session.quoteSnapshotHash,
      canonicalPaymentIntentId: null,
      $and: [
        {
          $or: [
            { resourceLease: { $exists: false } },
            { resourceLease: null },
            { 'resourceLease.status': { $nin: PROTECTED_LEASE_STATUSES } }
          ]
        },
        {
          $or: [
            { paymentDisposition: { $exists: false } },
            { paymentDisposition: null },
            { paymentDisposition: 'none' }
          ]
        }
      ]
    },
    {
      $set: {
        status: 'superseded',
        'metadata.snapshotHashMismatchRecovery': {
          at: now,
          reason: 'snapshot_hash_mismatch_safe_restart'
        }
      },
      $inc: { sessionVersion: 1 }
    },
    { new: true }
  );

  if (!updated) {
    return { retired: false, reason: 'cas_failed', assessment };
  }
  return { retired: true, session: updated, assessment };
}

module.exports = {
  PROTECTED_LEASE_STATUSES,
  assessSessionForSafeRestart,
  retireSessionForSafeRestart
};
