'use strict';

/**
 * Ownership enforced AT the mutation boundary, verified on a real replica set
 * (MongoDB transactions available).
 *
 * A lease takeover mid-transaction must abort the whole financial mutation:
 * no cancellation, no compensation voucher, no restored value. This is the
 * guarantee that a separate preliminary ownership check cannot give.
 *
 * Run: node --test scripts/reservationCreditApprovalTransactions.test.cjs
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryReplSet } = require('mongodb-memory-server');

const Cabin = require('../models/Cabin');
const Booking = require('../models/Booking');
const BookingInstallment = require('../models/BookingInstallment');
const GiftVoucher = require('../models/GiftVoucher');
const ReservationCreditRequest = require('../models/ReservationCreditRequest');
const CancellationPolicy = require('../models/CancellationPolicy');
const { formatSofiaDateOnly } = require('../utils/dateTime');
const {
  seedDefaultCancellationPolicies,
  seedWinterPolicyV3,
  seedWinterConfig
} = require('./testHelpers/cancellationPolicyFixture.cjs');

const { approveReservationCreditRequest } = require('../services/creditRequests/reservationCreditApprovalService');
const { canUseMongoTransactions } = require('../utils/mongoTransactions');
const emailService = require('../services/emailService');

let replSet;

function daysFromNow(n) {
  const d = new Date();
  d.setDate(d.getDate() + n);
  return d;
}

async function createCabin(slug, propertyKind) {
  return Cabin.create({
    name: slug,
    description: 'd',
    location: 'Test',
    capacity: 2,
    minGuests: 1,
    pricePerNight: 100,
    minNights: 1,
    imageUrl: 'https://example.com/cabin.jpg',
    propertyKind,
    slug
  });
}

async function makeBooking(overrides = {}) {
  return Booking.create({
    totalPrice: 200,
    guestInfo: { firstName: 'Ada', lastName: 'Guest', email: 'ada@example.test', phone: '+359811111111' },
    checkIn: daysFromNow(30),
    checkOut: daysFromNow(33),
    adults: 2,
    children: 0,
    status: 'confirmed',
    stripePaidAmountCents: 20000,
    ...overrides
  });
}

async function createPendingRequest(booking) {
  return ReservationCreditRequest.create({
    bookingId: booking._id,
    status: 'pending',
    requestedBy: booking.guestInfo.email
  });
}

test.before(async () => {
  process.env.RESERVATION_CREDIT_REQUESTS_ENABLED = '1';
  process.env.WINTER_OPERATIONS_ENABLED = '1';
  process.env.RESERVATION_CREDIT_APPROVAL_ENABLED = '1';
  replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(replSet.getUri());
  await Promise.all([
    Cabin.syncIndexes(),
    Booking.syncIndexes(),
    BookingInstallment.syncIndexes(),
    GiftVoucher.syncIndexes(),
    ReservationCreditRequest.syncIndexes()
  ]);
  await seedDefaultCancellationPolicies();
  await seedWinterPolicyV3({ status: 'active' });
  const window = {
    startsOn: formatSofiaDateOnly(daysFromNow(-10)),
    endsOn: formatSofiaDateOnly(daysFromNow(120))
  };
  await seedWinterConfig({ destinationKey: 'cabin', overrides: { creditRequestsEnabled: true }, ...window });
  await seedWinterConfig({ destinationKey: 'valley', overrides: { creditRequestsEnabled: true }, ...window });
});

test.after(async () => {
  await mongoose.disconnect();
  await replSet.stop();
});

test.beforeEach(async () => {
  await Promise.all([
    Cabin.deleteMany({}),
    Booking.deleteMany({}),
    BookingInstallment.deleteMany({}),
    GiftVoucher.deleteMany({}),
    ReservationCreditRequest.deleteMany({})
  ]);
  emailService.sendEmail = async () => ({ success: true, method: 'test-stub' });
});

test('replica set is available for transactions', async () => {
  assert.equal(await canUseMongoTransactions(), true);
});

test('a lease takeover mid-transaction aborts the whole financial mutation', async () => {
  const cabin = await createCabin('the-cabin', 'cabin');
  const booking = await makeBooking({ cabinId: cabin._id });
  const request = await createPendingRequest(booking);

  // Another worker takes over the lease from inside the Stripe invoice call,
  // which runs inside the cancellation transaction.
  const stripe = {
    invoices: {
      retrieve: async () => {
        await ReservationCreditRequest.updateOne(
          { _id: request._id },
          { $set: { processingFence: 999, processingOwner: 'other-worker' } }
        );
        return { id: 'in_test_1', status: 'open' };
      },
      voidInvoice: async () => ({ id: 'in_test_1', status: 'void' }),
      del: async () => ({ id: 'in_test_1', deleted: true })
    }
  };

  await BookingInstallment.create({
    bookingId: booking._id,
    sequence: 1,
    amountCents: 10000,
    currency: 'EUR',
    amountType: 'fixed_cents',
    dueRule: 'checkout',
    dueOffsetDays: 0,
    dueAtDateOnly: '2026-01-01',
    cancellationTreatment: 'standard_policy',
    status: 'paid'
  });
  await BookingInstallment.create({
    bookingId: booking._id,
    sequence: 2,
    amountCents: 20000,
    currency: 'EUR',
    amountType: 'fixed_cents',
    dueRule: 'days_before_arrival',
    dueOffsetDays: 7,
    dueAtDateOnly: '2026-01-08',
    cancellationTreatment: 'standard_policy',
    status: 'scheduled',
    stripeInvoiceId: 'in_test_1',
    stripeInvoiceStatus: 'open'
  });

  const result = await approveReservationCreditRequest({ requestId: request._id, ctx: { actorId: 'ops-1' }, stripe });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'FENCE_LOST');

  // The transaction aborted: the booking is NOT cancelled and NO voucher exists.
  const bookingAfter = await Booking.findById(booking._id).lean();
  assert.equal(bookingAfter.status, 'confirmed');
  const issued = await GiftVoucher.find({ sourceReservationId: booking._id }).lean();
  assert.equal(issued.length, 0);
});

test('a successful conversion on a replica set issues the voucher AFTER durable cancellation', async () => {
  const cabin = await createCabin('the-cabin', 'cabin');
  const booking = await makeBooking({ cabinId: cabin._id });
  const request = await createPendingRequest(booking);

  const result = await approveReservationCreditRequest({ requestId: request._id, ctx: { actorId: 'ops-1' } });
  assert.equal(result.ok, true, JSON.stringify(result.code));

  const bookingAfter = await Booking.findById(booking._id).lean();
  assert.equal(bookingAfter.status, 'cancelled');
  // The settlement carries the code and the deferral marker is cleared.
  assert.ok(bookingAfter.cancellationSettlement?.compensationVoucherCode);
  assert.notEqual(bookingAfter.cancellationSettlement?.creditIssuancePending, true);

  const issued = await GiftVoucher.find({ sourceReservationId: booking._id }).lean();
  assert.equal(issued.length, 1);
  assert.equal(issued[0].status, 'active');
  assert.equal(issued[0].balanceRemainingCents, 20000);
});

test('a FAILED cancellation never issues a compensation voucher', async () => {
  const cabin = await createCabin('the-cabin', 'cabin');
  const booking = await makeBooking({ cabinId: cabin._id });
  const request = await createPendingRequest(booking);

  await BookingInstallment.create({
    bookingId: booking._id,
    sequence: 1,
    amountCents: 10000,
    currency: 'EUR',
    amountType: 'fixed_cents',
    dueRule: 'checkout',
    dueOffsetDays: 0,
    dueAtDateOnly: '2026-01-01',
    cancellationTreatment: 'standard_policy',
    status: 'paid'
  });
  await BookingInstallment.create({
    bookingId: booking._id,
    sequence: 2,
    amountCents: 20000,
    currency: 'EUR',
    amountType: 'fixed_cents',
    dueRule: 'days_before_arrival',
    dueOffsetDays: 7,
    dueAtDateOnly: '2026-01-08',
    cancellationTreatment: 'standard_policy',
    status: 'scheduled',
    stripeInvoiceId: 'in_fail_1',
    stripeInvoiceStatus: 'open'
  });

  // Stripe is unreachable: neutralization cannot be confirmed, so the canonical
  // cancellation fails. No voucher may be issued for this booking.
  const stripe = {
    invoices: {
      retrieve: async () => {
        throw new Error('stripe unavailable');
      }
    }
  };

  const result = await approveReservationCreditRequest({ requestId: request._id, ctx: { actorId: 'ops-1' }, stripe });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'INVOICE_NEUTRALIZATION_FAILED');

  const bookingAfter = await Booking.findById(booking._id).lean();
  assert.equal(bookingAfter.status, 'confirmed');
  const issued = await GiftVoucher.find({ sourceReservationId: booking._id }).lean();
  assert.equal(issued.length, 0, 'no voucher may exist after a failed cancellation');
});
