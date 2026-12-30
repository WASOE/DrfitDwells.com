'use strict';

/**
 * Record that the agreed REBOOK upgrade difference (bank transfer / Revolut)
 * was received. Binding: docs/stay-change-implementation-plan.md §8 —
 * additional cash is a NEW Payment attached to the replacement Booking.
 *
 * No Stripe call, no StayChange mutation (money evidence is locked after
 * completion), no change to the original booking's payments.
 * Idempotent: one difference Payment per StayChange (unique provider+reference).
 */

const Booking = require('../../models/Booking');
const Payment = require('../../models/Payment');
const StayChange = require('../../models/StayChange');
const { createDomainError } = require('../ops/domain/errors');
const { requirePermission, ACTIONS } = require('../permissionService');
const { appendAuditEvent } = require('../auditWriter');
const { REBOOK_KIND } = require('./rebookStayChangeSpine');
const {
  STAY_CHANGE_DIFFERENCE_PROVIDER,
  STAY_CHANGE_DIFFERENCE_KIND,
  stayChangeDifferenceReference
} = require('./rebookMoneyEvidence');

const DIFFERENCE_PAYMENT_METHODS = Object.freeze(['bank_transfer', 'revolut']);
const AUDIT_ACTION = 'reservation_rebook_difference_paid';

function conflict(code, message, status = 409) {
  return createDomainError('conflict', message, { code }, status);
}

/** Outstanding difference for a replacement booking, or null when none applies. */
function differenceSummary(stayChange, payments = []) {
  const money = stayChange?.money;
  if (!money || money.settlementType !== 'paid_upgrade' || !(money.additionalChargeCents > 0)) return null;
  const reference = stayChangeDifferenceReference(stayChange._id);
  const payment = payments.find(p =>
    p.provider === STAY_CHANGE_DIFFERENCE_PROVIDER && p.providerReference === reference && p.status === 'paid'
  ) || null;
  return {
    amountCents: money.additionalChargeCents,
    agreedMethod: money.additionalChargeMethod || null,
    paid: Boolean(payment),
    outstandingCents: payment ? 0 : money.additionalChargeCents,
    paidMethod: payment?.metadata?.method || null,
    recordedAt: payment?.metadata?.recordedAt || payment?.createdAt || null,
    reference: payment?.metadata?.reference || null
  };
}

async function recordRebookDifferencePayment({ bookingId, method, reference = null, ctx = {} }) {
  requirePermission({ role: ctx.user?.role, action: ACTIONS.OPS_RESERVATION_REASSIGN });
  if (!DIFFERENCE_PAYMENT_METHODS.includes(method)) {
    throw createDomainError('validation', 'method must be bank_transfer or revolut', { code: 'METHOD_INVALID' });
  }
  const note = reference == null ? null : String(reference).trim().slice(0, 200) || null;

  const booking = await Booking.findById(bookingId).lean();
  if (!booking) throw createDomainError('validation', 'Reservation not found', { code: 'NOT_FOUND' }, 404);
  if (!booking.settledByStayChangeId) {
    throw conflict('NO_REASSIGNMENT_DIFFERENCE', 'This reservation has no reassignment difference to record');
  }
  if (booking.status === 'cancelled') {
    throw conflict('RESERVATION_CANCELLED', 'Cannot record a difference payment on a cancelled reservation');
  }
  // A reassignment in progress has already snapshotted this booking's coverage.
  // (A new reassignment cannot start while the difference is outstanding.)
  if (booking.rebookSourceOwnerId) {
    throw conflict('REASSIGNMENT_IN_PROGRESS', 'This reservation is being reassigned; no payment was recorded');
  }
  const sc = await StayChange.findById(booking.settledByStayChangeId).lean();
  if (!sc || sc.kind !== REBOOK_KIND || sc.status !== 'completed' ||
      String(sc.targetBookingId) !== String(booking._id)) {
    throw conflict('REASSIGNMENT_UNVERIFIED', 'The reassignment for this reservation cannot be verified');
  }
  if (!differenceSummary(sc)) {
    throw conflict('NO_REASSIGNMENT_DIFFERENCE', 'This reassignment has no outstanding difference to record');
  }

  const providerReference = stayChangeDifferenceReference(sc._id);
  const amountCents = sc.money.additionalChargeCents;
  const actorId = ctx.user?.id || ctx.user?.email || 'admin';
  const recordedAt = new Date();
  let payment;
  let alreadyRecorded = false;
  try {
    payment = await Payment.create({
      reservationId: booking._id,
      provider: STAY_CHANGE_DIFFERENCE_PROVIDER,
      providerReference,
      status: 'paid',
      amount: amountCents / 100,
      currency: 'eur',
      source: 'ops_manual',
      sourceReference: String(sc._id),
      metadata: {
        kind: STAY_CHANGE_DIFFERENCE_KIND,
        stayChangeId: String(sc._id),
        method,
        reference: note,
        recordedAt,
        recordedByActorId: String(actorId)
      }
    });
  } catch (e) {
    if (e?.code !== 11000) throw e;
    payment = await Payment.findOne({ provider: STAY_CHANGE_DIFFERENCE_PROVIDER, providerReference }).lean();
    if (!payment || String(payment.reservationId) !== String(booking._id)) {
      throw conflict('DIFFERENCE_PAYMENT_AMBIGUOUS', 'An existing difference payment does not match this reservation');
    }
    alreadyRecorded = true;
  }

  // Reporting projection of cash collected (the Payment remains the record of truth).
  await Booking.updateOne(
    { _id: booking._id },
    { $set: { 'rebookReporting.differencePaidCents': amountCents } }
  );

  // Always attempted (deduped) so a retry repairs an audit write that failed after the Payment.
  try {
    await appendAuditEvent({
      actorType: 'user',
      actorId: String(payment.metadata?.recordedByActorId || actorId),
      actorRole: ctx.user?.role || null,
      entityType: 'Reservation',
      entityId: String(booking._id),
      action: AUDIT_ACTION,
      beforeSnapshot: { outstandingCents: amountCents },
      afterSnapshot: { outstandingCents: 0, paymentId: String(payment._id) },
      metadata: { stayChangeId: String(sc._id), method: payment.metadata?.method || method, amountCents },
      dedupeKey: `${AUDIT_ACTION}:${String(sc._id)}`,
      reason: payment.metadata?.reference || note,
      sourceContext: { route: ctx.route || null, namespace: 'ops' }
    }, { req: ctx.req });
  } catch (e) {
    if (!(e?.code === 11000 || String(e?.message || '').includes('E11000'))) throw e;
  }

  return {
    reservationId: String(booking._id),
    stayChangeId: String(sc._id),
    paymentId: String(payment._id),
    amountCents,
    method: payment.metadata?.method || method,
    alreadyRecorded
  };
}

module.exports = {
  recordRebookDifferencePayment,
  differenceSummary,
  DIFFERENCE_PAYMENT_METHODS,
  AUDIT_ACTION
};
