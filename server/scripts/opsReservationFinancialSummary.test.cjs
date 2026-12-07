'use strict';

/**
 * Financial-summary coverage for the OPS reservation detail read model.
 *
 * Verifies the read model exposes authoritative, separated cash / non-cash /
 * refunded / refundable amounts for a variety of booking shapes.
 *
 * Run: node --test scripts/opsReservationFinancialSummary.test.cjs (from server/)
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const crypto = require('crypto');

const Cabin = require('../models/Cabin');
const Booking = require('../models/Booking');
const BookingInstallment = require('../models/BookingInstallment');
const { getReservationDetailReadModel } = require('../services/ops/readModels/reservationDetailReadModel');

let mongoServer;
let cabin;

async function createBooking(overrides = {}) {
  const checkIn = new Date();
  checkIn.setDate(checkIn.getDate() + 10);
  const checkOut = new Date(checkIn);
  checkOut.setDate(checkOut.getDate() + 2);
  return Booking.create({
    cabinId: cabin._id,
    checkIn,
    checkOut,
    adults: 2,
    children: 0,
    guestInfo: { firstName: 'F', lastName: 'G', email: 'f@g.com', phone: '+359883333333' },
    status: 'confirmed',
    totalPrice: 300,
    subtotalPrice: 300,
    discountAmount: 0,
    totalValueCents: 30000,
    giftVoucherAppliedCents: 0,
    stayCreditAppliedCents: 0,
    stripePaidAmountCents: 30000,
    stripePaymentIntentId: `pi_${crypto.randomBytes(8).toString('hex')}`,
    ...overrides
  });
}

async function createInstallment(bookingId, sequence, amountCents, status = 'paid') {
  return BookingInstallment.create({
    bookingId,
    sequence,
    amountCents,
    currency: 'EUR',
    amountType: 'fixed_cents',
    dueRule: 'checkout',
    dueOffsetDays: 0,
    dueAtDateOnly: '2026-01-01',
    cancellationTreatment: 'standard_policy',
    status
  });
}

test.before(async () => {
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri(), { serverSelectionTimeoutMS: 10000 });
  cabin = await Cabin.create({
    name: 'Financial summary cabin',
    description: 'd',
    location: 'Test',
    capacity: 2,
    minGuests: 1,
    pricePerNight: 150,
    minNights: 1,
    imageUrl: 'https://example.com/cabin.jpg',
    propertyKind: 'cabin'
  });
});

test.after(async () => {
  await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
  if (mongoServer) await mongoServer.stop();
});

test.beforeEach(async () => {
  await Promise.all([
    Booking.deleteMany({}),
    BookingInstallment.deleteMany({})
  ]);
});

test('full card payment: cash paid == max refundable, zero non-cash and refunded', async () => {
  const booking = await createBooking({
    totalValueCents: 50000,
    stripePaidAmountCents: 50000,
    giftVoucherAppliedCents: 0,
    stayCreditAppliedCents: 0
  });
  const detail = await getReservationDetailReadModel(String(booking._id));
  const fs = detail.financialSummary;
  assert.equal(fs.originalCashPaidCents, 50000);
  assert.equal(fs.nonCashCoverageCents, 0);
  assert.equal(fs.previouslyRefundedCents, 0);
  assert.equal(fs.maxRefundableCashCents, 50000);
  assert.equal(fs.hasInstallments, false);
});

test('installments: reconciled card cash reported, hasInstallments true', async () => {
  const booking = await createBooking({
    totalValueCents: 60000,
    stripePaidAmountCents: 30000,
    giftVoucherAppliedCents: 0,
    stayCreditAppliedCents: 0
  });
  await createInstallment(booking._id, 1, 30000, 'paid');
  await createInstallment(booking._id, 2, 30000, 'scheduled');
  const detail = await getReservationDetailReadModel(String(booking._id));
  const fs = detail.financialSummary;
  assert.equal(fs.originalCashPaidCents, 30000);
  assert.equal(fs.maxRefundableCashCents, 30000);
  assert.equal(fs.hasInstallments, true);
});

test('mixed voucher payment: cash separated from non-cash coverage', async () => {
  const booking = await createBooking({
    totalValueCents: 60000,
    stripePaidAmountCents: 20000,
    giftVoucherAppliedCents: 40000,
    stayCreditAppliedCents: 0
  });
  const detail = await getReservationDetailReadModel(String(booking._id));
  const fs = detail.financialSummary;
  assert.equal(fs.originalCashPaidCents, 20000);
  assert.equal(fs.nonCashCoverageCents, 40000);
  assert.equal(fs.maxRefundableCashCents, 20000);
});

test('mixed stay credit payment: non-cash coverage includes stay credit', async () => {
  const booking = await createBooking({
    totalValueCents: 60000,
    stripePaidAmountCents: 20000,
    giftVoucherAppliedCents: 0,
    stayCreditAppliedCents: 40000
  });
  const detail = await getReservationDetailReadModel(String(booking._id));
  const fs = detail.financialSummary;
  assert.equal(fs.originalCashPaidCents, 20000);
  assert.equal(fs.nonCashCoverageCents, 40000);
  assert.equal(fs.maxRefundableCashCents, 20000);
});

test('previous refund: refundable cash is reduced by already-refunded amount', async () => {
  const booking = await createBooking({
    totalValueCents: 50000,
    stripePaidAmountCents: 50000,
    cancellationSettlement: {
      outcome: 'cash_refunded',
      cashRefundAmountCents: 20000,
      cashRefundEvidence: { amountCents: 20000, method: 'bank_transfer' }
    }
  });
  const detail = await getReservationDetailReadModel(String(booking._id));
  const fs = detail.financialSummary;
  assert.equal(fs.originalCashPaidCents, 50000);
  assert.equal(fs.previouslyRefundedCents, 20000);
  assert.equal(fs.maxRefundableCashCents, 30000);
});

test('zero payment: all financial figures are zero', async () => {
  const booking = await createBooking({
    totalValueCents: 50000,
    stripePaidAmountCents: 0,
    giftVoucherAppliedCents: 0,
    stayCreditAppliedCents: 0
  });
  const detail = await getReservationDetailReadModel(String(booking._id));
  const fs = detail.financialSummary;
  assert.equal(fs.originalCashPaidCents, 0);
  assert.equal(fs.nonCashCoverageCents, 0);
  assert.equal(fs.previouslyRefundedCents, 0);
  assert.equal(fs.maxRefundableCashCents, 0);
  assert.equal(fs.cashPaidEvidence, 'zero');
  assert.equal(fs.refundableCashCappedByPolicy, false);
});

test('missing payment evidence: nulls do not crash and normalise to zero', async () => {
  const booking = await createBooking({
    totalValueCents: null,
    totalPrice: 300,
    stripePaidAmountCents: null,
    giftVoucherAppliedCents: null,
    stayCreditAppliedCents: null
  });
  const detail = await getReservationDetailReadModel(String(booking._id));
  const fs = detail.financialSummary;
  assert.equal(fs.totalCents, 30000);
  assert.equal(fs.originalCashPaidCents, 0);
  assert.equal(fs.nonCashCoverageCents, 0);
  assert.equal(fs.previouslyRefundedCents, 0);
  assert.equal(fs.maxRefundableCashCents, 0);
  assert.equal(fs.cashPaidEvidence, 'missing');
});

test('discrepant installments: paid sum vs stripePaidAmountCents mismatch is flagged', async () => {
  const booking = await createBooking({
    totalValueCents: 60000,
    stripePaidAmountCents: 20000,
    giftVoucherAppliedCents: 0,
    stayCreditAppliedCents: 0
  });
  await createInstallment(booking._id, 1, 30000, 'paid');
  await createInstallment(booking._id, 2, 30000, 'scheduled');
  const detail = await getReservationDetailReadModel(String(booking._id));
  const fs = detail.financialSummary;
  assert.equal(fs.hasInstallments, true);
  assert.equal(fs.installmentPaidCents, 30000);
  assert.equal(fs.originalCashPaidCents, 20000);
  assert.equal(fs.cashPaidEvidence, 'discrepant');
});

test('reconciled installments: matching sum reports confirmed evidence', async () => {
  const booking = await createBooking({
    totalValueCents: 60000,
    stripePaidAmountCents: 30000,
    giftVoucherAppliedCents: 0,
    stayCreditAppliedCents: 0
  });
  await createInstallment(booking._id, 1, 30000, 'paid');
  await createInstallment(booking._id, 2, 30000, 'scheduled');
  const detail = await getReservationDetailReadModel(String(booking._id));
  const fs = detail.financialSummary;
  assert.equal(fs.installmentPaidCents, 30000);
  assert.equal(fs.originalCashPaidCents, 30000);
  assert.equal(fs.cashPaidEvidence, 'confirmed');
});

test('split entitlement below card cash flags a policy-capped refundable amount', async () => {
  const booking = await createBooking({
    totalValueCents: 50000,
    stripePaidAmountCents: 50000,
    cancellationSettlement: {
      outcome: 'cash_refund_pending',
      splitSettlement: { cashRefundCents: 30000 }
    }
  });
  const detail = await getReservationDetailReadModel(String(booking._id));
  const fs = detail.financialSummary;
  assert.equal(fs.originalCashPaidCents, 50000);
  assert.equal(fs.maxRefundableCashCents, 30000);
  assert.equal(fs.refundableCashCappedByPolicy, true);
});

test('no policy cap when refundable cash matches card balance', async () => {
  const booking = await createBooking({
    totalValueCents: 50000,
    stripePaidAmountCents: 50000
  });
  const detail = await getReservationDetailReadModel(String(booking._id));
  const fs = detail.financialSummary;
  assert.equal(fs.maxRefundableCashCents, 50000);
  assert.equal(fs.refundableCashCappedByPolicy, false);
});

test('isSplitPayment true for a booked split schedule without installments yet', async () => {
  const booking = await createBooking({
    totalValueCents: 50000,
    stripePaidAmountCents: 25000,
    chosenPaymentScheduleSnapshot: {
      totalCents: 50000,
      legs: [{ sequence: 1, amountCents: 25000, dueRule: 'checkout', dueOffsetDays: 0, amountType: 'fixed_cents' }]
    }
  });
  const detail = await getReservationDetailReadModel(String(booking._id));
  const fs = detail.financialSummary;
  assert.equal(fs.hasInstallments, false);
  assert.equal(fs.isSplitPayment, true);
  assert.equal(fs.cashPaidEvidence, 'confirmed');
});

test('isSplitPayment true when installments exist', async () => {
  const booking = await createBooking({
    totalValueCents: 60000,
    stripePaidAmountCents: 30000
  });
  await createInstallment(booking._id, 1, 30000, 'paid');
  await createInstallment(booking._id, 2, 30000, 'scheduled');
  const detail = await getReservationDetailReadModel(String(booking._id));
  assert.equal(detail.financialSummary.isSplitPayment, true);
});

test('isSplitPayment false for a full-pay booking', async () => {
  const booking = await createBooking({
    totalValueCents: 50000,
    stripePaidAmountCents: 50000
  });
  const detail = await getReservationDetailReadModel(String(booking._id));
  assert.equal(detail.financialSummary.isSplitPayment, false);
});
