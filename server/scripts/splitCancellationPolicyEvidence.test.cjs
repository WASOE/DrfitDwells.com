'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const Booking = require('../models/Booking');
const BookingInstallment = require('../models/BookingInstallment');
const {
  settleSplitBookingCancellation
} = require('../services/splitCancellationSettlementService');
const { transitionReservation } = require('../services/ops/domain/reservationWriteService');

let mongo;

function daysFromNow(days) {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return d;
}

async function seedSplitBooking({ policy = null, legal = null } = {}) {
  const booking = await Booking.create({
    checkIn: daysFromNow(20),
    checkOut: daysFromNow(23),
    adults: 2,
    children: 0,
    guestInfo: {
      firstName: 'Policy',
      lastName: 'Evidence',
      email: 'policy-evidence@example.com',
      phone: '+359811111111'
    },
    totalPrice: 500,
    totalValueCents: 50000,
    stripePaidAmountCents: 20000,
    paymentSettlementStatus: 'partially_paid',
    status: 'confirmed',
    checkoutId: `chk_${new mongoose.Types.ObjectId()}`,
    cabinId: new mongoose.Types.ObjectId(),
    ...(legal ? { legalAcceptance: legal } : {}),
    ...(policy
      ? { resourceFinalizationSnapshot: { cancellationPolicy: policy } }
      : {})
  });
  await BookingInstallment.create({
    bookingId: booking._id,
    sequence: 1,
    amountCents: 20000,
    currency: 'EUR',
    amountType: 'fixed_cents',
    dueRule: 'checkout',
    dueOffsetDays: 0,
    dueAtDateOnly: daysFromNow(-1).toISOString().slice(0, 10),
    cancellationTreatment: 'stay_credit',
    status: 'paid',
    paidAt: new Date()
  });
  return booking;
}

test.before(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  await Booking.syncIndexes();
  await BookingInstallment.syncIndexes();
});

test.after(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

test.beforeEach(async () => {
  await Booking.deleteMany({});
  await BookingInstallment.deleteMany({});
});

test('direct split settlement rejects missing policy evidence before mutations', async () => {
  const booking = await seedSplitBooking();
  await assert.rejects(
    settleSplitBookingCancellation({ booking }),
    (err) => err.code === 'SPLIT_CANCELLATION_POLICY_EVIDENCE_MISSING'
  );
  const after = await Booking.findById(booking._id).lean();
  assert.equal(after.status, 'confirmed');
  assert.ok(!after.cancellationSettlement);
  const installment = await BookingInstallment.findOne({ bookingId: booking._id }).lean();
  assert.equal(installment.status, 'paid');
  assert.ok(!installment.stripeInvoiceId);
});

test('direct split settlement rejects malformed policy evidence', async () => {
  const booking = await seedSplitBooking({ policy: { code: 'broken', version: 2 } });
  await assert.rejects(
    settleSplitBookingCancellation({ booking }),
    (err) =>
      err.code === 'SPLIT_CANCELLATION_POLICY_MALFORMED' ||
      err.code === 'SPLIT_CANCELLATION_POLICY_UNEVALUABLE'
  );
  const after = await Booking.findById(booking._id).lean();
  assert.equal(after.status, 'confirmed');
});

test('canonical OPS cancellation fails closed without policy evidence', async () => {
  const booking = await seedSplitBooking();
  await assert.rejects(
    transitionReservation({
      bookingId: booking._id,
      kind: 'cancel',
      reason: 'missing evidence test',
      settlement: { outcome: 'credits_issued', creditAmountCents: 20000 },
      ctx: { user: { id: 'audit', role: 'admin' }, route: 'test' }
    }),
    (err) => err.code === 'LEGACY_POLICY_EVIDENCE_REQUIRED'
  );
  const after = await Booking.findById(booking._id).lean();
  assert.equal(after.status, 'confirmed');
  assert.ok(!after.cancellationSettlement);
});
