'use strict';

/**
 * Batch 2 — Shared reservation credit request infrastructure.
 *
 * Covers persistence, secure access, public request/withdrawal APIs, centralized
 * eligibility (technical/commercial/operational/financial), lifecycle primitives
 * (atomic claim, withdrawal/denial only before processing), OTA exclusion,
 * feature-flag gating, lookup non-enumeration, and both destinations /
 * multi-inventory / legacy bookings.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const request = require('supertest');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const Cabin = require('../models/Cabin');
const CabinType = require('../models/CabinType');
const Booking = require('../models/Booking');
const BookingInstallment = require('../models/BookingInstallment');
const StayCredit = require('../models/StayCredit');
const ReservationCreditRequest = require('../models/ReservationCreditRequest');
const ReservationCreditAccessToken = require('../models/ReservationCreditAccessToken');
const CancellationPolicy = require('../models/CancellationPolicy');
const publicRoutes = require('../routes/publicReservationCreditRequestRoutes');
const {
  issueAccessToken,
  resolveAccessToken
} = require('../services/creditRequests/reservationCreditAccessTokenService');
const {
  createRequest,
  withdrawRequest,
  claimForProcessing,
  recoverExpiredProcessing,
  resumeFromNeedsReview,
  denyPending,
  finalizeProcessing,
  revalidateForApproval,
  listStaleProcessing,
  findOpenRequest,
  getStateForBooking
} = require('../services/creditRequests/reservationCreditRequestService');
const {
  evaluateEligibility
} = require('../services/creditRequests/reservationCreditEligibilityService');
const {
  computeConvertibleValueBreakdown
} = require('../services/creditRequests/convertibleValueService');
const {
  resetRecipientLimiterForTests
} = require('../services/creditRequests/reservationCreditLookupService');
const { assertCreditRequestIndexes } = require('../services/creditRequests/reservationCreditIndexes');
const { redactAccessLogUrl } = require('../utils/redactAccessLogUrl');
const emailService = require('../services/emailService');
const { formatSofiaDateOnly } = require('../utils/dateTime');
const {
  seedDefaultCancellationPolicies,
  seedWinterPolicyV3,
  seedWinterConfig
} = require('./testHelpers/cancellationPolicyFixture.cjs');

let mongo;
let app;
const saved = {};

function daysFromNow(days) {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return d;
}

function winterWindow() {
  return {
    startsOn: formatSofiaDateOnly(daysFromNow(-10)),
    endsOn: formatSofiaDateOnly(daysFromNow(120))
  };
}

async function seedWinter({ creditRequestsEnabled = true } = {}) {
  const window = winterWindow();
  await seedWinterPolicyV3({ status: 'active' });
  await seedWinterConfig({
    destinationKey: 'cabin',
    overrides: { creditRequestsEnabled },
    ...window
  });
  await seedWinterConfig({
    destinationKey: 'valley',
    overrides: { creditRequestsEnabled },
    ...window
  });
}

async function createCabin(slug, propertyKind) {
  return Cabin.create({
    name: `${slug} credit`,
    slug,
    description: 'credit test',
    capacity: 4,
    minGuests: 1,
    pricePerNight: 200,
    minNights: 1,
    imageUrl: '/uploads/cabins/credit.jpg',
    location: 'Bansko',
    propertyKind,
    isActive: true,
    transportOptions: []
  });
}

async function createAframeType() {
  return CabinType.create({
    name: 'A-Frame credit',
    slug: 'a-frame',
    description: 'credit',
    capacity: 4,
    minGuests: 1,
    pricePerNight: 150,
    minNights: 1,
    imageUrl: '/uploads/cabins/aframe.jpg',
    location: 'Bansko',
    propertyKind: 'valley',
    isActive: true
  });
}

async function makeBooking(overrides = {}) {
  const booking = await Booking.create({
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
  return booking;
}

async function bookingForEntity(entity, entityKind = 'cabin', overrides = {}) {
  const base = entityKind === 'cabinType'
    ? { cabinTypeId: entity._id }
    : { cabinId: entity._id };
  return makeBooking({ ...base, ...overrides });
}

test.before(async () => {
  saved.CR = process.env.RESERVATION_CREDIT_REQUESTS_ENABLED;
  saved.WINTER = process.env.WINTER_OPERATIONS_ENABLED;
  process.env.RESERVATION_CREDIT_REQUESTS_ENABLED = '1';
  process.env.WINTER_OPERATIONS_ENABLED = '1';
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  await Promise.all([
    Cabin.syncIndexes(),
    CabinType.syncIndexes(),
    Booking.syncIndexes(),
    BookingInstallment.syncIndexes(),
    StayCredit.syncIndexes(),
    ReservationCreditRequest.syncIndexes(),
    ReservationCreditAccessToken.syncIndexes()
  ]);
  await seedDefaultCancellationPolicies();
  app = express();
  app.set('trust proxy', 1);
  app.use(express.json());
  app.use('/api/public', publicRoutes);
});

test.after(async () => {
  for (const [k, v] of [
    ['RESERVATION_CREDIT_REQUESTS_ENABLED', saved.CR],
    ['WINTER_OPERATIONS_ENABLED', saved.WINTER]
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
  resetRecipientLimiterForTests();
  await Promise.all([
    Cabin.deleteMany({}),
    CabinType.deleteMany({}),
    Booking.deleteMany({}),
    BookingInstallment.deleteMany({}),
    StayCredit.deleteMany({}),
    ReservationCreditRequest.deleteMany({}),
    ReservationCreditAccessToken.deleteMany({}),
    require('../models/WinterOperationsConfig').deleteMany({}),
    CancellationPolicy.deleteMany({ version: 3 })
  ]);
  await seedWinter();
});

test('secure link opens state; creating a request leaves reservation and obligations unchanged', async () => {
  const cabin = await createCabin('the-cabin', 'cabin');
  const booking = await bookingForEntity(cabin);
  const issued = await issueAccessToken({ booking });

  const stateRes = await request(app).get(`/api/public/reservation-credit-request/${issued.rawToken}`);
  assert.equal(stateRes.status, 200, JSON.stringify(stateRes.body));
  assert.equal(stateRes.body.data.eligibility.eligible, true);
  assert.equal(stateRes.body.data.ctaEnabled, true);
  assert.equal(stateRes.body.data.request.status, 'none');
  assert.ok(stateRes.body.data.booking.reference);

  const createRes = await request(app)
    .post(`/api/public/reservation-credit-request/${issued.rawToken}`)
    .send({ reasonNote: 'planned change' });
  assert.equal(createRes.status, 200, JSON.stringify(createRes.body));
  assert.equal(createRes.body.data.status, 'pending');

  const reloaded = await Booking.findById(booking._id).lean();
  assert.equal(reloaded.status, 'confirmed');
  assert.equal(reloaded.stripePaidAmountCents, 20000);
  assert.equal(reloaded.cancellationSettlement, undefined);
});

test('duplicate and concurrent requests yield exactly one open request', async () => {
  const cabin = await createCabin('stone-house', 'valley');
  const booking = await bookingForEntity(cabin);

  const results = await Promise.allSettled([
    createRequest({ booking }),
    createRequest({ booking }),
    createRequest({ booking })
  ]);
  const fulfilled = results.filter((r) => r.status === 'fulfilled').map((r) => r.value);
  assert.ok(fulfilled.every((r) => r.ok === true));
  const count = await ReservationCreditRequest.countDocuments({ bookingId: booking._id });
  assert.equal(count, 1);
  const open = await findOpenRequest(booking._id);
  assert.equal(open.status, 'pending');
});

test('withdrawal is atomic and only allowed while pending', async () => {
  const cabin = await createCabin('lux-cabin', 'valley');
  const booking = await bookingForEntity(cabin);
  const created = await createRequest({ booking });
  const requestId = created.request._id;

  const results = await Promise.allSettled([
    withdrawRequest({ requestId, bookingId: booking._id }),
    withdrawRequest({ requestId, bookingId: booking._id })
  ]);
  const ok = results.filter((r) => r.status === 'fulfilled' && r.value.ok).length;
  assert.equal(ok, 1);
  const after = await ReservationCreditRequest.findById(requestId).lean();
  assert.equal(after.status, 'withdrawn');
  assert.equal(after.openSlot, null);
});

test('denial is only allowed before processing; claim is atomic and durable', async () => {
  const cabin = await createCabin('the-cabin', 'cabin');
  const booking = await bookingForEntity(cabin);
  const created = await createRequest({ booking });
  const requestId = created.request._id;

  const claim1 = await claimForProcessing({ requestId, owner: 'ops-a' });
  assert.equal(claim1.ok, true);
  assert.equal(claim1.executionId, `reservation-credit:execute:${requestId}`);
  const claim2 = await claimForProcessing({ requestId, owner: 'ops-b' });
  assert.equal(claim2.ok, false);
  assert.equal(claim2.code, 'CLAIM_CONFLICT');

  // Denial and withdrawal must now be refused (processing began).
  const deny = await denyPending({ requestId, decidedByActorId: 'ops-a' });
  assert.equal(deny.ok, false);
  const withdraw = await withdrawRequest({ requestId, bookingId: booking._id });
  assert.equal(withdraw.ok, false);
  assert.equal(withdraw.code, 'WITHDRAWAL_NOT_ALLOWED');

  const finalized = await finalizeProcessing({ requestId, outcome: 'approved', expectedFence: claim1.fence, decidedByActorId: 'ops-a' });
  assert.equal(finalized.ok, true);
  assert.equal(finalized.request.status, 'approved');
  assert.equal(finalized.request.openSlot, null);
});

test('stale processing requests are discoverable for recovery', async () => {
  const cabin = await createCabin('the-cabin', 'cabin');
  const booking = await bookingForEntity(cabin);
  const created = await createRequest({ booking });
  const requestId = created.request._id;
  await claimForProcessing({ requestId, owner: 'ops', now: new Date(Date.now() - 3600 * 1000), leaseMs: 1000 });
  const stale = await listStaleProcessing({ now: new Date() });
  assert.equal(stale.length, 1);
  assert.equal(String(stale[0]._id), String(requestId));
});

test('expired and tampered tokens are rejected; changed guest email invalidates token', async () => {
  const cabin = await createCabin('the-cabin', 'cabin');
  const booking = await bookingForEntity(cabin);
  const issued = await issueAccessToken({ booking, ttlDays: 1 });

  const expired = await resolveAccessToken(issued.rawToken, { now: new Date(Date.now() + 2 * 86400000) });
  assert.equal(expired.ok, false);
  assert.equal(expired.reason, 'expired_token');

  const tampered = await resolveAccessToken('A'.repeat(43));
  assert.equal(tampered.ok, false);

  await Booking.updateOne({ _id: booking._id }, { $set: { 'guestInfo.email': 'changed@example.test' } });
  const changed = await resolveAccessToken(issued.rawToken);
  assert.equal(changed.ok, false);
  assert.equal(changed.reason, 'invalid_token');
});

test('changed reservation dates outside the winter window become ineligible', async () => {
  const cabin = await createCabin('the-cabin', 'cabin');
  const booking = await bookingForEntity(cabin);
  let elig = await evaluateEligibility({ booking });
  assert.equal(elig.eligible, true);

  const moved = await Booking.findByIdAndUpdate(
    booking._id,
    { $set: { checkIn: daysFromNow(300), checkOut: daysFromNow(303) } },
    { new: true }
  );
  elig = await evaluateEligibility({ booking: moved });
  assert.equal(elig.eligible, false);
  assert.ok(elig.blockingReasons.includes('STAY_NOT_IN_WINTER_WINDOW'));

  const created = await createRequest({ booking: moved });
  assert.equal(created.ok, false);
  assert.equal(created.code, 'NOT_ELIGIBLE');
});

test('legacy bookings (frozen v2 policy) are eligible without historical winter acceptance', async () => {
  const cabin = await createCabin('the-cabin', 'cabin');
  const booking = await bookingForEntity(cabin, 'cabin', {
    resourceFinalizationSnapshot: {
      cancellationPolicy: { code: 'normal-stay-standard', version: 2, status: 'active' }
    },
    legalAcceptance: { cancellationPolicyCode: 'normal-stay-standard', cancellationPolicyVersion: 2 }
  });
  const elig = await evaluateEligibility({ booking });
  assert.equal(elig.eligible, true);
  assert.equal(elig.commercial.policy, 'winter');
});

test('both destinations and multi-inventory bookings are eligible', async () => {
  const valleyCabin = await createCabin('lux-cabin', 'valley');
  const cabinEntity = await createCabin('the-cabin', 'cabin');
  const aframe = await createAframeType();

  const valleyBooking = await bookingForEntity(valleyCabin);
  const cabinBooking = await bookingForEntity(cabinEntity);
  const aframeBooking = await bookingForEntity(aframe, 'cabinType');

  for (const b of [valleyBooking, cabinBooking, aframeBooking]) {
    const elig = await evaluateEligibility({ booking: b });
    assert.equal(elig.eligible, true, JSON.stringify(elig.blockingReasons));
  }
});

test('OTA bookings are excluded from automatic settlement', async () => {
  const cabin = await createCabin('the-cabin', 'cabin');
  const booking = await bookingForEntity(cabin, 'cabin', {
    provenance: { source: 'airbnb_ical', channel: 'airbnb_ical' }
  });
  const elig = await evaluateEligibility({ booking });
  assert.equal(elig.eligible, false);
  assert.ok(elig.blockingReasons.includes('OTA_AUTOMATIC_SETTLEMENT_UNSUPPORTED'));
});

test('financial eligibility uses totalRecoverableCents and accounts for refunds and prior credits', async () => {
  const cabin = await createCabin('the-cabin', 'cabin');

  const refunded = await bookingForEntity(cabin, 'cabin', {
    stripePaidAmountCents: 20000,
    cancellationSettlement: {
      outcome: 'cash_refunded',
      cashRefundAmountCents: 5000,
      cashRefundEvidence: { amountCents: 5000, reference: 'refund-1' }
    }
  });
  const e1 = await evaluateEligibility({ booking: refunded });
  assert.equal(e1.financial.totalRecoverableCents, 15000);
  assert.equal(e1.financial.newCreditCents, 15000);

  const converted = await bookingForEntity(cabin, 'cabin', { stripePaidAmountCents: 20000 });
  await StayCredit.create({
    code: 'SC-TESTCREDIT01',
    originBookingId: converted._id,
    originInstallmentId: new mongoose.Types.ObjectId(),
    originInstallmentSequence: 1,
    guestEmail: 'ada@example.test',
    issuedCents: 20000,
    remainingCents: 20000,
    status: 'active',
    issuanceIdempotencyKey: 'stay-credit:issue:test:1',
    cashConvertible: false
  });
  const e2 = await evaluateEligibility({ booking: converted });
  assert.equal(e2.financial.totalRecoverableCents, 0);
  assert.equal(e2.financial.newCreditCents, 0);
  assert.equal(e2.financial.previouslyIssuedCreditCents, 20000);

  const split = await bookingForEntity(cabin, 'cabin', { stripePaidAmountCents: 0 });
  await BookingInstallment.create({
    bookingId: split._id, sequence: 1, amountCents: 8000, currency: 'EUR',
    amountType: 'fixed_cents', dueRule: 'checkout', dueOffsetDays: 0, dueAtDateOnly: formatSofiaDateOnly(new Date()),
    cancellationTreatment: 'stay_credit', status: 'paid'
  });
  await BookingInstallment.create({
    bookingId: split._id, sequence: 2, amountCents: 12000, currency: 'EUR',
    amountType: 'remainder', dueRule: 'days_before_arrival', dueOffsetDays: 30, dueAtDateOnly: formatSofiaDateOnly(daysFromNow(30)),
    cancellationTreatment: 'standard_policy', status: 'scheduled'
  });
  const e3 = await evaluateEligibility({ booking: split });
  assert.equal(e3.financial.settledCents, 8000);
  assert.equal(e3.financial.outstandingCents, 12000);
  assert.equal(e3.financial.totalRecoverableCents, 8000);
  assert.equal(e3.financial.newCreditCents, 8000);
});

test('lookup returns a generic response and emails a link only for an exact match', async () => {
  const calls = [];
  const original = emailService.sendEmail;
  emailService.sendEmail = async (payload) => {
    calls.push(payload);
    return { queued: true };
  };
  try {
    const cabin = await createCabin('the-cabin', 'cabin');
    const booking = await bookingForEntity(cabin, 'cabin', {
      guestInfo: { firstName: 'Ada', lastName: 'Lovelace', email: 'ada@example.test', phone: '+359811111111' }
    });
    const { buildBookingRef } = require('../services/bookings/bookingConfirmationReadModel');
    const ref = buildBookingRef(booking._id, formatSofiaDateOnly(booking.checkIn));

    const okRes = await request(app).post('/api/public/reservation-credit-request/lookup').send({
      reservationReference: ref,
      fullName: 'Ada Lovelace',
      bookingEmail: 'ada@example.test',
      arrivalDate: formatSofiaDateOnly(booking.checkIn)
    });
    assert.equal(okRes.status, 200);
    assert.ok(okRes.body.success);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].to, 'ada@example.test');

    // Mismatched name → still generic, but no email sent (no enumeration).
    const missRes = await request(app).post('/api/public/reservation-credit-request/lookup').send({
      reservationReference: ref,
      fullName: 'Wrong Name',
      bookingEmail: 'ada@example.test',
      arrivalDate: formatSofiaDateOnly(booking.checkIn)
    });
    assert.equal(missRes.status, 200);
    assert.ok(missRes.body.success);
    assert.equal(calls.length, 1);
  } finally {
    emailService.sendEmail = original;
  }
});

test('disabled feature flag gates the public API and create', async () => {
  const cabin = await createCabin('the-cabin', 'cabin');
  const booking = await bookingForEntity(cabin);
  const issued = await issueAccessToken({ booking });

  process.env.RESERVATION_CREDIT_REQUESTS_ENABLED = '0';
  const res = await request(app).get(`/api/public/reservation-credit-request/${issued.rawToken}`);
  assert.equal(res.status, 404);
  const created = await createRequest({ booking });
  assert.equal(created.ok, false);
  assert.equal(created.code, 'CREDIT_REQUESTS_DISABLED');
  process.env.RESERVATION_CREDIT_REQUESTS_ENABLED = '1';
});

test('operational config gate: creditRequestsEnabled=false blocks eligibility', async () => {
  await require('../models/WinterOperationsConfig').deleteMany({});
  const window = winterWindow();
  await seedWinterConfig({ destinationKey: 'cabin', overrides: { creditRequestsEnabled: false }, ...window });
  await seedWinterConfig({ destinationKey: 'valley', overrides: { creditRequestsEnabled: false }, ...window });
  const cabin = await createCabin('the-cabin', 'cabin');
  const booking = await bookingForEntity(cabin);
  const elig = await evaluateEligibility({ booking });
  assert.equal(elig.eligible, false);
  assert.ok(elig.blockingReasons.includes('CREDIT_REQUESTS_NOT_ENABLED_FOR_DESTINATION'));
});

test('required database indexes are present', async () => {
  const result = await assertCreditRequestIndexes();
  assert.equal(result.ok, true, JSON.stringify(result));
});

test('concurrent recovery of an expired lease recovers exactly once', async () => {
  const cabin = await createCabin('the-cabin', 'cabin');
  const booking = await bookingForEntity(cabin);
  const created = await createRequest({ booking });
  const requestId = created.request._id;

  // Claim with an already-expired lease.
  const claim = await claimForProcessing({
    requestId,
    owner: 'worker-1',
    now: new Date(Date.now() - 60 * 60 * 1000),
    leaseMs: 1000
  });
  assert.equal(claim.ok, true);
  assert.ok((await listStaleProcessing({ now: new Date() })).length === 1);

  const [a, b] = await Promise.all([
    recoverExpiredProcessing({ owner: 'recover-a', now: new Date() }),
    recoverExpiredProcessing({ owner: 'recover-b', now: new Date() })
  ]);
  assert.equal(a.length + b.length, 1, 'only one recoverer wins the expired lease');
  const after = await ReservationCreditRequest.findById(requestId).lean();
  assert.equal(after.status, 'processing');
  assert.equal(after.processingFence, 2);
});

test('stale worker cannot finalize a recovered request; live fence can', async () => {
  const cabin = await createCabin('the-cabin', 'cabin');
  const booking = await bookingForEntity(cabin);
  const created = await createRequest({ booking });
  const requestId = created.request._id;

  const claim = await claimForProcessing({
    requestId,
    owner: 'worker-1',
    now: new Date(Date.now() - 60 * 60 * 1000),
    leaseMs: 1000
  });
  assert.equal(claim.fence, 1);
  const recovered = await recoverExpiredProcessing({ owner: 'recover', now: new Date() });
  assert.equal(recovered.length, 1);
  assert.equal(recovered[0].fence, 2);

  // Stale worker still holding fence 1 must be rejected.
  const stale = await finalizeProcessing({ requestId, outcome: 'approved', expectedFence: 1, decidedByActorId: 'worker-1' });
  assert.equal(stale.ok, false);
  assert.equal(stale.code, 'STALE_OR_INVALID_FENCE');

  // Current owner with fence 2 succeeds.
  const fresh = await finalizeProcessing({ requestId, outcome: 'approved', expectedFence: 2, decidedByActorId: 'recover' });
  assert.equal(fresh.ok, true);
  assert.equal(fresh.request.status, 'approved');
});

test('needs_review keeps the duplicate-prevention slot and is resumable', async () => {
  const cabin = await createCabin('the-cabin', 'cabin');
  const booking = await bookingForEntity(cabin);
  const created = await createRequest({ booking });
  const requestId = created.request._id;

  const claim = await claimForProcessing({ requestId, owner: 'ops' });
  const reviewed = await finalizeProcessing({ requestId, outcome: 'needs_review', expectedFence: claim.fence, decidedByActorId: 'ops' });
  assert.equal(reviewed.ok, true);
  const inReview = await ReservationCreditRequest.findById(requestId).lean();
  assert.equal(inReview.status, 'needs_review');
  assert.equal(inReview.openSlot, String(booking._id), 'open slot preserved for duplicates');

  const resumed = await resumeFromNeedsReview({ requestId, owner: 'ops' });
  assert.equal(resumed.ok, true);
  // fence = 0 (create) +1 (claim) +1 (finalize) +1 (resume) = 3
  assert.equal(resumed.fence, 3);
  const afterResume = await ReservationCreditRequest.findById(requestId).lean();
  assert.equal(afterResume.status, 'processing');
  assert.equal(afterResume.openSlot, String(booking._id));

  const approved = await finalizeProcessing({ requestId, outcome: 'approved', expectedFence: resumed.fence, decidedByActorId: 'ops' });
  assert.equal(approved.ok, true);
  const done = await ReservationCreditRequest.findById(requestId).lean();
  assert.equal(done.openSlot, null);
});

test('approval revalidation does not reject a request that owns its own open slot', async () => {
  const cabin = await createCabin('the-cabin', 'cabin');
  const booking = await bookingForEntity(cabin);
  const created = await createRequest({ booking });
  const result = await revalidateForApproval({ requestId: created.request._id });
  assert.equal(result.ok, true, JSON.stringify(result.eligibility?.blockingReasons));
});

test('embedded event log atomically preserves every transition', async () => {
  const cabin = await createCabin('the-cabin', 'cabin');
  const booking = await bookingForEntity(cabin);
  const created = await createRequest({ booking });
  assert.equal(created.ok, true);
  const requestId = created.request._id;

  const r1 = await ReservationCreditRequest.findById(requestId).lean();
  assert.equal(r1.events.length, 1);
  assert.equal(r1.events[0].action, 'reservation_credit_request.create');

  const claim = await claimForProcessing({ requestId, owner: 'ops' });
  assert.equal(claim.ok, true);

  const r2 = await ReservationCreditRequest.findById(requestId).lean();
  assert.equal(r2.events.length, 2);
  assert.equal(r2.events[1].action, 'reservation_credit_request.claim');

  const finalized = await finalizeProcessing({ requestId, outcome: 'approved', expectedFence: claim.fence, decidedByActorId: 'ops' });
  assert.equal(finalized.ok, true);

  const r3 = await ReservationCreditRequest.findById(requestId).lean();
  assert.equal(r3.events.length, 3);
  assert.equal(r3.events[2].action, 'reservation_credit_request.finalize_approved');
  assert.equal(r3.events[2].before.status, 'processing');
  assert.equal(r3.events[2].after.status, 'approved');
  assert.equal(r3.openSlot, null);
  assert.equal(r3.status, 'approved');
});

test('public endpoint reports invalid configuration approval as ineligible', async () => {
  await require('../models/WinterOperationsConfig').deleteMany({});
  const window = winterWindow();
  await seedWinterConfig({
    destinationKey: 'cabin',
    overrides: { legalReviewStatus: 'pending', legalApprovalMetadata: { reviewedAt: null, reviewedBy: null } },
    ...window
  });
  const cabin = await createCabin('the-cabin', 'cabin');
  const booking = await bookingForEntity(cabin);
  const issued = await issueAccessToken({ booking });

  const stateRes = await request(app).get(`/api/public/reservation-credit-request/${issued.rawToken}`);
  assert.equal(stateRes.status, 200, JSON.stringify(stateRes.body));
  assert.equal(stateRes.body.data.eligibility.eligible, false);
  assert.ok(stateRes.body.data.eligibility.reasons.includes('WINTER_CONFIG_INTEGRITY'));

  const createRes = await request(app).post(`/api/public/reservation-credit-request/${issued.rawToken}`).send({});
  assert.equal(createRes.status, 409);
});

test('public endpoint reports invalid policy approval as ineligible', async () => {
  await CancellationPolicy.updateOne({ version: 3 }, { $set: { legalReviewStatus: 'pending' } });
  const cabin = await createCabin('the-cabin', 'cabin');
  const booking = await bookingForEntity(cabin);
  const issued = await issueAccessToken({ booking });

  const stateRes = await request(app).get(`/api/public/reservation-credit-request/${issued.rawToken}`);
  assert.equal(stateRes.status, 200, JSON.stringify(stateRes.body));
  assert.equal(stateRes.body.data.eligibility.eligible, false);
  assert.ok(stateRes.body.data.eligibility.reasons.includes('WINTER_POLICY_INTEGRITY'));

  const createRes = await request(app).post(`/api/public/reservation-credit-request/${issued.rawToken}`).send({});
  assert.equal(createRes.status, 409);
});

test('public endpoint reports conflicting active configurations as ineligible', async () => {
  await WinterOperationsConfigCleanupSafe();
  const window = winterWindow();
  await require('../models/WinterOperationsConfig').collection.dropIndex('winter_config_one_active_per_destination').catch(() => {});
  await seedWinterConfig({ destinationKey: 'cabin', status: 'active', version: 1, ...window });
  await seedWinterConfig({ destinationKey: 'cabin', status: 'active', version: 2, ...window });
  const cabin = await createCabin('the-cabin', 'cabin');
  const booking = await bookingForEntity(cabin);
  const issued = await issueAccessToken({ booking });

  const stateRes = await request(app).get(`/api/public/reservation-credit-request/${issued.rawToken}`);
  assert.equal(stateRes.status, 200, JSON.stringify(stateRes.body));
  assert.equal(stateRes.body.data.eligibility.eligible, false);
  assert.ok(stateRes.body.data.eligibility.reasons.includes('WINTER_CONFIG_INTEGRITY'));

  const createRes = await request(app).post(`/api/public/reservation-credit-request/${issued.rawToken}`).send({});
  assert.equal(createRes.status, 409);

  await require('../models/WinterOperationsConfig').deleteMany({ status: 'active' });
  await require('../models/WinterOperationsConfig').syncIndexes();
});

test('convertible value uses actual financial provenance not booking top-level sums', async () => {
  const cabin = await createCabin('the-cabin', 'cabin');
  const booking = await bookingForEntity(cabin, 'cabin', {
    stripePaidAmountCents: 20000,
    giftVoucherAppliedCents: 5000,
    stayCreditAppliedCents: 3000
  });
  // Without actual redemption records, redeemed values are 0 (provenance-based).
  const breakdown = await computeConvertibleValueBreakdown({ booking });
  assert.equal(breakdown.settledCashCents, 20000);
  assert.equal(breakdown.redeemedVoucherCents, 0);
  assert.equal(breakdown.redeemedStayCreditCents, 0);
  assert.equal(breakdown.totalRecoverableCents, 20000);
  assert.equal(breakdown.newCreditCents, 20000);
  assert.equal(breakdown.restorationCents, 0);

  // Add actual stay-credit redemption records.
  const credit = await StayCredit.create({
    code: 'SC-REDEEMED-TEST',
    originBookingId: new mongoose.Types.ObjectId(),
    originInstallmentId: new mongoose.Types.ObjectId(),
    originInstallmentSequence: 1,
    guestEmail: 'ada@example.test',
    issuedCents: 10000,
    remainingCents: 0,
    status: 'redeemed',
    issuanceIdempotencyKey: 'stay-credit:redeem:provenance-test',
    cashConvertible: false,
    redemptions: [{
      redemptionKey: 'stay-credit:reserve:redemption:test',
      amountCents: 10000,
      bookingId: booking._id,
      redeemedAt: new Date()
    }]
  });
  const b2 = await computeConvertibleValueBreakdown({ booking });
  assert.equal(b2.redeemedStayCreditCents, 10000);
  assert.equal(b2.totalRecoverableCents, 30000);
  assert.equal(b2.restorationCents, 10000);
  assert.equal(b2.newCreditCents, 20000);

  // Real production OTA identity (channel) is excluded.
  const ota = await bookingForEntity(cabin, 'cabin', {
    provenance: { source: 'airbnb_ical', channel: 'airbnb' }
  });
  const elig = await evaluateEligibility({ booking: ota });
  assert.equal(elig.eligible, false);
  assert.ok(elig.blockingReasons.includes('OTA_AUTOMATIC_SETTLEMENT_UNSUPPORTED'));
});

test('access-log redaction removes path tokens for sensitive routes', () => {
  const tok = 'T'.repeat(43);
  assert.equal(
    redactAccessLogUrl(`/api/public/reservation-credit-request/${tok}`),
    '/api/public/reservation-credit-request/[redacted]'
  );
  assert.equal(
    redactAccessLogUrl(`/api/public/reservation-credit-request/${tok}/withdraw`),
    '/api/public/reservation-credit-request/[redacted]/withdraw'
  );
  assert.equal(
    redactAccessLogUrl(`/reservation-credit-request/${tok}`),
    '/reservation-credit-request/[redacted]'
  );
  assert.equal(
    redactAccessLogUrl('/reservation-credit-request/lookup'),
    '/reservation-credit-request/lookup'
  );
  assert.equal(
    redactAccessLogUrl(`/communication-preferences/${tok}`),
    '/communication-preferences/[redacted]'
  );
});

function WinterOperationsConfigCleanupSafe() {
  return require('../models/WinterOperationsConfig').deleteMany({});
}

test('value conservation: redeemed credits and prior issuances are correctly separated', async () => {
  const cabin = await createCabin('the-cabin', 'cabin');
  // €300 cash + €100 redeemed stay credit applied at checkout.
  // The redeemed credit created a StayCredit record with a redemption to this booking.
  const booking = await bookingForEntity(cabin, 'cabin', {
    stripePaidAmountCents: 30000,
    stayCreditAppliedCents: 10000
  });
  // Add actual redemption record for the stay credit.
  const redeemedCredit = await StayCredit.create({
    code: 'SC-REDEEMED-PREV',
    originBookingId: new mongoose.Types.ObjectId(),
    originInstallmentId: new mongoose.Types.ObjectId(),
    originInstallmentSequence: 1,
    guestEmail: 'ada@example.test',
    issuedCents: 10000,
    remainingCents: 0,
    status: 'redeemed',
    issuanceIdempotencyKey: 'stay-credit:redeem:value-c-test',
    cashConvertible: false,
    redemptions: [{
      redemptionKey: 'stay-credit:reserve:redemption:test-vc',
      amountCents: 10000,
      bookingId: booking._id,
      redeemedAt: new Date()
    }]
  });

  const breakdown = await computeConvertibleValueBreakdown({ booking });
  assert.equal(breakdown.settledCashCents, 30000);
  assert.equal(breakdown.redeemedStayCreditCents, 10000);
  assert.equal(breakdown.totalRecoverableCents, 40000);
  assert.equal(breakdown.restorationCents, 10000);
  assert.equal(breakdown.newCreditCents, 30000);

  // Scenario 2: same, with €100 prior cash compensation voucher.
  await require('../models/GiftVoucher').create({
    code: 'GV-COMP-TEST',
    amountOriginalCents: 10000,
    balanceRemainingCents: 0,
    status: 'redeemed',
    issuanceSource: 'cancellation_compensation',
    sourceReservationId: booking._id,
    recipientEmail: 'ada@example.test'
  });
  const b2 = await computeConvertibleValueBreakdown({ booking });
  assert.equal(b2.priorCompensationCents, 10000);
  assert.equal(b2.totalRecoverableCents, 30000);
  assert.equal(b2.restorationCents, 10000);
  assert.equal(b2.newCreditCents, 20000);

  // Scenario 3: €200 fully voucher-funded. new=0, restoration=200, total=200.
  const voucherBooking = await bookingForEntity(cabin, 'cabin', {
    stripePaidAmountCents: 0,
    giftVoucherAppliedCents: 20000,
    totalPrice: 200
  });
  const voucher = await require('../models/GiftVoucher').create({
    code: 'GV-FULL-TEST',
    amountOriginalCents: 20000,
    balanceRemainingCents: 0,
    status: 'redeemed',
    recipientEmail: 'ada@example.test'
  });
  await require('../models/GiftVoucherRedemption').create({
    giftVoucherId: voucher._id,
    bookingId: voucherBooking._id,
    amountAppliedCents: 20000,
    status: 'confirmed'
  });
  const b3 = await computeConvertibleValueBreakdown({ booking: voucherBooking });
  assert.equal(b3.redeemedVoucherCents, 20000);
  assert.equal(b3.totalRecoverableCents, 20000);
  assert.equal(b3.restorationCents, 20000);
  assert.equal(b3.newCreditCents, 0);
  // Check that a 100% voucher reservation IS eligible (totalRecoverableCents > 0).
  const elig3 = await evaluateEligibility({ booking: voucherBooking });
  assert.equal(elig3.eligible, true, 'voucher-funded reservation must be eligible');
  assert.equal(elig3.financial.totalRecoverableCents, 20000);
});

test('partial refund reduces eligible value and is not confused with proposed amounts', async () => {
  const cabin = await createCabin('the-cabin', 'cabin');

  // Scenario 4: €500 cash, €150 confirmed refund.
  const booking = await bookingForEntity(cabin, 'cabin', {
    stripePaidAmountCents: 50000,
    cancellationSettlement: {
      outcome: 'cash_refunded',
      cashRefundAmountCents: 15000,
      cashRefundEvidence: { amountCents: 15000, reference: 'refund-123', note: 'partial' }
    }
  });
  const breakdown = await computeConvertibleValueBreakdown({ booking });
  assert.equal(breakdown.settledCashCents, 50000);
  assert.equal(breakdown.confirmedRefundCents, 15000);
  assert.equal(breakdown.totalRecoverableCents, 35000);
  assert.equal(breakdown.restorationCents, 0);
  assert.equal(breakdown.newCreditCents, 35000);

  // A proposed (pending) refund must not be counted.
  const withProposed = await bookingForEntity(cabin, 'cabin', {
    stripePaidAmountCents: 50000,
    cancellationSettlement: {
      outcome: 'cash_refund_pending',
      cashRefundAmountCents: 25000
      // No cashRefundEvidence — not a confirmed refund.
    }
  });
  const b2 = await computeConvertibleValueBreakdown({ booking: withProposed });
  assert.equal(b2.confirmedRefundCents, 0, 'proposed refund must not be counted');
  assert.equal(b2.totalRecoverableCents, 50000);
  assert.equal(b2.newCreditCents, 50000);
  assert.equal(b2.restorationCents, 0);
});

test('integrity guards: new + restoration equals total; restoration never exceeds total', async () => {
  const cabin = await createCabin('the-cabin', 'cabin');
  const booking = await bookingForEntity(cabin, 'cabin', { stripePaidAmountCents: 40000 });
  const breakdown = await computeConvertibleValueBreakdown({ booking });
  assert.equal(breakdown.ok, true);
  assert.equal(breakdown.newCreditCents + breakdown.restorationCents, breakdown.totalRecoverableCents);
  assert.ok(breakdown.restorationCents <= breakdown.totalRecoverableCents);
});

test('integrity guards: refund requires cashRefundEvidence with amountCents; fallback rejected', async () => {
  const cabin = await createCabin('the-cabin', 'cabin');
  // cashRefundAmountCents present but no cashRefundEvidence → must fail.
  const badRefund = await bookingForEntity(cabin, 'cabin', {
    stripePaidAmountCents: 20000,
    cancellationSettlement: { outcome: 'cash_refunded', cashRefundAmountCents: 5000 }
  });
  const r1 = await computeConvertibleValueBreakdown({ booking: badRefund });
  assert.equal(r1.ok, false);
  assert.ok(r1.reasons.includes('MISSING_REFUND_EVIDENCE'));

  // cashRefundEvidence with amountCents present → success.
  const goodRefund = await bookingForEntity(cabin, 'cabin', {
    stripePaidAmountCents: 20000,
    cancellationSettlement: {
      outcome: 'cash_refunded',
      cashRefundAmountCents: 5000,
      cashRefundEvidence: { amountCents: 5000, reference: 'ok' }
    }
  });
  const r2 = await computeConvertibleValueBreakdown({ booking: goodRefund });
  assert.equal(r2.ok, true);
  assert.equal(r2.confirmedRefundCents, 5000);
  assert.equal(r2.totalRecoverableCents, 15000);
  assert.equal(r2.newCreditCents, 15000);
});

test('integrity guards: voucher and stay-credit redemption evidence mismatches flagged independently', async () => {
  const cabin = await createCabin('the-cabin', 'cabin');
  // booking says 10000 voucher applied but no GiftVoucherRedemption record.
  const booking1 = await bookingForEntity(cabin, 'cabin', {
    stripePaidAmountCents: 20000,
    giftVoucherAppliedCents: 10000
  });
  const r1 = await computeConvertibleValueBreakdown({ booking: booking1 });
  assert.equal(r1.ok, false);
  assert.ok(r1.reasons.includes('VOUCHER_REDEMPTION_EVIDENCE_MISMATCH'));

  // booking says 5000 stay credit applied but no redemption record.
  const booking2 = await bookingForEntity(cabin, 'cabin', {
    stripePaidAmountCents: 20000,
    stayCreditAppliedCents: 5000
  });
  const r2 = await computeConvertibleValueBreakdown({ booking: booking2 });
  assert.equal(r2.ok, false);
  assert.ok(r2.reasons.includes('STAY_CREDIT_REDEMPTION_EVIDENCE_MISMATCH'));

  // Both zero → no mismatch (trivially consistent).
  const booking3 = await bookingForEntity(cabin, 'cabin', { stripePaidAmountCents: 20000 });
  const r3 = await computeConvertibleValueBreakdown({ booking: booking3 });
  assert.equal(r3.ok, true);
  assert.ok(!r3.reasons.some((r) => r.includes('REDEMPTION_EVIDENCE_MISMATCH')));
});

test('integrity guards: every toCents validation reason propagates and forces ok:false', async () => {
  const cabin = await createCabin('the-cabin', 'cabin');

  // Negative installed amount → NEGATIVE_ from a direct DB update.
  const negInstallment = await bookingForEntity(cabin, 'cabin', { stripePaidAmountCents: 0 });
  await BookingInstallment.create({
    bookingId: negInstallment._id, sequence: 1, amountCents: 100, currency: 'EUR',
    amountType: 'fixed_cents', dueRule: 'checkout', dueOffsetDays: 0, dueAtDateOnly: formatSofiaDateOnly(new Date()),
    cancellationTreatment: 'forfeit', status: 'paid'
  });
  await BookingInstallment.updateOne({ bookingId: negInstallment._id }, { $set: { amountCents: -500 } });
  const r1 = await computeConvertibleValueBreakdown({ booking: negInstallment });
  assert.equal(r1.ok, false);
  assert.ok(r1.reasons.some((r) => r.startsWith('NEGATIVE_') || r.startsWith('MISSING_')), `expected negative/missing reason in ${JSON.stringify(r1.reasons)}`);

  // Negative stripePaidAmountCents → NEGATIVE_ from direct DB update.
  const negStripe = await bookingForEntity(cabin, 'cabin', { stripePaidAmountCents: 20000 });
  await Booking.collection.updateOne({ _id: negStripe._id }, { $set: { stripePaidAmountCents: -100 } });
  const negStripeReloaded = await Booking.findById(negStripe._id).lean();
  const r2 = await computeConvertibleValueBreakdown({ booking: negStripeReloaded });
  assert.equal(r2.ok, false);
  assert.ok(r2.reasons.some((r) => r.startsWith('NEGATIVE_')), `expected NEGATIVE_ reason in ${JSON.stringify(r2.reasons)}`);

  // Fractional stripePaidAmountCents → FRACTIONAL_STRIPE_PAID_CENTS.
  const fracBooking = await bookingForEntity(cabin, 'cabin', { stripePaidAmountCents: 20000 });
  // bypass schema validation
  await Booking.updateOne({ _id: fracBooking._id }, { $set: { stripePaidAmountCents: 200.5 } });
  const reloaded = await Booking.findById(fracBooking._id).lean();
  const r3 = await computeConvertibleValueBreakdown({ booking: reloaded });
  assert.equal(r3.ok, false);
  assert.ok(r3.reasons.some((r) => r.startsWith('FRACTIONAL_')), `expected FRACTIONAL_ reason in ${JSON.stringify(r3.reasons)}`);
});

test('integrity guards: fractional cents are rejected with typed reason', async () => {
  const cabin = await createCabin('the-cabin', 'cabin');
  const booking = await bookingForEntity(cabin, 'cabin', { stripePaidAmountCents: 20000 });
  // stripePaidAmountCents is integer (20000), so it passes.
  // Test toCents directly: 200.5 cents is fractional.
  booking.stripePaidAmountCents = 200.5;
  // Force re-load (skip schema validation for test).
  await Booking.updateOne({ _id: booking._id }, { $set: { stripePaidAmountCents: 200.5 } });
  const reloaded = await Booking.findById(booking._id).lean();
  const breakdown = await computeConvertibleValueBreakdown({ booking: reloaded });
  assert.equal(breakdown.ok, false);
  assert.ok(
    breakdown.reasons.some((r) => r.startsWith('FRACTIONAL_')),
    `expected a FRACTIONAL_ reason in ${JSON.stringify(breakdown.reasons)}`
  );
});

test('integrity guards: one-cent redemption discrepancies are rejected (strict equality)', async () => {
  const cabin = await createCabin('the-cabin', 'cabin');

  // Voucher: booking records 10000, redemption record is 9999 (1-cent mismatch) → reject.
  const bVoucher = await bookingForEntity(cabin, 'cabin', {
    stripePaidAmountCents: 20000,
    giftVoucherAppliedCents: 10000
  });
  const gv = await require('../models/GiftVoucher').create({
    code: 'GV-ONECENT',
    amountOriginalCents: 10000,
    balanceRemainingCents: 0,
    status: 'redeemed',
    recipientEmail: 'ada@example.test'
  });
  await require('../models/GiftVoucherRedemption').create({
    giftVoucherId: gv._id,
    bookingId: bVoucher._id,
    amountAppliedCents: 9999,
    status: 'confirmed'
  });
  const rVoucher = await computeConvertibleValueBreakdown({ booking: bVoucher });
  assert.equal(rVoucher.ok, false);
  assert.ok(rVoucher.reasons.includes('VOUCHER_REDEMPTION_EVIDENCE_MISMATCH'));

  // Stay credit: booking records 5000, redemption record is 5001 (1-cent mismatch) → reject.
  const bCredit = await bookingForEntity(cabin, 'cabin', {
    stripePaidAmountCents: 20000,
    stayCreditAppliedCents: 5000
  });
  await StayCredit.create({
    code: 'SC-ONECENT',
    originBookingId: new mongoose.Types.ObjectId(),
    originInstallmentId: new mongoose.Types.ObjectId(),
    originInstallmentSequence: 1,
    guestEmail: 'ada@example.test',
    issuedCents: 5001,
    remainingCents: 0,
    status: 'redeemed',
    issuanceIdempotencyKey: 'stay-credit:redeem:one-cent',
    cashConvertible: false,
    redemptions: [{
      redemptionKey: 'stay-credit:reserve:one-cent',
      amountCents: 5001,
      bookingId: bCredit._id,
      redeemedAt: new Date()
    }]
  });
  const rCredit = await computeConvertibleValueBreakdown({ booking: bCredit });
  assert.equal(rCredit.ok, false);
  assert.ok(rCredit.reasons.includes('STAY_CREDIT_REDEMPTION_EVIDENCE_MISMATCH'));
});

test('integrity guards: invalid totalPrice cannot silently become zero', async () => {
  const cabin = await createCabin('the-cabin', 'cabin');

  // Missing totalPrice on a non-split booking requires review.
  const bMissing = await bookingForEntity(cabin, 'cabin', { stripePaidAmountCents: 20000 });
  await Booking.collection.updateOne({ _id: bMissing._id }, { $unset: { totalPrice: '' } });
  const rMissing = await computeConvertibleValueBreakdown({ booking: await Booking.findById(bMissing._id).lean() });
  assert.equal(rMissing.ok, false);
  assert.ok(rMissing.reasons.some((r) => r.startsWith('MISSING_TOTAL_PRICE')), JSON.stringify(rMissing.reasons));

  // NaN totalPrice requires review.
  const bNaN = await bookingForEntity(cabin, 'cabin', { stripePaidAmountCents: 20000 });
  await Booking.collection.updateOne({ _id: bNaN._id }, { $set: { totalPrice: 'not-a-number' } });
  // MongoDB rejects non-numeric for a Number path, so set via NaN-capable field using $set on a string cast is not possible;
  // simulate by passing an object directly to the service with NaN totalPrice.
  const directBooking = { ...(await Booking.findById(bNaN._id).lean()), totalPrice: NaN };
  const rNaN = await computeConvertibleValueBreakdown({ booking: directBooking });
  assert.equal(rNaN.ok, false);
  assert.ok(rNaN.reasons.some((r) => r.startsWith('NAN_TOTAL_PRICE')), JSON.stringify(rNaN.reasons));

  // Negative totalPrice requires review.
  const bNeg = await bookingForEntity(cabin, 'cabin', { stripePaidAmountCents: 20000 });
  await Booking.collection.updateOne({ _id: bNeg._id }, { $set: { totalPrice: -50 } });
  const rNeg = await computeConvertibleValueBreakdown({ booking: await Booking.findById(bNeg._id).lean() });
  assert.equal(rNeg.ok, false);
  assert.ok(rNeg.reasons.some((r) => r.startsWith('NEGATIVE_TOTAL_PRICE')), JSON.stringify(rNeg.reasons));
});
