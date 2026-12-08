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
const GiftVoucherEvent = require('../models/GiftVoucherEvent');
const ReservationCreditRequest = require('../models/ReservationCreditRequest');
const CancellationPolicy = require('../models/CancellationPolicy');
const AuditEvent = require('../models/AuditEvent');
const AvailabilityBlock = require('../models/AvailabilityBlock');
const UnitNightClaim = require('../models/UnitNightClaim');
const CabinNightClaim = require('../models/CabinNightClaim');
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
    GiftVoucherEvent.syncIndexes(),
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
    GiftVoucherEvent.collection.deleteMany({}),
    ReservationCreditRequest.deleteMany({}),
    AuditEvent.collection.deleteMany({}),
    AvailabilityBlock.deleteMany({}),
    UnitNightClaim.deleteMany({}),
    CabinNightClaim.deleteMany({})
  ]);
  emailService.sendEmail = async () => ({ success: true, method: 'test-stub' });
});

test('replica set is available for transactions', async () => {
  assert.equal(await canUseMongoTransactions(), true);
});

test('a lease takeover mid-transaction rolls back every cancellation database side effect', async (t) => {
  const cabin = await createCabin('the-cabin', 'cabin');
  const booking = await makeBooking({ cabinId: cabin._id });
  const request = await createPendingRequest(booking);
  const savedCabinClaimMode = process.env.CABIN_NIGHT_CLAIM_MODE;
  process.env.CABIN_NIGHT_CLAIM_MODE = 'authoritative';
  t.after(() => {
    if (savedCabinClaimMode === undefined) delete process.env.CABIN_NIGHT_CLAIM_MODE;
    else process.env.CABIN_NIGHT_CLAIM_MODE = savedCabinClaimMode;
  });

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
  const outstanding = await BookingInstallment.create({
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
  const availabilityBlock = await AvailabilityBlock.create({
    cabinId: cabin._id,
    reservationId: booking._id,
    blockType: 'reservation',
    startDate: booking.checkIn,
    endDate: booking.checkOut,
    status: 'active',
    source: 'transaction-boundary-test'
  });
  const unitClaim = await UnitNightClaim.create({
    unitId: new mongoose.Types.ObjectId(),
    night: booking.checkIn,
    bookingId: booking._id,
    source: 'test'
  });
  const cabinClaim = await CabinNightClaim.create({
    cabinId: cabin._id,
    night: booking.checkIn,
    bookingId: booking._id,
    source: 'test'
  });

  const result = await approveReservationCreditRequest({ requestId: request._id, ctx: { actorId: 'ops-1' }, stripe });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'FENCE_LOST');

  // The transaction aborted: no cancellation-scoped database mutation survives.
  const bookingAfter = await Booking.findById(booking._id).lean();
  assert.equal(bookingAfter.status, 'confirmed');
  assert.equal(bookingAfter.cancellationSettlement ?? null, null);

  const installmentAfter = await BookingInstallment.findById(outstanding._id).lean();
  assert.equal(installmentAfter.status, 'scheduled');
  assert.equal(installmentAfter.stripeInvoiceStatus, 'open');

  const blockAfter = await AvailabilityBlock.findById(availabilityBlock._id).lean();
  assert.equal(blockAfter.status, 'active');
  assert.equal(blockAfter.tombstonedAt ?? null, null);
  assert.equal(blockAfter.tombstoneReason ?? null, null);

  assert.equal(
    await AuditEvent.countDocuments({
      entityId: String(booking._id),
      action: 'reservation_cancel'
    }),
    0
  );
  assert.equal(await UnitNightClaim.countDocuments({ _id: unitClaim._id }), 1);
  assert.equal(await CabinNightClaim.countDocuments({ _id: cabinClaim._id }), 1);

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

test('a transaction failure AFTER voucher creation rolls issuance back and recovery succeeds once', async (t) => {
  const cabin = await createCabin('the-cabin', 'cabin');
  const booking = await makeBooking({ cabinId: cabin._id });
  const request = await createPendingRequest(booking);

  // Fail the settlement-evidence save after the real voucher AND event inserts.
  // All three writes use the issuance transaction, so the failure must roll the
  // voucher and event back while leaving the earlier cancellation committed.
  const realBookingSave = Booking.prototype.save;
  let failEvidenceSave = true;
  Booking.prototype.save = async function patchedSave(...args) {
    if (failEvidenceSave && this.cancellationSettlement?.compensationGiftVoucherId) {
      throw new Error('forced transaction failure after voucher creation');
    }
    return realBookingSave.apply(this, args);
  };
  t.after(() => {
    Booking.prototype.save = realBookingSave;
  });

  const first = await approveReservationCreditRequest({ requestId: request._id, ctx: { actorId: 'ops-1' } });
  assert.equal(first.ok, false);
  assert.equal(first.code, 'CREDIT_ISSUANCE_FAILED');

  const afterFailure = await Booking.findById(booking._id).lean();
  assert.equal(afterFailure.status, 'cancelled');
  assert.equal(afterFailure.cancellationSettlement?.creditIssuancePending, true);
  assert.equal(await GiftVoucher.countDocuments({ sourceReservationId: booking._id }), 0);
  assert.equal(await GiftVoucherEvent.countDocuments({ type: 'compensation_issued' }), 0);

  failEvidenceSave = false;
  const second = await approveReservationCreditRequest({ requestId: request._id, ctx: { actorId: 'ops-1' } });
  assert.equal(second.ok, true, JSON.stringify(second.code));

  const bookingAfter = await Booking.findById(booking._id).lean();
  assert.equal(bookingAfter.status, 'cancelled');
  assert.equal(bookingAfter.cancellationSettlement?.creditIssuancePending, false);
  assert.ok(bookingAfter.cancellationSettlement?.compensationVoucherCode);
  const issuedAfter = await GiftVoucher.find({ sourceReservationId: booking._id }).lean();
  assert.equal(issuedAfter.length, 1);
  assert.equal(
    await GiftVoucherEvent.countDocuments({
      giftVoucherId: issuedAfter[0]._id,
      type: 'compensation_issued'
    }),
    1
  );
});

test('a crash AFTER cancellation but BEFORE issuance: creditIssuancePending is recovered', async (t) => {
  const cabin = await createCabin('the-cabin', 'cabin');
  const booking = await makeBooking({ cabinId: cabin._id });
  const request = await createPendingRequest(booking);

  // The compensation issuance fails on the FIRST attempt (after the canonical
  // cancellation has already committed).
  const voucherService = require('../services/giftVouchers/issueCancellationCompensationVoucherService');
  const realIssue = voucherService.issueCancellationCompensationVoucher;
  let failNext = true;
  voucherService.issueCancellationCompensationVoucher = async (...args) => {
    if (failNext) throw new Error('issuance failed after durable cancellation');
    return realIssue(...args);
  };
  t.after(() => {
    voucherService.issueCancellationCompensationVoucher = realIssue;
  });

  const first = await approveReservationCreditRequest({ requestId: request._id, ctx: { actorId: 'ops-1' } });
  assert.equal(first.ok, false);
  assert.equal(first.code, 'CREDIT_ISSUANCE_FAILED');

  // The cancellation IS durable, but NO voucher exists and the deferral marker
  // is still pending.
  const afterFailure = await Booking.findById(booking._id).lean();
  assert.equal(afterFailure.status, 'cancelled');
  assert.equal(afterFailure.cancellationSettlement?.creditIssuancePending, true);
  const issuedAfterFailure = await GiftVoucher.find({ sourceReservationId: booking._id }).lean();
  assert.equal(issuedAfterFailure.length, 0);

  // Recovery with a working issuer: complete the deferred issuance, persist
  // evidence, and only THEN finalize approval.
  failNext = false;
  const second = await approveReservationCreditRequest({ requestId: request._id, ctx: { actorId: 'ops-1' } });
  assert.equal(second.ok, true, JSON.stringify(second.code));

  const afterRecovery = await Booking.findById(booking._id).lean();
  assert.equal(afterRecovery.cancellationSettlement?.creditIssuancePending, false);
  assert.ok(afterRecovery.cancellationSettlement?.compensationVoucherCode);
  const issued = await GiftVoucher.find({ sourceReservationId: booking._id }).lean();
  assert.equal(issued.length, 1);
  assert.equal(issued[0].status, 'active');
  assert.equal(issued[0].balanceRemainingCents, 20000);

  const requestAfter = await ReservationCreditRequest.findById(request._id).lean();
  assert.equal(requestAfter.status, 'approved');
});
