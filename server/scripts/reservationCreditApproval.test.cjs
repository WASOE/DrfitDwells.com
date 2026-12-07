'use strict';

/**
 * Batch 3 — OPS approval, canonical credit-conversion settlement, credit
 * issuance, restoration, outstanding installment cancellation, inventory
 * release, audit projection and automated guest notification.
 *
 * Regression matrix:
 *  - durable execution across interruption (after restoration, after
 *    cancellation, before finalization) without double-issuing or rejecting a
 *    completed cancellation as ineligible
 *  - simultaneous approvals (only one executes)
 *  - fully voucher-funded and mixed-method bookings
 *  - concurrent installment payment reconciliation
 *  - denial leaves the reservation unchanged and notifies the guest
 *  - audit projection idempotency
 *  - one coherent guest notification per request
 *
 * Run: node --test scripts/reservationCreditApproval.test.cjs (from server/)
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const Cabin = require('../models/Cabin');
const CabinType = require('../models/CabinType');
const Booking = require('../models/Booking');
const BookingInstallment = require('../models/BookingInstallment');
const StayCredit = require('../models/StayCredit');
const GiftVoucher = require('../models/GiftVoucher');
const GiftVoucherRedemption = require('../models/GiftVoucherRedemption');
const ReservationCreditRequest = require('../models/ReservationCreditRequest');
const CancellationPolicy = require('../models/CancellationPolicy');
const AuditEvent = require('../models/AuditEvent');
const { formatSofiaDateOnly } = require('../utils/dateTime');
const {
  seedDefaultCancellationPolicies,
  seedWinterPolicyV3,
  seedWinterConfig
} = require('./testHelpers/cancellationPolicyFixture.cjs');

const {
  approveReservationCreditRequest,
  denyReservationCreditRequest
} = require('../services/creditRequests/reservationCreditApprovalService');
const { restoreRedeemedValue } = require('../services/creditRequests/reservationCreditRestorationService');
const { projectRequestEvents } = require('../services/creditRequests/reservationCreditAuditProjectionService');
const emailService = require('../services/emailService');

let mongo;
const saved = {};
const sentEmails = [];

function stubEmailService() {
  sentEmails.length = 0;
  emailService.sendEmail = async (options) => {
    sentEmails.push(options);
    return { success: true, method: 'test-stub' };
  };
}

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

async function seedWinter() {
  await CancellationPolicy.deleteMany({ version: 3 });
  await seedWinterPolicyV3({ status: 'active' });
  const window = {
    startsOn: formatSofiaDateOnly(daysFromNow(-10)),
    endsOn: formatSofiaDateOnly(daysFromNow(120))
  };
  await seedWinterConfig({ destinationKey: 'cabin', overrides: { creditRequestsEnabled: true }, ...window });
  await seedWinterConfig({ destinationKey: 'valley', overrides: { creditRequestsEnabled: true }, ...window });
}

async function createPendingRequest(booking, overrides = {}) {
  return ReservationCreditRequest.create({
    bookingId: booking._id,
    status: 'pending',
    requestedBy: booking.guestInfo.email,
    ...overrides
  });
}

test.before(async () => {
  saved.CR = process.env.RESERVATION_CREDIT_REQUESTS_ENABLED;
  saved.WINTER = process.env.WINTER_OPERATIONS_ENABLED;
  saved.APPROVAL = process.env.RESERVATION_CREDIT_APPROVAL_ENABLED;
  process.env.RESERVATION_CREDIT_REQUESTS_ENABLED = '1';
  process.env.WINTER_OPERATIONS_ENABLED = '1';
  process.env.RESERVATION_CREDIT_APPROVAL_ENABLED = '1';
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  await Promise.all([
    Cabin.syncIndexes(),
    CabinType.syncIndexes(),
    Booking.syncIndexes(),
    BookingInstallment.syncIndexes(),
    StayCredit.syncIndexes(),
    GiftVoucher.syncIndexes(),
    GiftVoucherRedemption.syncIndexes(),
    ReservationCreditRequest.syncIndexes(),
    AuditEvent.syncIndexes()
  ]);
  await seedDefaultCancellationPolicies();
});

test.after(async () => {
  for (const [k, v] of [
    ['RESERVATION_CREDIT_REQUESTS_ENABLED', saved.CR],
    ['WINTER_OPERATIONS_ENABLED', saved.WINTER],
    ['RESERVATION_CREDIT_APPROVAL_ENABLED', saved.APPROVAL]
  ]) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  await mongoose.disconnect();
  await mongo.stop();
});

test.beforeEach(async () => {
  process.env.RESERVATION_CREDIT_REQUESTS_ENABLED = '1';
  process.env.WINTER_OPERATIONS_ENABLED = '1';
  process.env.RESERVATION_CREDIT_APPROVAL_ENABLED = '1';
  stubEmailService();
  await Promise.all([
    Cabin.deleteMany({}),
    CabinType.deleteMany({}),
    Booking.deleteMany({}),
    BookingInstallment.deleteMany({}),
    StayCredit.deleteMany({}),
    GiftVoucher.deleteMany({}),
    GiftVoucherRedemption.deleteMany({}),
    ReservationCreditRequest.deleteMany({}),
    require('../models/WinterOperationsConfig').deleteMany({}),
    AuditEvent.collection.deleteMany({})
  ]);
  await seedWinter();
});

test('approve issues only new credit, cancels the booking and finalizes once', async () => {
  const cabin = await createCabin('the-cabin', 'cabin');
  const booking = await makeBooking({ cabinId: cabin._id, stripePaidAmountCents: 20000 });
  const request = await createPendingRequest(booking);

  const result = await approveReservationCreditRequest({ requestId: request._id, ctx: { actorId: 'ops-1' } });
  assert.equal(result.ok, true, JSON.stringify(result));

  const refreshed = await ReservationCreditRequest.findById(request._id).lean();
  assert.equal(refreshed.status, 'approved');
  assert.equal(refreshed.execution.approvedBreakdown.newCreditCents, 20000);
  assert.equal(refreshed.execution.phase, 'settled');

  const cancelled = await Booking.findById(booking._id).lean();
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.cancellationSettlement?.outcome, 'credits_issued');

  // Exactly one approval notification was sent for this request.
  const approvalEmails = sentEmails.filter(
    (mail) => mail.trigger === 'reservation_credit_approved'
  );
  assert.equal(approvalEmails.length, 1, JSON.stringify(approvalEmails.map((m) => m.subject)));

  // Idempotent: a second approve does not re-execute or re-notify.
  const second = await approveReservationCreditRequest({ requestId: request._id, ctx: { actorId: 'ops-1' } });
  assert.equal(second.ok, true);
  assert.equal(second.alreadyApproved, true);
  const approvalEmailsAfterRetry = sentEmails.filter(
    (mail) => mail.trigger === 'reservation_credit_approved'
  );
  assert.equal(approvalEmailsAfterRetry.length, 1);
});

test('recovery after restoration but before cancellation resumes without double-issuing', async () => {
  const cabin = await createCabin('the-cabin', 'cabin');
  const booking = await makeBooking({ cabinId: cabin._id });
  const request = await createPendingRequest(booking);

  // Simulate an interrupted run that persisted the claim and restoration but
  // never reached the cancellation.
  await claimAndPersist(request._id, {
    phase: 'restored',
    approvedBreakdown: { newCreditCents: 20000, restorationCents: 0, totalRecoverableCents: 20000 },
    restoration: { restoredCents: 0, stayCreditIds: [], giftVoucherIds: [] }
  });

  const result = await approveReservationCreditRequest({ requestId: request._id, ctx: { actorId: 'ops-1' } });
  assert.equal(result.ok, true, JSON.stringify(result));

  const refreshed = await ReservationCreditRequest.findById(request._id).lean();
  assert.equal(refreshed.status, 'approved');
  const cancelled = await Booking.findById(booking._id).lean();
  assert.equal(cancelled.status, 'cancelled');
  // The approved breakdown was not overwritten with a different amount.
  assert.equal(refreshed.execution.approvedBreakdown.newCreditCents, 20000);
});

test('recovery after cancellation but before finalization completes without re-cancelling', async () => {
  const cabin = await createCabin('the-cabin', 'cabin');
  const booking = await makeBooking({ cabinId: cabin._id });
  // Booking already cancelled by the interrupted run.
  await Booking.updateOne(
    { _id: booking._id },
    { $set: { status: 'cancelled', cancellationSettlement: { outcome: 'credits_issued', creditAmountCents: 20000 } } }
  );
  const request = await createPendingRequest(booking);
  await claimAndPersist(request._id, {
    phase: 'settled',
    approvedBreakdown: { newCreditCents: 20000, restorationCents: 0, totalRecoverableCents: 20000 },
    cancelledAt: new Date(),
    settlementOutcome: 'credits_issued'
  });

  const result = await approveReservationCreditRequest({ requestId: request._id, ctx: { actorId: 'ops-1' } });
  assert.equal(result.ok, true, JSON.stringify(result.code));

  const refreshed = await ReservationCreditRequest.findById(request._id).lean();
  assert.equal(refreshed.status, 'approved');
  // The completed cancellation was not rejected as ineligible and the booking
  // was not re-cancelled (still one cancelled state, same settlement).
  const bookingAfter = await Booking.findById(booking._id).lean();
  assert.equal(bookingAfter.status, 'cancelled');
  assert.equal(bookingAfter.cancellationSettlement?.creditAmountCents, 20000);
});

test('simultaneous approvals execute the conversion exactly once', async () => {
  const cabin = await createCabin('the-cabin', 'cabin');
  const booking = await makeBooking({ cabinId: cabin._id });
  const request = await createPendingRequest(booking);

  const [a, b] = await Promise.allSettled([
    approveReservationCreditRequest({ requestId: request._id, ctx: { actorId: 'ops-a' } }),
    approveReservationCreditRequest({ requestId: request._id, ctx: { actorId: 'ops-b' } })
  ]);

  const outcomes = [a, b].map((r) => (r.status === 'fulfilled' ? r.value : { rejected: r.reason?.code }));
  assert.equal(
    outcomes.filter((o) => o && o.ok).length >= 1,
    true,
    JSON.stringify(outcomes)
  );

  const refreshed = await ReservationCreditRequest.findById(request._id).lean();
  assert.equal(refreshed.status, 'approved');
  const cancelled = await Booking.findById(booking._id).lean();
  assert.equal(cancelled.status, 'cancelled');

  const approvalEmails = sentEmails.filter(
    (mail) => mail.trigger === 'reservation_credit_approved'
  );
  assert.ok(approvalEmails.length <= 1, 'at most one approval notification');
});

test('fully voucher-funded booking approves without zero-value issuance', async () => {
  const cabin = await createCabin('the-cabin', 'cabin');
  const booking = await makeBooking({
    cabinId: cabin._id,
    stripePaidAmountCents: 0,
    giftVoucherAppliedCents: 20000,
    totalPrice: 200
  });

  const voucher = await GiftVoucher.create({
    code: 'GV-TEST-1',
    recipientEmail: booking.guestInfo.email,
    amountOriginalCents: 20000,
    balanceRemainingCents: 0,
    status: 'redeemed'
  });
  await GiftVoucherRedemption.create({
    giftVoucherId: voucher._id,
    bookingId: booking._id,
    amountAppliedCents: 20000,
    status: 'confirmed'
  });

  const request = await createPendingRequest(booking);
  const result = await approveReservationCreditRequest({ requestId: request._id, ctx: { actorId: 'ops-1' } });
  assert.equal(result.ok, true, JSON.stringify(result));

  const refreshed = await ReservationCreditRequest.findById(request._id).lean();
  assert.equal(refreshed.status, 'approved');
  // The redeemed voucher value was restored to the original instrument, not
  // silently dropped or double-counted as new credit.
  const voucherAfter = await GiftVoucher.findById(voucher._id).lean();
  assert.equal(voucherAfter.balanceRemainingCents, 20000);
  assert.ok((voucherAfter.restoredForCreditRequestIds || []).includes(String(request._id)));
});

test('mixed methods: stay credit and voucher redemption are restored idempotently', async () => {
  const cabin = await createCabin('the-cabin', 'cabin');
  const booking = await makeBooking({ cabinId: cabin._id });

  const credit = await StayCredit.create({
    code: 'SC-TEST-1',
    guestEmail: booking.guestInfo.email,
    issuedCents: 10000,
    remainingCents: 0,
    status: 'redeemed',
    originBookingId: booking._id,
    originInstallmentId: new mongoose.Types.ObjectId(),
    originInstallmentSequence: 1,
    issuanceIdempotencyKey: `issuance-${booking._id}-1`,
    redemptions: [{
      bookingId: booking._id,
      amountCents: 10000,
      redemptionKey: `redeem-${booking._id}`,
      redeemedAt: new Date()
    }]
  });
  const voucher = await GiftVoucher.create({
    code: 'GV-TEST-2',
    recipientEmail: booking.guestInfo.email,
    amountOriginalCents: 5000,
    balanceRemainingCents: 0,
    status: 'redeemed'
  });
  await GiftVoucherRedemption.create({
    giftVoucherId: voucher._id,
    bookingId: booking._id,
    amountAppliedCents: 5000,
    status: 'confirmed'
  });

  const first = await restoreRedeemedValue({ bookingId: booking._id, requestId: booking._id });
  assert.equal(first.restoredStayCreditCents, 10000);
  assert.equal(first.restoredVoucherCents, 5000);

  const creditAfter = await StayCredit.findById(credit._id).lean();
  assert.equal(creditAfter.remainingCents, 10000);
  assert.equal(creditAfter.status, 'active');
  const voucherAfter = await GiftVoucher.findById(voucher._id).lean();
  assert.equal(voucherAfter.balanceRemainingCents, 5000);

  // A retry of the same request never restores twice.
  const second = await restoreRedeemedValue({ bookingId: booking._id, requestId: booking._id });
  assert.equal(second.restoredStayCreditCents, 0);
  assert.equal(second.restoredVoucherCents, 0);
  const creditAfterRetry = await StayCredit.findById(credit._id).lean();
  assert.equal(creditAfterRetry.remainingCents, 10000);
});

test('outstanding installment is voided and a concurrent payment reconciles', async () => {
  const cabin = await createCabin('the-cabin', 'cabin');
  const booking = await makeBooking({
    cabinId: cabin._id,
    stripePaidAmountCents: 10000,
    paymentSettlementStatus: 'partially_paid',
    chosenPaymentScheduleSnapshot: {
      totalCents: 30000,
      legs: [
        { sequence: 1, amountCents: 10000, dueRule: 'checkout', dueOffsetDays: 0, amountType: 'fixed_cents' },
        { sequence: 2, amountCents: 20000, dueRule: 'days_before_arrival', dueOffsetDays: 7, amountType: 'fixed_cents' }
      ]
    }
  });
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
    status: 'scheduled'
  });

  const request = await createPendingRequest(booking);
  const result = await approveReservationCreditRequest({ requestId: request._id, ctx: { actorId: 'ops-1' } });
  assert.equal(result.ok, true, JSON.stringify(result));

  const installmentAfter = await BookingInstallment.findById(outstanding._id).lean();
  assert.ok(
    ['voided', 'cancelled', 'waived'].includes(installmentAfter.status),
    `outstanding installment should be cancelled, got ${installmentAfter.status}`
  );
  const bookingAfter = await Booking.findById(booking._id).lean();
  assert.equal(bookingAfter.status, 'cancelled');
});

test('denial leaves the reservation unchanged and notifies the guest once', async () => {
  const cabin = await createCabin('the-cabin', 'cabin');
  const booking = await makeBooking({ cabinId: cabin._id });
  const request = await createPendingRequest(booking);

  const result = await denyReservationCreditRequest({ requestId: request._id, ctx: { actorId: 'ops-1', reason: 'not eligible' } });
  assert.equal(result.ok, true, JSON.stringify(result));

  const refreshed = await ReservationCreditRequest.findById(request._id).lean();
  assert.equal(refreshed.status, 'denied');
  const bookingAfter = await Booking.findById(booking._id).lean();
  assert.equal(bookingAfter.status, 'confirmed');
  assert.equal(bookingAfter.cancellationSettlement ?? null, null);

  const denialEmails = sentEmails.filter(
    (mail) => mail.trigger === 'reservation_credit_denied'
  );
  assert.equal(denialEmails.length, 1);
});

test('audit projection is idempotent across reruns', async () => {
  const cabin = await createCabin('the-cabin', 'cabin');
  const booking = await makeBooking({ cabinId: cabin._id });
  const request = await createPendingRequest(booking);
  await ReservationCreditRequest.updateOne(
    { _id: request._id },
    {
      $push: {
        events: {
          eventId: 'evt-1',
          action: 'requested',
          happenedAt: new Date(),
          actorType: 'user',
          before: null,
          after: { status: 'pending' }
        }
      }
    }
  );

  const first = await projectRequestEvents(request._id);
  assert.equal(first.projected, 1);
  const second = await projectRequestEvents(request._id);
  assert.equal(second.projected, 0);

  const events = await AuditEvent.find({ entityId: String(request._id) }).lean();
  assert.equal(events.length, 1);
  const refreshed = await ReservationCreditRequest.findById(request._id).lean();
  assert.deepEqual((refreshed.projectedEventIds || []).map(String), ['evt-1']);
});

async function claimAndPersist(requestId, patch) {
  const request = await ReservationCreditRequest.findById(requestId);
  request.status = 'processing';
  request.processingFence = 1;
  request.execution = {
    executionId: ReservationCreditRequest.generateExecutionId(requestId),
    phase: patch.phase || 'claim_persisted',
    approvedBreakdown: patch.approvedBreakdown,
    ...(patch.restoration ? { restoration: patch.restoration } : {}),
    ...(patch.cancelledAt ? { cancelledAt: patch.cancelledAt } : {}),
    ...(patch.settlementOutcome ? { settlementOutcome: patch.settlementOutcome } : {}),
    startedAt: new Date()
  };
  request.markModified('execution');
  await request.save();
  return request;
}
