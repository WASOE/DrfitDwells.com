'use strict';

/**
 * Batch 3 — OPS approval, canonical credit-conversion settlement, credit
 * issuance, restoration, outstanding installment cancellation, inventory
 * release, audit projection and automated guest notification.
 *
 * Regression matrix (PR #90 audit):
 *  - exclusive processing ownership: an active lease is never reused; all
 *    progress writes and financial mutations are fenced
 *  - actual concurrent execution: exactly one worker executes
 *  - expired-lease recovery after a crash between each individual mutation
 *  - Stripe invoice neutralization failures fail closed (needs_review)
 *  - concurrent installment payments fail closed without leaking local
 *    cancellation mutations from the aborted transaction
 *  - durable execution-specific evidence before treating an existing
 *    cancellation as executed (a foreign cancellation is never claimed)
 *  - atomic instrument restoration with cumulative results across retries
 *  - issuance-limit validation (below-€100 credit) before any mutation
 *  - durable, idempotent notification and audit recovery with usable codes
 *
 * Run: node --test scripts/reservationCreditApproval.test.cjs (from server/)
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryReplSet } = require('mongodb-memory-server');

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

/**
 * Simulate a CRASHED prior worker: the request is `processing` with the given
 * durable execution progress and an EXPIRED lease (the realistic recovery
 * precondition). `activeLease: true` simulates a worker still running.
 */
async function simulateCrashedWorker(requestId, patch, { activeLease = false } = {}) {
  const request = await ReservationCreditRequest.findById(requestId);
  const now = new Date();
  request.status = 'processing';
  request.processingFence = 1;
  request.processingOwner = patch.owner || 'crashed-worker';
  request.processingClaimedAt = now;
  request.processingLeaseExpiresAt = activeLease
    ? new Date(now.getTime() + 10 * 60 * 1000)
    : new Date(now.getTime() - 60 * 1000);
  request.executionId = ReservationCreditRequest.generateExecutionId(requestId);
  request.execution = {
    executionId: request.executionId,
    phase: patch.phase || 'claim_persisted',
    ...(patch.approvedBreakdown ? { approvedBreakdown: patch.approvedBreakdown } : {}),
    ...(patch.restoration ? { restoration: patch.restoration } : {}),
    ...(patch.cancelledAt ? { cancelledAt: patch.cancelledAt } : {}),
    ...(patch.settlementOutcome ? { settlementOutcome: patch.settlementOutcome } : {}),
    ...(patch.compensationVoucherCode ? { compensationVoucherCode: patch.compensationVoucherCode } : {}),
    ...(patch.notification ? { notification: patch.notification } : {}),
    startedAt: now
  };
  request.markModified('execution');
  await request.save();
  return request;
}

function makeStripeInvoiceClient(invoiceStatus, { retrieveError = false } = {}) {
  return {
    invoices: {
      retrieve: async () => {
        if (retrieveError) throw new Error('stripe unavailable');
        return { id: 'in_test_1', status: invoiceStatus };
      },
      voidInvoice: async () => ({ id: 'in_test_1', status: 'void' }),
      del: async () => ({ id: 'in_test_1', deleted: true })
    }
  };
}

test.before(async () => {
  saved.CR = process.env.RESERVATION_CREDIT_REQUESTS_ENABLED;
  saved.WINTER = process.env.WINTER_OPERATIONS_ENABLED;
  saved.APPROVAL = process.env.RESERVATION_CREDIT_APPROVAL_ENABLED;
  process.env.RESERVATION_CREDIT_REQUESTS_ENABLED = '1';
  process.env.WINTER_OPERATIONS_ENABLED = '1';
  process.env.RESERVATION_CREDIT_APPROVAL_ENABLED = '1';
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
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

// ---------------------------------------------------------------------------
// Happy path + idempotency
// ---------------------------------------------------------------------------

test('approve issues only new credit, cancels the booking, notifies once with a usable code', async () => {
  const cabin = await createCabin('the-cabin', 'cabin');
  const booking = await makeBooking({ cabinId: cabin._id, stripePaidAmountCents: 20000 });
  const request = await createPendingRequest(booking);

  const result = await approveReservationCreditRequest({ requestId: request._id, ctx: { actorId: 'ops-1' } });
  assert.equal(result.ok, true, JSON.stringify(result));

  const refreshed = await ReservationCreditRequest.findById(request._id).lean();
  assert.equal(refreshed.status, 'approved');
  assert.equal(refreshed.execution.approvedBreakdown.newCreditCents, 20000);

  const cancelled = await Booking.findById(booking._id).lean();
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.cancellationSettlement?.internalCreditConversion, true);
  assert.equal(cancelled.cancellationSettlement?.creditAmountCents, 20000);

  // The durable cancellation evidence is exactly what recovery will check.
  assert.equal(refreshed.execution.phase, 'settled');

  const approvalEmails = sentEmails.filter((mail) => mail.trigger === 'reservation_credit_approved');
  assert.equal(approvalEmails.length, 1, JSON.stringify(approvalEmails.map((m) => m.subject)));

  // The email contains a usable credit code (not just an internal id).
  const voucher = await GiftVoucher.findOne({ sourceReservationId: booking._id }).lean();
  assert.ok(voucher, 'compensation voucher issued');
  assert.ok(
    (approvalEmails[0].text || '').includes(String(voucher.code).toUpperCase()),
    'approval email includes the voucher code'
  );
  assert.equal(refreshed.execution.notification.status, 'sent');

  // Idempotent: a second approve neither re-executes nor re-notifies.
  const second = await approveReservationCreditRequest({ requestId: request._id, ctx: { actorId: 'ops-1' } });
  assert.equal(second.ok, true);
  assert.equal(second.alreadyApproved, true);
  assert.equal(
    sentEmails.filter((mail) => mail.trigger === 'reservation_credit_approved').length,
    1
  );
});

// ---------------------------------------------------------------------------
// Exclusive ownership (correction 1)
// ---------------------------------------------------------------------------

test('an active processing lease is never reused by another worker', async () => {
  const cabin = await createCabin('the-cabin', 'cabin');
  const booking = await makeBooking({ cabinId: cabin._id });
  const request = await createPendingRequest(booking);

  // A worker is mid-execution with an ACTIVE lease.
  await simulateCrashedWorker(
    request._id,
    {
      phase: 'restored',
      approvedBreakdown: { newCreditCents: 20000, restorationCents: 0, totalRecoverableCents: 20000 }
    },
    { activeLease: true }
  );

  const result = await approveReservationCreditRequest({ requestId: request._id, ctx: { actorId: 'ops-other' } });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'LEASE_ACTIVE');

  // Nothing was mutated by the second worker.
  const bookingAfter = await Booking.findById(booking._id).lean();
  assert.equal(bookingAfter.status, 'confirmed');
  const requestAfter = await ReservationCreditRequest.findById(request._id).lean();
  assert.equal(requestAfter.status, 'processing');
  assert.equal(requestAfter.processingOwner, 'crashed-worker');
  assert.equal(sentEmails.length, 0);
});

test('actual concurrent approvals: exactly one worker executes the conversion', async () => {
  const cabin = await createCabin('the-cabin', 'cabin');
  const booking = await makeBooking({ cabinId: cabin._id });
  const request = await createPendingRequest(booking);

  const outcomes = await Promise.allSettled([
    approveReservationCreditRequest({ requestId: request._id, ctx: { actorId: 'ops-a' } }),
    approveReservationCreditRequest({ requestId: request._id, ctx: { actorId: 'ops-b' } })
  ]);

  const results = outcomes.map((r) => (r.status === 'fulfilled' ? r.value : { ok: false, code: r.reason?.code }));
  const winners = results.filter((r) => r && r.ok);
  assert.equal(winners.length, 1, JSON.stringify(results.map((r) => ({ ok: r.ok, code: r.code }))));

  const refreshed = await ReservationCreditRequest.findById(request._id).lean();
  assert.equal(refreshed.status, 'approved');
  const cancelled = await Booking.findById(booking._id).lean();
  assert.equal(cancelled.status, 'cancelled');
  // One settlement, one notification.
  assert.equal(sentEmails.filter((m) => m.trigger === 'reservation_credit_approved').length, 1);
});

// ---------------------------------------------------------------------------
// Expired-lease recovery after crashes between individual mutations
// ---------------------------------------------------------------------------

test('crash after claim (before restoration): recovery completes without double effects', async () => {
  const cabin = await createCabin('the-cabin', 'cabin');
  const booking = await makeBooking({ cabinId: cabin._id });
  const request = await createPendingRequest(booking);
  await simulateCrashedWorker(request._id, {
    phase: 'claim_persisted',
    approvedBreakdown: { newCreditCents: 20000, restorationCents: 0, totalRecoverableCents: 20000 }
  });

  const result = await approveReservationCreditRequest({ requestId: request._id, ctx: { actorId: 'ops-1' } });
  assert.equal(result.ok, true, JSON.stringify(result.code));

  const refreshed = await ReservationCreditRequest.findById(request._id).lean();
  assert.equal(refreshed.status, 'approved');
  const cancelled = await Booking.findById(booking._id).lean();
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(sentEmails.filter((m) => m.trigger === 'reservation_credit_approved').length, 1);
});

test('crash after restoration (before cancellation): cumulative restoration is preserved', async () => {
  const cabin = await createCabin('the-cabin', 'cabin');
  // €120 settled cash + €80 redeemed voucher ⇒ new credit €120, restoration €80.
  const booking = await makeBooking({
    cabinId: cabin._id,
    stripePaidAmountCents: 12000,
    giftVoucherAppliedCents: 8000
  });

  // A redeemed voucher that the crashed worker already restored.
  const voucher = await GiftVoucher.create({
    code: 'GV-RESTORE-1',
    recipientEmail: booking.guestInfo.email,
    amountOriginalCents: 8000,
    balanceRemainingCents: 8000,
    status: 'active',
    restoredForCreditRequestIds: []
  });
  await GiftVoucherRedemption.create({
    giftVoucherId: voucher._id,
    bookingId: booking._id,
    amountAppliedCents: 8000,
    status: 'confirmed'
  });

  const request = await createPendingRequest(booking);

  // Simulate the restoration having already been applied by the prior run for
  // THIS credit request, including the ACTUAL restored-amount evidence recorded
  // on the instrument.
  await GiftVoucher.updateOne(
    { _id: voucher._id },
    {
      $set: {
        balanceRemainingCents: 8000,
        restoredForCreditRequestIds: [String(request._id)],
        restoredForCreditRequests: [
          { requestId: String(request._id), amountCents: 8000, restoredAt: new Date() }
        ]
      }
    }
  );

  await simulateCrashedWorker(request._id, {
    phase: 'restored',
    approvedBreakdown: {
      newCreditCents: 12000,
      restorationCents: 8000,
      totalRecoverableCents: 20000,
      financialFingerprint: {
        settledCashCents: 12000,
        redeemedVoucherCents: 8000,
        redeemedStayCreditCents: 0,
        confirmedRefundCents: 0,
        priorIssuanceCents: 0
      }
    },
    restoration: {
      restoredCents: 8000,
      stayCreditIds: [],
      giftVoucherIds: [String(voucher._id)],
      stayCreditCodes: [],
      giftVoucherCodes: ['GV-RESTORE-1']
    }
  });

  const result = await approveReservationCreditRequest({ requestId: request._id, ctx: { actorId: 'ops-1' } });
  assert.equal(result.ok, true, JSON.stringify(result.code));

  const refreshed = await ReservationCreditRequest.findById(request._id).lean();
  assert.equal(refreshed.status, 'approved');
  // Cumulative restoration result preserved across the retry.
  assert.equal(refreshed.execution.restoration.restoredCents, 8000);
  assert.deepEqual(refreshed.execution.restoration.giftVoucherIds, [String(voucher._id)]);

  const cancelled = await Booking.findById(booking._id).lean();
  assert.equal(cancelled.status, 'cancelled');
});

test('crash after cancellation (before finalize): real execution evidence completes the run', async () => {
  const cabin = await createCabin('the-cabin', 'cabin');
  const booking = await makeBooking({ cabinId: cabin._id });
  const request = await createPendingRequest(booking);

  // Execute the REAL canonical cancellation via the orchestrator. The booking
  // now carries a real settlement with a real executionId and credit code.
  const first = await approveReservationCreditRequest({ requestId: request._id, ctx: { actorId: 'ops-1' } });
  assert.equal(first.ok, true, JSON.stringify(first.code));
  const settled = await Booking.findById(booking._id).lean();
  assert.equal(settled.status, 'cancelled');
  const executionId = settled.cancellationSettlement?.executionId;
  assert.ok(executionId);

  // Simulate a crash BEFORE finalize: rewind only the REQUEST's processing
  // state (expired lease) while keeping the real financial execution intact.
  const emailsBeforeRetry = sentEmails.length;
  await simulateCrashedWorker(request._id, {
    phase: 'settled',
    approvedBreakdown: {
      newCreditCents: 20000,
      restorationCents: 0,
      totalRecoverableCents: 20000,
      financialFingerprint: {
        settledCashCents: 20000,
        redeemedVoucherCents: 0,
        redeemedStayCreditCents: 0,
        confirmedRefundCents: 0,
        priorIssuanceCents: 0
      }
    }
  });

  const second = await approveReservationCreditRequest({ requestId: request._id, ctx: { actorId: 'ops-1' } });
  assert.equal(second.ok, true, JSON.stringify(second.code));

  const refreshed = await ReservationCreditRequest.findById(request._id).lean();
  assert.equal(refreshed.status, 'approved');
  const bookingAfter = await Booking.findById(booking._id).lean();
  assert.equal(bookingAfter.cancellationSettlement?.creditAmountCents, 20000);
  assert.equal(String(bookingAfter.cancellationSettlement?.executionId), String(executionId));

  // No second voucher was issued, and the code recovered from the real
  // settlement evidence is exactly what the guest receives.
  const issued = await GiftVoucher.find({ sourceReservationId: booking._id }).lean();
  assert.equal(issued.length, 1);
  const recoveredEmails = sentEmails.slice(emailsBeforeRetry).filter((m) => m.trigger === 'reservation_credit_approved');
  assert.equal(recoveredEmails.length, 1);
  assert.ok((recoveredEmails[0].text || '').includes(String(issued[0].code).toUpperCase()));
});

test('a cancellation from ANOTHER flow is never claimed as this execution (fails closed)', async () => {
  const cabin = await createCabin('the-cabin', 'cabin');
  const booking = await makeBooking({ cabinId: cabin._id });
  // Cancelled outside the conversion flow: no internal marker, different amount.
  await Booking.updateOne(
    { _id: booking._id },
    {
      $set: {
        status: 'cancelled',
        cancellationSettlement: { outcome: 'payment_retained', reason: 'guest self-cancel' }
      }
    }
  );
  const request = await createPendingRequest(booking);
  await simulateCrashedWorker(request._id, {
    phase: 'restored',
    approvedBreakdown: { newCreditCents: 20000, restorationCents: 0, totalRecoverableCents: 20000 }
  });

  const result = await approveReservationCreditRequest({ requestId: request._id, ctx: { actorId: 'ops-1' } });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'CANCELLED_BY_OTHER_FLOW');
  assert.equal(result.status, 'needs_review');

  const refreshed = await ReservationCreditRequest.findById(request._id).lean();
  assert.equal(refreshed.status, 'needs_review');
  assert.equal(refreshed.execution.blockedCode, 'CANCELLED_BY_OTHER_FLOW');
  // No new credit was issued and no notification sent.
  const vouchers = await GiftVoucher.find({ sourceReservationId: booking._id }).lean();
  assert.equal(vouchers.length, 0);
  assert.equal(sentEmails.filter((m) => m.trigger === 'reservation_credit_approved').length, 0);
});

// ---------------------------------------------------------------------------
// Stripe invoice neutralization fails closed (correction 2)
// ---------------------------------------------------------------------------

async function bookingWithOutstandingInvoice(cabin, overrides = {}) {
  const booking = await makeBooking({
    cabinId: cabin._id,
    stripePaidAmountCents: 10000,
    paymentSettlementStatus: 'partially_paid',
    chosenPaymentScheduleSnapshot: { totalCents: 30000, legs: [] },
    ...overrides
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
    status: 'scheduled',
    stripeInvoiceId: 'in_test_1',
    stripeInvoiceStatus: 'open'
  });
  return { booking, outstanding };
}

test('unsuccessful Stripe invoice neutralization fails closed into needs_review', async () => {
  const cabin = await createCabin('the-cabin', 'cabin');
  const { booking, outstanding } = await bookingWithOutstandingInvoice(cabin);
  const request = await createPendingRequest(booking);

  // Stripe is unreachable: neutralization cannot be confirmed.
  const stripe = makeStripeInvoiceClient(null, { retrieveError: true });
  const result = await approveReservationCreditRequest({
    requestId: request._id,
    ctx: { actorId: 'ops-1' },
    stripe
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'INVOICE_NEUTRALIZATION_FAILED');
  assert.equal(result.status, 'needs_review');

  // The booking was NOT cancelled and the installment was NOT voided locally.
  const bookingAfter = await Booking.findById(booking._id).lean();
  assert.equal(bookingAfter.status, 'confirmed');
  const installmentAfter = await BookingInstallment.findById(outstanding._id).lean();
  assert.equal(installmentAfter.status, 'scheduled');
  const refreshed = await ReservationCreditRequest.findById(request._id).lean();
  assert.equal(refreshed.execution.blockedCode, 'INVOICE_NEUTRALIZATION_FAILED');
});

test('an installment with a real invoice but no Stripe client fails closed', async () => {
  const cabin = await createCabin('the-cabin', 'cabin');
  const { booking, outstanding } = await bookingWithOutstandingInvoice(cabin);
  const request = await createPendingRequest(booking);

  const result = await approveReservationCreditRequest({ requestId: request._id, ctx: { actorId: 'ops-1' }, stripe: null });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'INVOICE_NEUTRALIZATION_FAILED');
  const installmentAfter = await BookingInstallment.findById(outstanding._id).lean();
  assert.equal(installmentAfter.status, 'scheduled');
});

test('a concurrently paid installment fails closed and rolls back local cancellation writes', async () => {
  const cabin = await createCabin('the-cabin', 'cabin');
  const { booking, outstanding } = await bookingWithOutstandingInvoice(cabin);
  const request = await createPendingRequest(booking);

  // The Stripe invoice was paid concurrently with the conversion.
  const stripe = makeStripeInvoiceClient('paid');
  const result = await approveReservationCreditRequest({
    requestId: request._id,
    ctx: { actorId: 'ops-1' },
    stripe
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'CONCURRENT_INSTALLMENT_PAYMENT');
  assert.equal(result.status, 'needs_review');

  // Stripe remains authoritative, but the local observation occurred inside the
  // aborted cancellation transaction. It must not survive independently of the
  // cancellation; normal webhook/operator reconciliation can record it later.
  const bookingAfter = await Booking.findById(booking._id).lean();
  assert.equal(bookingAfter.status, 'confirmed');
  assert.equal(bookingAfter.stripePaidAmountCents, 10000);
  const installmentAfter = await BookingInstallment.findById(outstanding._id).lean();
  assert.equal(installmentAfter.status, 'scheduled');
  assert.equal(installmentAfter.stripeInvoiceStatus, 'open');
});

test('successful invoice neutralization completes the conversion', async () => {
  const cabin = await createCabin('the-cabin', 'cabin');
  const { booking, outstanding } = await bookingWithOutstandingInvoice(cabin);
  const request = await createPendingRequest(booking);

  const stripe = makeStripeInvoiceClient('open');
  const result = await approveReservationCreditRequest({
    requestId: request._id,
    ctx: { actorId: 'ops-1' },
    stripe
  });
  assert.equal(result.ok, true, JSON.stringify(result.code));

  const installmentAfter = await BookingInstallment.findById(outstanding._id).lean();
  assert.equal(installmentAfter.status, 'voided');
  const bookingAfter = await Booking.findById(booking._id).lean();
  assert.equal(bookingAfter.status, 'cancelled');
  assert.deepEqual(bookingAfter.cancellationSettlement?.voidedInstallmentIds, [String(outstanding._id)]);
});

// ---------------------------------------------------------------------------
// Voucher-funded / mixed methods (restoration atomicity + cumulativity)
// ---------------------------------------------------------------------------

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
  assert.equal(refreshed.execution.approvedBreakdown.newCreditCents, 0);

  // The redeemed voucher value was restored to the original instrument.
  const voucherAfter = await GiftVoucher.findById(voucher._id).lean();
  assert.equal(voucherAfter.balanceRemainingCents, 20000);
  assert.ok((voucherAfter.restoredForCreditRequestIds || []).includes(String(request._id)));

  // No zero-value compensation voucher was issued.
  const issued = await GiftVoucher.find({ sourceReservationId: booking._id }).lean();
  assert.equal(issued.length, 0);
});

test('restoration sets balance, status and evidence atomically and preserves cumulative results', async () => {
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
  assert.equal(first.cumulativeRestoredCents, 15000);

  // Atomic: balance AND status AND evidence applied together.
  const creditAfter = await StayCredit.findById(credit._id).lean();
  assert.equal(creditAfter.remainingCents, 10000);
  assert.equal(creditAfter.status, 'active');
  assert.ok((creditAfter.restoredForCreditRequestIds || []).includes(String(booking._id)));

  // A retry restores nothing new but preserves the cumulative result.
  const second = await restoreRedeemedValue({ bookingId: booking._id, requestId: booking._id });
  assert.equal(second.restoredCents, 0);
  assert.equal(second.cumulativeRestoredCents, 15000);
  const creditAfterRetry = await StayCredit.findById(credit._id).lean();
  assert.equal(creditAfterRetry.remainingCents, 10000);
});

// ---------------------------------------------------------------------------
// Issuance-limit validation before any mutation (correction 7)
// ---------------------------------------------------------------------------

test('credit below the €100 minimum is parked for review before any mutation', async () => {
  const cabin = await createCabin('the-cabin', 'cabin');
  // The guest only paid €50 in cash: new credit would be €50 < the €100 minimum.
  const booking = await makeBooking({ cabinId: cabin._id, stripePaidAmountCents: 5000, totalPrice: 50 });
  const request = await createPendingRequest(booking);

  const result = await approveReservationCreditRequest({ requestId: request._id, ctx: { actorId: 'ops-1' } });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'NEW_CREDIT_BELOW_MINIMUM');
  assert.equal(result.status, 'needs_review');

  // No financial mutation happened at all.
  const bookingAfter = await Booking.findById(booking._id).lean();
  assert.equal(bookingAfter.status, 'confirmed');
  const issued = await GiftVoucher.find({ sourceReservationId: booking._id }).lean();
  assert.equal(issued.length, 0);
  const refreshed = await ReservationCreditRequest.findById(request._id).lean();
  assert.equal(refreshed.status, 'needs_review');
  assert.equal(refreshed.execution.blockedCode, 'NEW_CREDIT_BELOW_MINIMUM');
  assert.equal(refreshed.execution.approvedBreakdown.newCreditCents, 5000);
  assert.equal(sentEmails.length, 0);

  // Re-approving while still below the minimum does not loop or mutate.
  const again = await approveReservationCreditRequest({ requestId: request._id, ctx: { actorId: 'ops-1' } });
  assert.equal(again.ok, false);
  assert.equal(again.code, 'NEW_CREDIT_BELOW_MINIMUM');
});

// ---------------------------------------------------------------------------
// Durable notification + audit recovery (correction 6)
// ---------------------------------------------------------------------------

test('crash after finalize (before notification): real settlement evidence recovers the code once', async () => {
  const cabin = await createCabin('the-cabin', 'cabin');
  const booking = await makeBooking({ cabinId: cabin._id });
  const request = await createPendingRequest(booking);

  // Real approval: real cancellation, real issued code, notification sent.
  const first = await approveReservationCreditRequest({ requestId: request._id, ctx: { actorId: 'ops-1' } });
  assert.equal(first.ok, true, JSON.stringify(first.code));
  const issued = await GiftVoucher.find({ sourceReservationId: booking._id }).lean();
  assert.equal(issued.length, 1);

  // Simulate a crash AFTER finalize but BEFORE the send was recorded: rewind
  // only the durable notification marker to pending.
  await ReservationCreditRequest.updateOne(
    { _id: request._id },
    { $set: { 'execution.notification.status': 'pending' } }
  );
  const emailsBefore = sentEmails.length;

  const second = await approveReservationCreditRequest({ requestId: request._id, ctx: { actorId: 'ops-1' } });
  assert.equal(second.ok, true);
  assert.equal(second.alreadyApproved, true);

  // Exactly one new email, containing the REAL code recovered from the real
  // settlement evidence (not a hard-coded test value).
  const recovered = sentEmails.slice(emailsBefore).filter((m) => m.trigger === 'reservation_credit_approved');
  assert.equal(recovered.length, 1);
  assert.ok((recovered[0].text || '').includes(String(issued[0].code).toUpperCase()));
  const refreshed = await ReservationCreditRequest.findById(request._id).lean();
  assert.equal(refreshed.execution.notification.status, 'sent');

  // A further retry neither resends nor re-projects.
  await approveReservationCreditRequest({ requestId: request._id, ctx: { actorId: 'ops-1' } });
  assert.equal(sentEmails.length, emailsBefore + 1);
});

test('audit projection is idempotent across reruns and recovers on the approved path', async () => {
  const cabin = await createCabin('the-cabin', 'cabin');
  const booking = await makeBooking({ cabinId: cabin._id });
  const request = await createPendingRequest(booking);
  const event = {
    eventId: 'evt-1',
    action: 'requested',
    happenedAt: new Date(),
    actorType: 'user',
    before: null,
    after: { status: 'pending' }
  };
  await ReservationCreditRequest.updateOne({ _id: request._id }, { $push: { events: event } });

  const first = await projectRequestEvents(request._id);
  assert.equal(first.projected, 1);
  const second = await projectRequestEvents(request._id);
  assert.equal(second.projected, 0);

  const events = await AuditEvent.find({ entityId: String(request._id) }).lean();
  assert.equal(events.length, 1);
  const refreshed = await ReservationCreditRequest.findById(request._id).lean();
  assert.deepEqual((refreshed.projectedEventIds || []).map(String), ['evt-1']);
});

// ---------------------------------------------------------------------------
// Denial
// ---------------------------------------------------------------------------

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

  const denialEmails = sentEmails.filter((mail) => mail.trigger === 'reservation_credit_denied');
  assert.equal(denialEmails.length, 1);
});

// ---------------------------------------------------------------------------
// Actual failure boundaries (PR #90 re-audit)
// ---------------------------------------------------------------------------

test('a lease taken over mid-execution aborts with FENCE_LOST and never finalizes', async () => {
  const cabin = await createCabin('the-cabin', 'cabin');
  const { booking, outstanding } = await bookingWithOutstandingInvoice(cabin);
  const request = await createPendingRequest(booking);

  // Simulate ANOTHER worker taking over the lease from inside the Stripe call.
  // The pre-mutation ownership check had passed, but the fence is now owned by
  // someone else, so the run must abort rather than finalize or notify.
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

  const result = await approveReservationCreditRequest({ requestId: request._id, ctx: { actorId: 'ops-1' }, stripe });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'FENCE_LOST');

  const refreshed = await ReservationCreditRequest.findById(request._id).lean();
  assert.notEqual(refreshed.status, 'approved');
  assert.equal(sentEmails.length, 0);
  void outstanding;
});

test('concurrent payment after the decision: recovery reconciles forward, never uses stale amounts', async () => {
  const cabin = await createCabin('the-cabin', 'cabin');
  // €200 was settled when the approval was persisted; €300 is settled now.
  const booking = await makeBooking({ cabinId: cabin._id, stripePaidAmountCents: 30000 });
  const request = await createPendingRequest(booking);
  await simulateCrashedWorker(request._id, {
    phase: 'claim_persisted',
    approvedBreakdown: {
      newCreditCents: 20000,
      restorationCents: 0,
      totalRecoverableCents: 20000,
      financialFingerprint: {
        settledCashCents: 20000,
        redeemedVoucherCents: 0,
        redeemedStayCreditCents: 0,
        confirmedRefundCents: 0,
        priorIssuanceCents: 0
      }
    }
  });

  const result = await approveReservationCreditRequest({ requestId: request._id, ctx: { actorId: 'ops-1' } });
  assert.equal(result.ok, true, JSON.stringify(result.code));

  // The settlement used the RECONCILED current amount, not the stale approved one.
  const bookingAfter = await Booking.findById(booking._id).lean();
  assert.equal(bookingAfter.status, 'cancelled');
  assert.equal(bookingAfter.cancellationSettlement?.creditAmountCents, 30000);
  const refreshed = await ReservationCreditRequest.findById(request._id).lean();
  assert.equal(refreshed.execution.approvedBreakdown.newCreditCents, 30000);
});

test('own executed work is never invalidated or re-executed by an EXTERNAL payment (real execution)', async () => {
  const cabin = await createCabin('the-cabin', 'cabin');
  const booking = await makeBooking({ cabinId: cabin._id });
  const request = await createPendingRequest(booking);

  // Execute the REAL conversion: real canonical cancellation, real settlement
  // with a real executionId, real issued credit code.
  const first = await approveReservationCreditRequest({ requestId: request._id, ctx: { actorId: 'ops-1' } });
  assert.equal(first.ok, true, JSON.stringify(first.code));
  const settled = await Booking.findById(booking._id).lean();
  assert.equal(settled.status, 'cancelled');
  const executionId = settled.cancellationSettlement?.executionId;
  assert.ok(executionId, 'real settlement carries a real executionId');
  const issuedBefore = await GiftVoucher.find({ sourceReservationId: booking._id }).lean();
  assert.equal(issuedBefore.length, 1);

  // An EXTERNAL financial change happens AFTER the conversion (not this
  // execution's own effect): the guest pays more.
  await Booking.updateOne({ _id: booking._id }, { $set: { stripePaidAmountCents: 45000 } });

  // Recovery distinguishes my own executed effects from the external change:
  // it completes idempotently instead of failing closed or re-executing.
  const second = await approveReservationCreditRequest({ requestId: request._id, ctx: { actorId: 'ops-1' } });
  assert.equal(second.ok, true, JSON.stringify(second.code));
  assert.equal(second.alreadyApproved, true);

  // No second cancellation and no second voucher was issued.
  const issuedAfter = await GiftVoucher.find({ sourceReservationId: booking._id }).lean();
  assert.equal(issuedAfter.length, 1);
  const bookingAfter = await Booking.findById(booking._id).lean();
  assert.equal(bookingAfter.cancellationSettlement?.creditAmountCents, 20000);
  assert.equal(String(bookingAfter.cancellationSettlement?.executionId), String(executionId));
  // Exactly one notification across both runs.
  assert.equal(sentEmails.filter((m) => m.trigger === 'reservation_credit_approved').length, 1);
});

test('restored vouchers are left REDEEMABLE (status + positive balance)', async () => {
  const cabin = await createCabin('the-cabin', 'cabin');
  const booking = await makeBooking({ cabinId: cabin._id });
  const voucher = await GiftVoucher.create({
    code: 'GV-REDEEMABLE-1',
    recipientEmail: booking.guestInfo.email,
    amountOriginalCents: 12000,
    balanceRemainingCents: 0,
    status: 'redeemed'
  });
  await GiftVoucherRedemption.create({
    giftVoucherId: voucher._id,
    bookingId: booking._id,
    amountAppliedCents: 12000,
    status: 'confirmed'
  });

  await restoreRedeemedValue({ bookingId: booking._id, requestId: booking._id });

  const after = await GiftVoucher.findById(voucher._id).lean();
  assert.equal(after.balanceRemainingCents, 12000);
  assert.ok(
    ['active', 'partially_redeemed'].includes(after.status),
    `voucher must be redeemable, got status ${after.status}`
  );
  assert.equal(after.balanceRemainingCents > 0, true);
  assert.ok((after.restoredForCreditRequests || []).some(
    (entry) => String(entry.requestId) === String(booking._id) && entry.amountCents === 12000
  ));
});

test('partial voucher restoration leaves it partially_redeemed and redeemable', async () => {
  const cabin = await createCabin('the-cabin', 'cabin');
  const booking = await makeBooking({ cabinId: cabin._id });
  const voucher = await GiftVoucher.create({
    code: 'GV-PARTIAL-1',
    recipientEmail: booking.guestInfo.email,
    amountOriginalCents: 20000,
    balanceRemainingCents: 0,
    status: 'redeemed'
  });
  await GiftVoucherRedemption.create({
    giftVoucherId: voucher._id,
    bookingId: booking._id,
    amountAppliedCents: 8000,
    status: 'confirmed'
  });

  await restoreRedeemedValue({ bookingId: booking._id, requestId: booking._id });

  const after = await GiftVoucher.findById(voucher._id).lean();
  assert.equal(after.balanceRemainingCents, 8000);
  assert.equal(after.status, 'partially_redeemed');
});

test('restoration records ACTUAL applied amounts, not nominal redemption amounts', async () => {
  const cabin = await createCabin('the-cabin', 'cabin');
  const booking = await makeBooking({ cabinId: cabin._id });

  // Only €50 of headroom remains on this €120 voucher, but the nominal
  // redemption was €80: the actual applied restoration is €50, not €80.
  const voucher = await GiftVoucher.create({
    code: 'GV-HEADROOM-1',
    recipientEmail: booking.guestInfo.email,
    amountOriginalCents: 12000,
    balanceRemainingCents: 7000,
    status: 'partially_redeemed'
  });
  await GiftVoucherRedemption.create({
    giftVoucherId: voucher._id,
    bookingId: booking._id,
    amountAppliedCents: 8000,
    status: 'confirmed'
  });

  const result = await restoreRedeemedValue({ bookingId: booking._id, requestId: booking._id });
  assert.equal(result.restoredVoucherCents, 5000);
  assert.equal(result.cumulativeRestoredCents, 5000);

  const after = await GiftVoucher.findById(voucher._id).lean();
  assert.equal(after.balanceRemainingCents, 12000);
  const evidence = (after.restoredForCreditRequests || []).find(
    (entry) => String(entry.requestId) === String(booking._id)
  );
  assert.equal(evidence.amountCents, 5000);
});

test('restoration totals are verified before approval: a mismatch fails closed', async () => {
  const cabin = await createCabin('the-cabin', 'cabin');
  // €120 settled cash + €80 redeemed voucher ⇒ expected restoration €80, but
  // only €50 of headroom exists, so the actual restoration can never match.
  const booking = await makeBooking({
    cabinId: cabin._id,
    stripePaidAmountCents: 12000,
    giftVoucherAppliedCents: 8000
  });
  const voucher = await GiftVoucher.create({
    code: 'GV-MISMATCH-1',
    recipientEmail: booking.guestInfo.email,
    amountOriginalCents: 8000,
    balanceRemainingCents: 3000,
    status: 'partially_redeemed'
  });
  await GiftVoucherRedemption.create({
    giftVoucherId: voucher._id,
    bookingId: booking._id,
    amountAppliedCents: 8000,
    status: 'confirmed'
  });

  const request = await createPendingRequest(booking);
  const result = await approveReservationCreditRequest({ requestId: request._id, ctx: { actorId: 'ops-1' } });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'RESTORATION_TOTAL_MISMATCH');
  assert.equal(result.status, 'needs_review');

  // The booking was NOT cancelled and no credit was issued on unverified totals.
  const bookingAfter = await Booking.findById(booking._id).lean();
  assert.equal(bookingAfter.status, 'confirmed');
  const issued = await GiftVoucher.find({ sourceReservationId: booking._id }).lean();
  assert.equal(issued.length, 0);
  const refreshed = await ReservationCreditRequest.findById(request._id).lean();
  assert.equal(refreshed.execution.blockedCode, 'RESTORATION_TOTAL_MISMATCH');
});

test('a settlement with the WRONG executionId is never claimed as this execution', async () => {
  const cabin = await createCabin('the-cabin', 'cabin');
  const booking = await makeBooking({ cabinId: cabin._id });
  const request = await createPendingRequest(booking);
  // Marker + correct amount, but a DIFFERENT executionId on the settlement.
  await Booking.updateOne(
    { _id: booking._id },
    {
      $set: {
        status: 'cancelled',
        cancellationSettlement: {
          outcome: 'credits_issued',
          internalCreditConversion: true,
          executionId: 'some-other-execution',
          creditAmountCents: 20000
        }
      }
    }
  );
  await simulateCrashedWorker(request._id, {
    phase: 'settled',
    approvedBreakdown: {
      newCreditCents: 20000,
      restorationCents: 0,
      totalRecoverableCents: 20000,
      financialFingerprint: {
        settledCashCents: 20000,
        redeemedVoucherCents: 0,
        redeemedStayCreditCents: 0,
        confirmedRefundCents: 0,
        priorIssuanceCents: 0
      }
    }
  });

  const result = await approveReservationCreditRequest({ requestId: request._id, ctx: { actorId: 'ops-1' } });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'CANCELLED_BY_OTHER_FLOW');
  assert.equal(result.status, 'needs_review');
  assert.equal(sentEmails.filter((m) => m.trigger === 'reservation_credit_approved').length, 0);
});

test('sendEmail returning success:false is never marked SENT and recovers later', async () => {
  const cabin = await createCabin('the-cabin', 'cabin');
  const booking = await makeBooking({ cabinId: cabin._id });
  const request = await createPendingRequest(booking);

  // Transport failure on the first approval attempt.
  let failNext = true;
  emailService.sendEmail = async (options) => {
    if (failNext) return { success: false, method: 'unavailable', error: 'transport down' };
    sentEmails.push(options);
    return { success: true, method: 'test-stub' };
  };

  const result = await approveReservationCreditRequest({ requestId: request._id, ctx: { actorId: 'ops-1' } });
  assert.equal(result.ok, true, JSON.stringify(result.code));

  const afterFail = await ReservationCreditRequest.findById(request._id).lean();
  assert.equal(afterFail.status, 'approved');
  // Delivery was NOT confirmed, so it must NOT be marked sent.
  assert.notEqual(afterFail.execution.notification.status, 'sent');
  assert.equal(afterFail.execution.notification.lastError, 'transport down');

  // A later recovery attempt with a working transport delivers exactly once.
  failNext = false;
  const recovered = await approveReservationCreditRequest({ requestId: request._id, ctx: { actorId: 'ops-1' } });
  assert.equal(recovered.ok, true);
  const afterRecovery = await ReservationCreditRequest.findById(request._id).lean();
  assert.equal(afterRecovery.execution.notification.status, 'sent');
  assert.equal(sentEmails.filter((m) => m.trigger === 'reservation_credit_approved').length, 1);
});

test('notification delivery is deduplicated across concurrent recovery runs', async () => {
  const cabin = await createCabin('the-cabin', 'cabin');
  const booking = await makeBooking({ cabinId: cabin._id });
  const request = await createPendingRequest(booking);

  // Real approval produces a real settlement with a real credit code.
  const first = await approveReservationCreditRequest({ requestId: request._id, ctx: { actorId: 'ops-1' } });
  assert.equal(first.ok, true, JSON.stringify(first.code));
  const issued = await GiftVoucher.find({ sourceReservationId: booking._id }).lean();
  assert.equal(issued.length, 1);

  // Rewind the durable notification marker to pending (unsent), then race two
  // recovery runs for the same notification.
  await ReservationCreditRequest.updateOne(
    { _id: request._id },
    { $set: { 'execution.notification.status': 'pending' } }
  );
  const emailsBefore = sentEmails.length;

  await Promise.allSettled([
    approveReservationCreditRequest({ requestId: request._id, ctx: { actorId: 'ops-a' } }),
    approveReservationCreditRequest({ requestId: request._id, ctx: { actorId: 'ops-b' } })
  ]);

  // The atomic send-claim lets exactly one run deliver.
  const newEmails = sentEmails.slice(emailsBefore).filter((m) => m.trigger === 'reservation_credit_approved');
  assert.equal(newEmails.length, 1);
  const refreshed = await ReservationCreditRequest.findById(request._id).lean();
  assert.equal(refreshed.execution.notification.status, 'sent');
  assert.ok((newEmails[0].text || '').includes(String(issued[0].code).toUpperCase()));
});

test('the OPS recovery endpoint EXECUTES recovery (not merely lease acquisition)', async () => {
  const express = require('express');
  const request = require('supertest');
  const reservationsRoutes = require('../routes/ops/modules/reservationsRoutes');

  const app = express();
  app.use(express.json());
  app.use('/api/ops/reservations', (req, res, next) => {
    req.user = { id: 'ops-test', role: 'admin', email: 'ops@test.local' };
    next();
  });
  app.use('/api/ops/reservations', reservationsRoutes);

  const cabin = await createCabin('the-cabin', 'cabin');
  const booking = await makeBooking({ cabinId: cabin._id });
  const creditRequest = await createPendingRequest(booking);
  await simulateCrashedWorker(creditRequest._id, {
    phase: 'claim_persisted',
    approvedBreakdown: { newCreditCents: 20000, restorationCents: 0, totalRecoverableCents: 20000 }
  });

  const response = await request(app)
    .post(`/api/ops/reservations/credit-requests/${creditRequest._id}/recover`)
    .send({});
  assert.equal(response.status, 200, JSON.stringify(response.body));
  assert.equal(response.body.success, true);
  assert.equal(response.body.data.status, 'approved');
  assert.equal(response.body.data.recovered, true);

  // The interrupted conversion was actually EXECUTED, not just re-leased.
  const bookingAfter = await Booking.findById(booking._id).lean();
  assert.equal(bookingAfter.status, 'cancelled');
  assert.equal(bookingAfter.cancellationSettlement?.creditAmountCents, 20000);
  const refreshed = await ReservationCreditRequest.findById(creditRequest._id).lean();
  assert.equal(refreshed.status, 'approved');
  assert.equal(sentEmails.filter((m) => m.trigger === 'reservation_credit_approved').length, 1);
});

// ---------------------------------------------------------------------------
// Architectural guarantees (PR #90 third review)
// ---------------------------------------------------------------------------

test('a FAILED conversion never leaves restored value spendable on an active reservation', async () => {
  const cabin = await createCabin('the-cabin', 'cabin');
  // The guest has a redeemed voucher with a €80 balance obligation.
  const booking = await makeBooking({ cabinId: cabin._id, stripePaidAmountCents: 10000, giftVoucherAppliedCents: 8000 });
  const voucher = await GiftVoucher.create({
    code: 'GV-NOT-SPENDABLE-1',
    recipientEmail: booking.guestInfo.email,
    amountOriginalCents: 8000,
    balanceRemainingCents: 0,
    status: 'redeemed'
  });
  await GiftVoucherRedemption.create({
    giftVoucherId: voucher._id,
    bookingId: booking._id,
    amountAppliedCents: 8000,
    status: 'confirmed'
  });
  // Add a real outstanding Stripe invoice whose neutralization will fail.
  await BookingInstallment.create({
    bookingId: booking._id,
    sequence: 2,
    amountCents: 10000,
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

  const request = await createPendingRequest(booking);
  const stripe = makeStripeInvoiceClient(null, { retrieveError: true });
  const result = await approveReservationCreditRequest({ requestId: request._id, ctx: { actorId: 'ops-1' }, stripe });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'INVOICE_NEUTRALIZATION_FAILED');

  // The reservation is STILL active, and critically: NO value was restored.
  // The guest must not end up with both the stay AND spendable credit.
  const bookingAfter = await Booking.findById(booking._id).lean();
  assert.equal(bookingAfter.status, 'confirmed');
  const voucherAfter = await GiftVoucher.findById(voucher._id).lean();
  assert.equal(voucherAfter.balanceRemainingCents, 0);
  assert.equal(voucherAfter.status, 'redeemed');
  assert.deepEqual(voucherAfter.restoredForCreditRequestIds || [], []);
  assert.equal(sentEmails.filter((m) => m.trigger === 'reservation_credit_approved').length, 0);
});

test('a restoration mismatch is pre-verified with NOTHING executed and nothing spendable', async () => {
  const cabin = await createCabin('the-cabin', 'cabin');
  const booking = await makeBooking({ cabinId: cabin._id, stripePaidAmountCents: 12000, giftVoucherAppliedCents: 8000 });
  const voucher = await GiftVoucher.create({
    code: 'GV-PREVERIFY-1',
    recipientEmail: booking.guestInfo.email,
    amountOriginalCents: 8000,
    balanceRemainingCents: 3000,
    status: 'partially_redeemed'
  });
  await GiftVoucherRedemption.create({
    giftVoucherId: voucher._id,
    bookingId: booking._id,
    amountAppliedCents: 8000,
    status: 'confirmed'
  });

  const request = await createPendingRequest(booking);
  const result = await approveReservationCreditRequest({ requestId: request._id, ctx: { actorId: 'ops-1' } });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'RESTORATION_TOTAL_MISMATCH');

  // Booking is untouched AND no value was restored.
  const bookingAfter = await Booking.findById(booking._id).lean();
  assert.equal(bookingAfter.status, 'confirmed');
  const voucherAfter = await GiftVoucher.findById(voucher._id).lean();
  assert.equal(voucherAfter.balanceRemainingCents, 3000);
  assert.deepEqual(voucherAfter.restoredForCreditRequestIds || [], []);
});

test('concurrent restoration on real instruments applies the top-up exactly once', async () => {
  const cabin = await createCabin('the-cabin', 'cabin');
  const booking = await makeBooking({ cabinId: cabin._id });
  const voucher = await GiftVoucher.create({
    code: 'GV-RACE-1',
    recipientEmail: booking.guestInfo.email,
    amountOriginalCents: 9000,
    balanceRemainingCents: 0,
    status: 'redeemed'
  });
  await GiftVoucherRedemption.create({
    giftVoucherId: voucher._id,
    bookingId: booking._id,
    amountAppliedCents: 9000,
    status: 'confirmed'
  });

  // Two actors race the same restoration. The conditional instrument update is
  // the atomic guard: only one applies it.
  await Promise.allSettled([
    restoreRedeemedValue({ bookingId: booking._id, requestId: booking._id }),
    restoreRedeemedValue({ bookingId: booking._id, requestId: booking._id })
  ]);

  const after = await GiftVoucher.findById(voucher._id).lean();
  assert.equal(after.balanceRemainingCents, 9000);
  const evidence = (after.restoredForCreditRequests || []).filter(
    (entry) => String(entry.requestId) === String(booking._id)
  );
  assert.equal(evidence.length, 1, 'exactly one restoration evidence entry');
});

test('an ambiguous sendEmail outcome is never auto-resent (no duplicate guest email)', async () => {
  const cabin = await createCabin('the-cabin', 'cabin');
  const booking = await makeBooking({ cabinId: cabin._id });
  const request = await createPendingRequest(booking);

  // The provider throws: the delivery outcome is UNKNOWN (may have been sent).
  emailService.sendEmail = async () => {
    throw new Error('timeout after provider accept');
  };

  const first = await approveReservationCreditRequest({ requestId: request._id, ctx: { actorId: 'ops-1' } });
  assert.equal(first.ok, true, JSON.stringify(first.code));

  const afterFirst = await ReservationCreditRequest.findById(request._id).lean();
  assert.equal(afterFirst.execution.notification.status, 'ambiguous');

  // A recovery run must NOT resend on an ambiguous outcome.
  const second = await approveReservationCreditRequest({ requestId: request._id, ctx: { actorId: 'ops-1' } });
  assert.equal(second.ok, true);
  assert.equal(second.recovery.requiresManualReview, true);
  const afterSecond = await ReservationCreditRequest.findById(request._id).lean();
  assert.equal(afterSecond.execution.notification.status, 'ambiguous');
  // No new email was produced by the recovery.
  assert.equal(sentEmails.filter((m) => m.trigger === 'reservation_credit_approved').length, 0);
});

test('a crashed in-flight send is treated as ambiguous, not resent blindly', async () => {
  const cabin = await createCabin('the-cabin', 'cabin');
  const booking = await makeBooking({ cabinId: cabin._id });
  const request = await createPendingRequest(booking);

  // Real approval, then simulate a crash that left the attempt in 'sending'.
  const first = await approveReservationCreditRequest({ requestId: request._id, ctx: { actorId: 'ops-1' } });
  assert.equal(first.ok, true, JSON.stringify(first.code));
  await ReservationCreditRequest.updateOne(
    { _id: request._id },
    {
      $set: {
        'execution.notification.status': 'sending',
        'execution.notification.attemptAt': new Date(Date.now() - 120000)
      }
    }
  );
  const emailsBefore = sentEmails.length;

  const second = await approveReservationCreditRequest({ requestId: request._id, ctx: { actorId: 'ops-1' } });
  assert.equal(second.ok, true);
  const refreshed = await ReservationCreditRequest.findById(request._id).lean();
  assert.equal(refreshed.execution.notification.status, 'ambiguous');
  assert.equal(sentEmails.length, emailsBefore, 'no blind resend after a crashed attempt');
});

// ---------------------------------------------------------------------------
// Provider-attempt seam (definite pre-send failure vs ambiguous outcome)
// ---------------------------------------------------------------------------

test('provider attempt started + sendMail rejection ⇒ ambiguous, never auto-resent', async () => {
  const cabin = await createCabin('the-cabin', 'cabin');
  const booking = await makeBooking({ cabinId: cabin._id });
  const request = await createPendingRequest(booking);

  // Simulate the real seam: the callback fires (attempt started), then sendMail
  // rejects. Delivery is UNKNOWN, so it must be ambiguous, not retryable.
  emailService.sendEmail = async (options) => {
    if (typeof options.onProviderAttemptStarted === 'function') {
      await options.onProviderAttemptStarted();
    }
    throw new Error('SMTP_SEND_THROW: socket hang up after accept');
  };

  const first = await approveReservationCreditRequest({ requestId: request._id, ctx: { actorId: 'ops-1' } });
  assert.equal(first.ok, true, JSON.stringify(first.code));

  const afterFirst = await ReservationCreditRequest.findById(request._id).lean();
  assert.equal(afterFirst.execution.notification.status, 'ambiguous');

  // Recovery must NOT resend an ambiguous outcome.
  await approveReservationCreditRequest({ requestId: request._id, ctx: { actorId: 'ops-1' } });
  const afterSecond = await ReservationCreditRequest.findById(request._id).lean();
  assert.equal(afterSecond.execution.notification.status, 'ambiguous');
  assert.equal(sentEmails.filter((m) => m.trigger === 'reservation_credit_approved').length, 0);
});

test('provider attempt NEVER started + failure ⇒ definite pre-send failure, retryable', async () => {
  const cabin = await createCabin('the-cabin', 'cabin');
  const booking = await makeBooking({ cabinId: cabin._id });
  const request = await createPendingRequest(booking);

  // Transport unavailable BEFORE the provider attempt: the callback is never
  // invoked, so this is a definite pre-send failure, safe to retry.
  let failNext = true;
  emailService.sendEmail = async (options) => {
    if (failNext) return { success: false, method: 'unavailable', error: 'transport unavailable' };
    if (typeof options.onProviderAttemptStarted === 'function') {
      await options.onProviderAttemptStarted();
    }
    sentEmails.push(options);
    return { success: true, method: 'test-stub' };
  };

  const first = await approveReservationCreditRequest({ requestId: request._id, ctx: { actorId: 'ops-1' } });
  assert.equal(first.ok, true, JSON.stringify(first.code));

  const afterFirst = await ReservationCreditRequest.findById(request._id).lean();
  assert.equal(afterFirst.status, 'approved');
  assert.equal(afterFirst.execution.notification.status, 'pending');

  // A later recovery with a working transport delivers exactly once.
  failNext = false;
  await approveReservationCreditRequest({ requestId: request._id, ctx: { actorId: 'ops-1' } });
  const afterRecovery = await ReservationCreditRequest.findById(request._id).lean();
  assert.equal(afterRecovery.execution.notification.status, 'sent');
  assert.equal(sentEmails.filter((m) => m.trigger === 'reservation_credit_approved').length, 1);
});

test('a failed conversion leaves NO compensation voucher spendable (real persisted records)', async () => {
  const cabin = await createCabin('the-cabin', 'cabin');
  const { booking } = await bookingWithOutstandingInvoice(cabin);
  const request = await createPendingRequest(booking);

  // Stripe neutralization fails: the canonical cancellation cannot complete.
  const stripe = makeStripeInvoiceClient(null, { retrieveError: true });
  const result = await approveReservationCreditRequest({ requestId: request._id, ctx: { actorId: 'ops-1' }, stripe });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'INVOICE_NEUTRALIZATION_FAILED');

  // The reservation stays active and NO compensation voucher was issued, so
  // the guest cannot hold both the stay and a spendable credit.
  const bookingAfter = await Booking.findById(booking._id).lean();
  assert.equal(bookingAfter.status, 'confirmed');
  const issued = await GiftVoucher.find({ sourceReservationId: booking._id }).lean();
  assert.equal(issued.length, 0);
});

test('a successful conversion issues the voucher only AFTER the durable cancellation', async () => {
  const cabin = await createCabin('the-cabin', 'cabin');
  const booking = await makeBooking({ cabinId: cabin._id });
  const request = await createPendingRequest(booking);

  const result = await approveReservationCreditRequest({ requestId: request._id, ctx: { actorId: 'ops-1' } });
  assert.equal(result.ok, true, JSON.stringify(result.code));

  const bookingAfter = await Booking.findById(booking._id).lean();
  assert.equal(bookingAfter.status, 'cancelled');
  // The settlement now carries the code, with the deferral marker cleared.
  assert.ok(bookingAfter.cancellationSettlement?.compensationVoucherCode);
  assert.notEqual(bookingAfter.cancellationSettlement?.creditIssuancePending, true);
  const issued = await GiftVoucher.find({ sourceReservationId: booking._id }).lean();
  assert.equal(issued.length, 1);
  assert.equal(issued[0].status, 'active');
});
