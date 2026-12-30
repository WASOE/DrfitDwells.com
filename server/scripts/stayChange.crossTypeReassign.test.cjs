/**
 * Cross-type reassignment (REBOOK) with price-difference settlement.
 * A-Frame (multi-unit) <-> Luxury Cabin, paid/complimentary upgrades,
 * cheaper destinations without automatic refund, recording a received
 * difference, and chained moves that keep paid value.
 *
 * Run: cd server && node --test scripts/stayChange.crossTypeReassign.test.cjs
 */
'use strict';

const test = require('node:test');
const assert = require('assert/strict');
const crypto = require('crypto');
const express = require('express');
const request = require('supertest');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const StayChange = require('../models/StayChange');
const Booking = require('../models/Booking');
const Cabin = require('../models/Cabin');
const CabinType = require('../models/CabinType');
const Unit = require('../models/Unit');
const Payment = require('../models/Payment');
const CabinNightClaim = require('../models/CabinNightClaim');
const UnitNightClaim = require('../models/UnitNightClaim');
const AvailabilityBlock = require('../models/AvailabilityBlock');
const AuditEvent = require('../models/AuditEvent');
const ManualReviewItem = require('../models/ManualReviewItem');
const OpsUser = require('../models/OpsUser');
const BookingInstallment = require('../models/BookingInstallment');
const ScheduledMessageJob = require('../models/ScheduledMessageJob');
const MessageAutomationRule = require('../models/MessageAutomationRule');
const {
  ENV_ARRIVAL_EMAIL_V2,
  ENV_ARRIVAL_AUTOMATION_V2
} = require('../services/messaging/arrival/arrivalFeatureFlags');
const { scheduleArrivalForConfirmedBooking } = require('../services/messaging/arrival/arrivalScheduleHandoffService');
const { buildArrivalStateKey } = require('../services/messaging/arrival/arrivalCommunicationRevision');
const orchestrator = require('../services/messaging/messageOrchestrator');
const { passesPaymentProofIncludingRebook } = require('../services/messaging/rebookPaymentProof');
const { aggregateRevenueSummary } = require('../services/ops/reporting/revenueMetricsService');
const { aggregateInsightsBookings } = require('../services/ops/reporting/insightsBookingsService');
const { aggregateInsightsReconciliation } = require('../services/ops/reporting/insightsReconciliationService');

const {
  rebookReservation,
  buildPayloadFingerprint,
  KIND
} = require('../services/stayChange/rebookStayChangeService');
const { recordRebookDifferencePayment } = require('../services/stayChange/rebookDifferencePaymentService');
const { getRebookCandidatesReadModel } = require('../services/ops/readModels/rebookCandidatesReadModel');
const { getReservationDetailReadModel } = require('../services/ops/readModels/reservationDetailReadModel');
const { classifyReservationPaymentStatus } = require('../services/ops/payment/reservationPaymentSignals');
const {
  claimCabinNights,
  ensureAuthoritativeUniqueIndexForTests: ensureCabinIdx
} = require('../services/inventory/cabinNightClaimService');
const {
  claimUnitNights,
  ensureAuthoritativeUniqueIndexForTests: ensureUnitIdx
} = require('../services/inventory/unitNightClaimService');
const { createOpsUser } = require('../services/ops/opsUserService');
const cutover = require('./stayChangeR1Cutover');
const { normalizeDateToSofiaDayStart } = require('../utils/dateTime');

let mongoServer;
let app;
let seq = 0;
const originalRebookEnabled = process.env.REBOOK_ENABLED;

function sofiaDay(daysAhead) {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + daysAhead);
  return normalizeDateToSofiaDayStart(d);
}

function adminCtx() {
  return {
    user: { id: 'admin-xt', role: 'admin' },
    route: 'test',
    req: { user: { id: 'admin-xt', role: 'admin' }, headers: {} }
  };
}

function idem(label) {
  return `idem-xt-${label}-${crypto.randomBytes(4).toString('hex')}`;
}

function codeOf(err) {
  return err?.details?.code || err?.code || null;
}

const legalAcceptance = {
  termsVersion: 't', activityRiskVersion: 'a', acceptedAt: new Date(),
  firstName: 'XT', lastName: 'Guest', checkbox1TextSnapshot: 'c1', checkbox2TextSnapshot: 'c2'
};

/** Valley-style A-Frame product: one CabinType, multi parent Cabin, physical units. */
async function seedAFrame(pricePerNight = 100, name = 'A-Frame') {
  seq += 1;
  const cabinType = await CabinType.create({
    name, slug: `a-frame-${seq}`, description: 'a-frame', capacity: 3, minGuests: 1,
    minNights: 1, pricePerNight, imageUrl: 'https://example.com/a.jpg', location: 'Bulgaria', isActive: true,
    propertyKind: 'valley'
  });
  await Cabin.create({
    name: `A-Frame parent ${seq}`, slug: `a-frame-parent-${seq}`, description: 'parent', inventoryType: 'multi',
    capacity: 3, pricePerNight, minNights: 1, imageUrl: 'https://example.com/p.jpg', location: 'Bulgaria',
    propertyKind: 'valley', cabinTypeId: cabinType._id, isActive: true
  });
  const units = [];
  for (let i = 1; i <= 3; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    units.push(await Unit.create({ cabinTypeId: cabinType._id, unitNumber: `AF-${seq}-${i}`, displayName: `A-Frame ${i}`, isActive: true }));
  }
  return { cabinType, units };
}

/** Luxury Cabin as a single-inventory cabin. */
async function seedLuxuryCabin(pricePerNight = 150) {
  seq += 1;
  return Cabin.create({
    name: 'Luxury Cabin', slug: `luxury-cabin-${seq}`, description: 'luxury', capacity: 4, pricePerNight,
    minNights: 1, imageUrl: 'https://example.com/l.jpg', location: 'Bulgaria', isActive: true, propertyKind: 'valley'
  });
}

async function attachStripePaid(booking) {
  const cents = booking.totalValueCents;
  const pi = `pi_xt_${crypto.randomBytes(6).toString('hex')}`;
  booking.stripePaidAmountCents = cents;
  booking.paymentMethod = 'stripe';
  booking.stripePaymentIntentId = pi;
  await booking.save();
  await Payment.create({
    reservationId: booking._id, provider: 'stripe',
    providerReference: pi,
    status: 'paid', amount: cents / 100, currency: 'eur', source: 'webhook'
  });
}

async function makeBooking({ cabinId = null, cabinTypeId = null, unitId = null, totalPrice, paid = true, checkIn, checkOut }) {
  const ci = checkIn || sofiaDay(30);
  const co = checkOut || sofiaDay(32);
  const booking = await Booking.create({
    ...(cabinId ? { cabinId } : { cabinTypeId, unitId }),
    checkIn: ci, checkOut: co, adults: 2, children: 0,
    guestInfo: { firstName: 'XT', lastName: 'Guest', email: `xt-${crypto.randomBytes(3).toString('hex')}@example.com`, phone: '+359800000000' },
    status: 'confirmed', totalPrice, totalValueCents: Math.round(totalPrice * 100),
    specialRequests: 'Late arrival', cleaningNotes: 'Extra towels', legalAcceptance
  });
  if (cabinId) {
    await claimCabinNights({ cabinId, bookingId: booking._id, checkIn: ci, checkOut: co, source: 'finalize' });
  } else {
    await claimUnitNights({ bookingId: booking._id, unitId, checkIn: ci, checkOut: co, source: 'finalize' });
  }
  if (paid) await attachStripePaid(booking);
  return booking;
}

async function classify(bookingId) {
  const booking = await Booking.findById(bookingId).lean();
  const sc = booking.settledByStayChangeId ? await StayChange.findById(booking.settledByStayChangeId).lean() : null;
  return classifyReservationPaymentStatus({
    booking,
    linkedPaymentTrail: await Payment.find({ reservationId: booking._id }).lean(),
    hasUnlinkedStripePayment: false,
    rebookStayChange: sc
  });
}

test.before(async () => {
  process.env.NODE_ENV = 'test';
  process.env.REBOOK_ENABLED = 'true';
  process.env.ADMIN_JWT_SECRET = 'xt-reassign-route-test-secret';
  mongoServer = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongoServer.getUri();
  await mongoose.connect(mongoServer.getUri(), { serverSelectionTimeoutMS: 10000 });
  await ensureCabinIdx();
  await ensureUnitIdx();
  await cutover.ensureR1IndexesForTests();
  app = express();
  app.use(express.json());
  app.use('/api/admin', require('../routes/adminRoutes'));
  app.use('/api/ops', require('../routes/ops/index'));
});

test.beforeEach(async () => {
  await Promise.all([
    StayChange.deleteMany({}), Booking.deleteMany({}), CabinNightClaim.deleteMany({}),
    UnitNightClaim.deleteMany({}), CabinType.deleteMany({}), Unit.deleteMany({}), Cabin.deleteMany({}),
    Payment.deleteMany({}), AvailabilityBlock.deleteMany({}), AuditEvent.collection.deleteMany({}),
    ManualReviewItem.deleteMany({}), OpsUser.deleteMany({}),
    ScheduledMessageJob.deleteMany({}), MessageAutomationRule.deleteMany({}),
    BookingInstallment.collection.deleteMany({})
  ]);
  await cutover.ensureR1IndexesForTests();
});

test.after(async () => {
  await mongoose.disconnect();
  if (mongoServer) await mongoServer.stop();
  if (originalRebookEnabled === undefined) delete process.env.REBOOK_ENABLED;
  else process.env.REBOOK_ENABLED = originalRebookEnabled;
});

test('candidates: A-Frame booking lists Luxury Cabin with prices and difference, excludes other A-Frame units', async () => {
  const aFrame = await seedAFrame(100);
  const luxury = await seedLuxuryCabin(150);
  const booking = await makeBooking({ cabinTypeId: aFrame.cabinType._id, unitId: aFrame.units[0]._id, totalPrice: 200 });
  const preview = await getRebookCandidatesReadModel(booking._id, adminCtx());
  assert.equal(preview.contractualTotalCents, 20000);
  assert.deepEqual(preview.candidates.map(c => c.label), ['Luxury Cabin']);
  const lux = preview.candidates[0];
  assert.equal(lux.targetCabinId, String(luxury._id));
  assert.equal(lux.canonicalTargetQuoteCents, 30000);
  assert.equal(lux.differenceCents, 10000);
  assert.equal(lux.priceChange, 'upgrade');
});

test('A-Frame -> Luxury Cabin paid upgrade (bank transfer): payments stay, difference outstanding, then marked paid', async () => {
  const aFrame = await seedAFrame(100);
  const luxury = await seedLuxuryCabin(150);
  const booking = await makeBooking({ cabinTypeId: aFrame.cabinType._id, unitId: aFrame.units[0]._id, totalPrice: 200 });
  const paymentsBefore = await Payment.find({}).lean();

  const result = await rebookReservation({
    bookingId: booking._id, targetCabinId: luxury._id, idempotencyKey: idem('paid-up'),
    upgradeSettlement: 'bank_transfer', additionalChargeCents: 10000, ctx: adminCtx()
  });
  assert.equal(result.status, 'completed');
  assert.equal(result.settlementType, 'paid_upgrade');
  assert.equal(result.money.additionalChargeCents, 10000);
  assert.equal(result.money.additionalChargeMethod, 'bank_transfer');
  assert.equal(result.money.waivedUpgradeCents, 0);

  const source = await Booking.findById(booking._id).lean();
  assert.equal(source.status, 'cancelled');
  assert.equal(source.cancellationSettlement.outcome, 'rebooked_or_moved');
  assert.equal(String(source.cancellationSettlement.replacementBookingId), result.targetBookingId);
  assert.deepEqual(await Payment.find({}).lean(), paymentsBefore, 'original payments untouched');
  assert.equal(await UnitNightClaim.countDocuments({ bookingId: booking._id }), 0, 'A-Frame unit released');

  const replacement = await Booking.findById(result.targetBookingId).lean();
  assert.equal(String(replacement.cabinId), String(luxury._id));
  assert.equal(replacement.totalValueCents, 30000);
  assert.equal(replacement.status, 'confirmed', 'fully paid original stays confirmed');
  assert.equal(replacement.specialRequests, 'Late arrival');
  assert.equal(replacement.cleaningNotes, 'Extra towels');
  assert.deepEqual(replacement.guestInfo, source.guestInfo);
  assert.equal(await classify(replacement._id), 'partial');

  const detail = await getReservationDetailReadModel(replacement._id);
  assert.equal(detail.paymentStatus, 'partial');
  assert.equal(detail.reassignment.role, 'replacement');
  assert.equal(detail.reassignment.originalPriceCents, 20000);
  assert.equal(detail.reassignment.destinationPriceCents, 30000);
  assert.equal(detail.reassignment.differenceCents, 10000);
  assert.deepEqual(
    { paid: detail.reassignment.difference.paid, outstanding: detail.reassignment.difference.outstandingCents },
    { paid: false, outstanding: 10000 }
  );
  const sourceDetail = await getReservationDetailReadModel(booking._id);
  assert.equal(sourceDetail.reassignment.role, 'original');
  assert.equal(sourceDetail.reassignment.replacementBookingId, result.targetBookingId);
  assert.equal(sourceDetail.paymentTrail.length, 1, 'payment history still on the original');

  const paid = await recordRebookDifferencePayment({
    bookingId: replacement._id, method: 'bank_transfer', reference: 'IBAN ref 42', ctx: adminCtx()
  });
  assert.equal(paid.amountCents, 10000);
  assert.equal(paid.alreadyRecorded, false);
  const again = await recordRebookDifferencePayment({ bookingId: replacement._id, method: 'revolut', ctx: adminCtx() });
  assert.equal(again.alreadyRecorded, true);
  assert.equal(again.paymentId, paid.paymentId);
  assert.equal(again.method, 'bank_transfer');

  const diffPayments = await Payment.find({ reservationId: replacement._id }).lean();
  assert.equal(diffPayments.length, 1);
  assert.equal(diffPayments[0].amount, 100);
  assert.equal(diffPayments[0].provider, 'ops_manual');
  assert.equal(diffPayments[0].metadata.method, 'bank_transfer');
  assert.equal(await classify(replacement._id), 'paid');
  const after = await getReservationDetailReadModel(replacement._id);
  assert.equal(after.paymentStatus, 'paid');
  assert.equal(after.reassignment.difference.paid, true);
  assert.equal(await AuditEvent.countDocuments({ action: 'reservation_rebook_difference_paid' }), 1);
  assert.deepEqual(await Payment.find({ reservationId: booking._id }).lean(), paymentsBefore);
});

test('Luxury Cabin -> A-Frame (cheaper): needs exact acknowledgement, nothing refunded', async () => {
  const aFrame = await seedAFrame(100);
  const luxury = await seedLuxuryCabin(150);
  const booking = await makeBooking({ cabinId: luxury._id, totalPrice: 300 });
  const paymentsBefore = await Payment.find({}).lean();

  const preview = await getRebookCandidatesReadModel(booking._id, adminCtx());
  const unit = preview.candidates.find(c => c.targetUnitId === String(aFrame.units[1]._id));
  assert.equal(unit.differenceCents, -10000);
  assert.equal(unit.priceChange, 'downgrade');
  assert.equal(unit.notRefundedCents, 10000);

  await assert.rejects(() => rebookReservation({
    bookingId: booking._id, targetCabinTypeId: aFrame.cabinType._id, targetUnitId: aFrame.units[1]._id,
    idempotencyKey: idem('down-noack'), ctx: adminCtx()
  }), err => codeOf(err) === 'DOWNGRADE_ACK_REQUIRED');

  const result = await rebookReservation({
    bookingId: booking._id, targetCabinTypeId: aFrame.cabinType._id, targetUnitId: aFrame.units[1]._id,
    idempotencyKey: idem('down'), downgradeDifferenceCents: 10000, ctx: adminCtx()
  });
  assert.equal(result.status, 'completed');
  assert.equal(result.settlementType, 'downgrade_no_refund');
  assert.equal(result.money.retainedCents, 10000);
  const sc = await StayChange.findById(result.stayChangeId).lean();
  assert.equal(sc.money.refundCents, 0);
  assert.equal(sc.money.creditCents, 0);

  const replacement = await Booking.findById(result.targetBookingId).lean();
  assert.equal(String(replacement.unitId), String(aFrame.units[1]._id));
  // Paid 300, kept 300 (no refund): the reservation value stays what was collected.
  assert.equal(replacement.totalValueCents, 30000);
  assert.equal(replacement.status, 'confirmed');
  assert.equal(await classify(replacement._id), 'paid');
  assert.deepEqual(await Payment.find({}).lean(), paymentsBefore, 'no refund or new payment rows');
  assert.equal(await CabinNightClaim.countDocuments({ bookingId: booking._id }), 0, 'Luxury Cabin released');
  await assert.rejects(() => recordRebookDifferencePayment({ bookingId: replacement._id, method: 'revolut', ctx: adminCtx() }),
    err => codeOf(err) === 'NO_REASSIGNMENT_DIFFERENCE');
});

test('chained: A-Frame -> Luxury (paid upgrade) -> back to A-Frame keeps paid value, no refund', async () => {
  const aFrame = await seedAFrame(100);
  const luxury = await seedLuxuryCabin(150);
  const booking = await makeBooking({ cabinTypeId: aFrame.cabinType._id, unitId: aFrame.units[0]._id, totalPrice: 200 });
  const up = await rebookReservation({
    bookingId: booking._id, targetCabinId: luxury._id, idempotencyKey: idem('chain-up'),
    upgradeSettlement: 'revolut', additionalChargeCents: 10000, ctx: adminCtx()
  });

  // Before the difference is received the replacement cannot move again.
  await assert.rejects(() => getRebookCandidatesReadModel(up.targetBookingId, adminCtx()),
    err => codeOf(err) === 'REASSIGNMENT_DIFFERENCE_OUTSTANDING');

  await recordRebookDifferencePayment({ bookingId: up.targetBookingId, method: 'revolut', ctx: adminCtx() });
  const preview = await getRebookCandidatesReadModel(up.targetBookingId, adminCtx());
  assert.equal(preview.contractualTotalCents, 30000);
  assert.equal(preview.transferableValueCents, 30000);
  assert.ok(preview.candidates.some(c => c.targetUnitId === String(aFrame.units[0]._id)), 'original unit is free again');

  const back = await rebookReservation({
    bookingId: up.targetBookingId, targetCabinTypeId: aFrame.cabinType._id, targetUnitId: aFrame.units[0]._id,
    idempotencyKey: idem('chain-back'), downgradeDifferenceCents: 10000, ctx: adminCtx()
  });
  assert.equal(back.status, 'completed');
  assert.equal(back.money.transferredValueCents, 30000);
  assert.equal(back.money.retainedCents, 10000);
  const final = await Booking.findById(back.targetBookingId).lean();
  assert.equal(final.status, 'confirmed');
  assert.equal(final.totalValueCents, 30000);
  assert.equal(final.rebookReporting.carriedCashCents, 30000, 'Stripe 200 + Revolut 100 carried');
  assert.equal(await classify(final._id), 'paid');
  assert.equal(await Payment.countDocuments({ status: 'refunded' }), 0);
  assert.equal(await Payment.countDocuments({ reservationId: booking._id }), 1);
  assert.equal(await Payment.countDocuments({ reservationId: up.targetBookingId }), 1);
});

test('multi -> multi: A-Frame unit -> Luxury Cabin type unit, complimentary upgrade', async () => {
  const aFrame = await seedAFrame(100);
  const luxuryType = await seedAFrame(150, 'Luxury Cabin'); // Luxury modelled as a multi-unit type
  const booking = await makeBooking({ cabinTypeId: aFrame.cabinType._id, unitId: aFrame.units[0]._id, totalPrice: 200 });
  const result = await rebookReservation({
    bookingId: booking._id, targetCabinTypeId: luxuryType.cabinType._id, targetUnitId: luxuryType.units[0]._id,
    idempotencyKey: idem('comp'), upgradeSettlement: 'complimentary', waiveUpgradeCents: 10000, ctx: adminCtx()
  });
  assert.equal(result.settlementType, 'complimentary_upgrade');
  const replacement = await Booking.findById(result.targetBookingId).lean();
  assert.equal(replacement.totalValueCents, 20000);
  assert.equal(await classify(replacement._id), 'paid');
  await assert.rejects(() => recordRebookDifferencePayment({ bookingId: replacement._id, method: 'bank_transfer', ctx: adminCtx() }),
    err => codeOf(err) === 'NO_REASSIGNMENT_DIFFERENCE');
});

test('upgrade settlement must be chosen and match the exact difference; nothing is written on rejection', async () => {
  const aFrame = await seedAFrame(100);
  const luxury = await seedLuxuryCabin(150);
  const booking = await makeBooking({ cabinTypeId: aFrame.cabinType._id, unitId: aFrame.units[0]._id, totalPrice: 200 });
  const base = { bookingId: booking._id, targetCabinId: luxury._id, ctx: adminCtx() };
  await assert.rejects(() => rebookReservation({ ...base, idempotencyKey: idem('none') }),
    err => codeOf(err) === 'UPGRADE_WAIVER_REQUIRED');
  await assert.rejects(() => rebookReservation({ ...base, idempotencyKey: idem('stale'), upgradeSettlement: 'bank_transfer', additionalChargeCents: 9000 }),
    err => codeOf(err) === 'PRICE_DIFFERENCE_CHANGED');
  await assert.rejects(() => rebookReservation({ ...base, idempotencyKey: idem('both'), upgradeSettlement: 'revolut', additionalChargeCents: 10000, waiveUpgradeCents: 10000 }),
    err => codeOf(err) === 'UPGRADE_SETTLEMENT_INVALID');
  await assert.rejects(() => rebookReservation({ ...base, idempotencyKey: idem('bad'), upgradeSettlement: 'stripe', additionalChargeCents: 10000 }),
    err => codeOf(err) === 'UPGRADE_SETTLEMENT_INVALID');
  assert.equal(await StayChange.countDocuments(), 0);
  assert.equal((await Booking.findById(booking._id)).status, 'confirmed');
});

test('paid upgrade retry with the same key is idempotent; a different method under that key conflicts', async () => {
  const aFrame = await seedAFrame(100);
  const luxury = await seedLuxuryCabin(150);
  const booking = await makeBooking({ cabinTypeId: aFrame.cabinType._id, unitId: aFrame.units[0]._id, totalPrice: 200 });
  const key = idem('retry');
  const args = { bookingId: booking._id, targetCabinId: luxury._id, idempotencyKey: key, upgradeSettlement: 'bank_transfer', additionalChargeCents: 10000, ctx: adminCtx() };
  const first = await rebookReservation(args);
  const retry = await rebookReservation(args);
  assert.equal(retry.targetBookingId, first.targetBookingId);
  await assert.rejects(() => rebookReservation({ ...args, upgradeSettlement: 'revolut' }),
    err => codeOf(err) === 'IDEMPOTENCY_KEY_CONFLICT');
  assert.equal(await StayChange.countDocuments({ kind: KIND }), 1);
});

test('fingerprints of pre-existing operations are unchanged by the optional settlement keys', () => {
  const values = {
    kind: KIND, bookingId: new mongoose.Types.ObjectId(), targetCommercialProductKey: 'cabin:x',
    targetCabinId: new mongoose.Types.ObjectId(), checkIn: sofiaDay(5), checkOut: sofiaDay(7), adults: 2, children: 0,
    canonicalTargetQuoteCents: 25000, waiveUpgradeCents: 5000, acceptExternalHoldWarnings: false, reason: 'r'
  };
  const legacy = buildPayloadFingerprint(values);
  assert.equal(buildPayloadFingerprint({ ...values, additionalChargeCents: 0, additionalChargeMethod: null, downgradeDifferenceCents: 0 }), legacy);
  assert.notEqual(buildPayloadFingerprint({ ...values, additionalChargeCents: 5000, additionalChargeMethod: 'revolut' }), legacy);
});

test('mark difference paid: admin only, rejects non-replacement bookings', async () => {
  const aFrame = await seedAFrame(100);
  const booking = await makeBooking({ cabinTypeId: aFrame.cabinType._id, unitId: aFrame.units[0]._id, totalPrice: 200 });
  await assert.rejects(() => recordRebookDifferencePayment({ bookingId: booking._id, method: 'revolut', ctx: { user: { role: 'operator' } } }),
    err => err.code === 'PERMISSION_DENIED');
  await assert.rejects(() => recordRebookDifferencePayment({ bookingId: booking._id, method: 'cash', ctx: adminCtx() }),
    err => codeOf(err) === 'METHOD_INVALID');
  await assert.rejects(() => recordRebookDifferencePayment({ bookingId: booking._id, method: 'revolut', ctx: adminCtx() }),
    err => codeOf(err) === 'NO_REASSIGNMENT_DIFFERENCE');
  assert.equal(await Payment.countDocuments({ provider: 'ops_manual' }), 0);
});

test('HTTP: candidates -> rebook (Revolut upgrade) -> detail -> mark paid through the OPS routes', async () => {
  await createOpsUser({ email: 'xt.admin@test.local', name: 'Admin', password: 'pass-123456', role: 'admin' });
  const login = await request(app).post('/api/admin/login').send({ username: 'xt.admin@test.local', password: 'pass-123456' });
  assert.equal(login.status, 200, login.body?.message);
  const auth = { Authorization: `Bearer ${login.body.token}` };

  const aFrame = await seedAFrame(100);
  const luxury = await seedLuxuryCabin(150);
  const booking = await makeBooking({ cabinTypeId: aFrame.cabinType._id, unitId: aFrame.units[0]._id, totalPrice: 200 });

  const candidates = await request(app).get(`/api/ops/reservations/${booking._id}/rebook-candidates`).set(auth);
  assert.equal(candidates.status, 200, JSON.stringify(candidates.body));
  const lux = candidates.body.data.candidates.find(c => c.targetCabinId === String(luxury._id));

  const unknown = await request(app).post(`/api/ops/reservations/${booking._id}/actions/rebook`).set(auth)
    .send({ idempotencyKey: idem('http-x'), targetCabinId: lux.targetCabinId, chargeCard: true });
  assert.equal(unknown.status, 400);

  const rebook = await request(app).post(`/api/ops/reservations/${booking._id}/actions/rebook`).set(auth).send({
    idempotencyKey: idem('http'), targetCabinId: lux.targetCabinId,
    upgradeSettlement: 'revolut', additionalChargeCents: lux.differenceCents, reason: 'ops_reassign'
  });
  assert.equal(rebook.status, 200, JSON.stringify(rebook.body));
  const replacementId = rebook.body.data.targetBookingId;

  const detail = await request(app).get(`/api/ops/reservations/${replacementId}`).set(auth);
  assert.equal(detail.status, 200);
  assert.equal(detail.body.data.paymentStatus, 'partial');
  assert.equal(detail.body.data.reassignment.difference.outstandingCents, 10000);

  const badMethod = await request(app).post(`/api/ops/reservations/${replacementId}/actions/rebook-difference-paid`).set(auth).send({ method: 'card' });
  assert.equal(badMethod.status, 400);
  const marked = await request(app).post(`/api/ops/reservations/${replacementId}/actions/rebook-difference-paid`).set(auth)
    .send({ method: 'revolut', reference: 'REV-1' });
  assert.equal(marked.status, 200, JSON.stringify(marked.body));

  const after = await request(app).get(`/api/ops/reservations/${replacementId}`).set(auth);
  assert.equal(after.body.data.paymentStatus, 'paid');
  assert.equal(after.body.data.reassignment.difference.paid, true);
});

// ---------------------------------------------------------------------------
// Guest communications
// ---------------------------------------------------------------------------

function withArrivalAutomation(fn) {
  return async () => {
    process.env[ENV_ARRIVAL_EMAIL_V2] = '1';
    process.env[ENV_ARRIVAL_AUTOMATION_V2] = '1';
    try { await fn(); } finally {
      delete process.env[ENV_ARRIVAL_EMAIL_V2];
      delete process.env[ENV_ARRIVAL_AUTOMATION_V2];
    }
  };
}

const ARRIVAL_RULE = 'arrival_instructions_pre_arrival_valley';

test('communications: replacement is scheduled for arrival like any confirmed booking; original jobs cancelled', withArrivalAutomation(async () => {
  const aFrame = await seedAFrame(100);
  const luxury = await seedLuxuryCabin(150);
  const booking = await makeBooking({ cabinTypeId: aFrame.cabinType._id, unitId: aFrame.units[0]._id, totalPrice: 200 });
  await scheduleArrivalForConfirmedBooking({ bookingId: booking._id, source: 'test' });
  assert.equal(await ScheduledMessageJob.countDocuments({ bookingId: booking._id, ruleKey: ARRIVAL_RULE, status: 'scheduled' }), 1);

  const result = await rebookReservation({
    bookingId: booking._id, targetCabinId: luxury._id, idempotencyKey: idem('comms'),
    upgradeSettlement: 'complimentary', waiveUpgradeCents: 10000, ctx: adminCtx()
  });
  const replacement = await Booking.findById(result.targetBookingId).lean();
  assert.equal(replacement.suppressGuestEmail, false);
  assert.equal(replacement.sendGuestConfirmationEmail, false, 'no new booking confirmation for a move');

  const replacementJobs = await ScheduledMessageJob.find({ bookingId: replacement._id, ruleKey: ARRIVAL_RULE }).lean();
  assert.equal(replacementJobs.length, 1);
  assert.equal(replacementJobs[0].status, 'scheduled');
  assert.equal(replacementJobs[0].payloadSnapshot.purpose, 'initial');
  assert.equal(await ScheduledMessageJob.countDocuments({ bookingId: booking._id, status: 'scheduled' }), 0,
    'original booking keeps no active arrival jobs');
}));

test('communications: arrival already sent for the original -> replacement gets a correction, not a duplicate initial', withArrivalAutomation(async () => {
  const aFrame = await seedAFrame(100);
  const luxury = await seedLuxuryCabin(150);
  const booking = await makeBooking({ cabinTypeId: aFrame.cabinType._id, unitId: aFrame.units[0]._id, totalPrice: 200 });
  const stateKey = buildArrivalStateKey(booking, 'valley');
  await Booking.updateOne({ _id: booking._id }, { $set: { arrivalCommsV2: {
    scheduleGeneration: 3, communicationRevision: 0, lastCommunicatedRevision: 0, lastCommunicatedStateKey: stateKey
  } } });
  const result = await rebookReservation({
    bookingId: booking._id, targetCabinId: luxury._id, idempotencyKey: idem('comms-sent'),
    upgradeSettlement: 'complimentary', waiveUpgradeCents: 10000, ctx: adminCtx()
  });
  const replacement = await Booking.findById(result.targetBookingId).lean();
  assert.equal(replacement.arrivalCommsV2.lastCommunicatedStateKey, stateKey);
  const jobs = await ScheduledMessageJob.find({ bookingId: replacement._id, ruleKey: ARRIVAL_RULE }).lean();
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].payloadSnapshot.purpose, 'correction', 'guest is told about the new accommodation');
}));

test('communications: guest email opt-out is preserved, not forced on or off', withArrivalAutomation(async () => {
  const aFrame = await seedAFrame(100);
  const luxury = await seedLuxuryCabin(150);
  const booking = await makeBooking({ cabinTypeId: aFrame.cabinType._id, unitId: aFrame.units[0]._id, totalPrice: 200 });
  await Booking.updateOne({ _id: booking._id }, { $set: { suppressGuestEmail: true } });
  const result = await rebookReservation({
    bookingId: booking._id, targetCabinId: luxury._id, idempotencyKey: idem('suppressed'),
    upgradeSettlement: 'complimentary', waiveUpgradeCents: 10000, ctx: adminCtx()
  });
  assert.equal((await Booking.findById(result.targetBookingId).lean()).suppressGuestEmail, true);
  assert.equal(await ScheduledMessageJob.countDocuments({ bookingId: result.targetBookingId, status: 'scheduled' }), 0);
}));

test('communications: guest automation rules accept the original payment proof for a replacement (incl. chains)', async () => {
  const aFrame = await seedAFrame(100);
  const luxury = await seedLuxuryCabin(150);
  const booking = await makeBooking({ cabinTypeId: aFrame.cabinType._id, unitId: aFrame.units[0]._id, totalPrice: 200 });
  const up = await rebookReservation({
    bookingId: booking._id, targetCabinId: luxury._id, idempotencyKey: idem('gma-1'),
    upgradeSettlement: 'complimentary', waiveUpgradeCents: 10000, ctx: adminCtx()
  });
  const back = await rebookReservation({
    bookingId: up.targetBookingId, targetCabinTypeId: aFrame.cabinType._id, targetUnitId: aFrame.units[2]._id,
    idempotencyKey: idem('gma-2'), ctx: adminCtx()
  });
  const guard = orchestrator.__internals.passesPaymentProofGuard;
  const replacement = await Booking.findById(back.targetBookingId).lean();
  assert.equal(guard(replacement), false, 'replacement has no own Stripe proof by design');
  assert.equal(await passesPaymentProofIncludingRebook(replacement, guard), true);

  const stoneHouse = await seedAFrame(100, 'Stone House');
  const unpaid = await makeBooking({ cabinTypeId: aFrame.cabinType._id, unitId: aFrame.units[1]._id, totalPrice: 200, paid: false });
  const moved = await rebookReservation({
    bookingId: unpaid._id, targetCabinTypeId: stoneHouse.cabinType._id, targetUnitId: stoneHouse.units[0]._id,
    idempotencyKey: idem('gma-3'), ctx: adminCtx()
  });
  assert.equal(await passesPaymentProofIncludingRebook(await Booking.findById(moved.targetBookingId).lean(), guard), false,
    'no proof is invented when the original had none');

  process.env.MESSAGE_ORCHESTRATOR_ENABLED = '1';
  try {
    await MessageAutomationRule.create({
      ruleKey: 'xt_guest_pre_arrival', triggerType: 'time_relative_to_check_in', triggerConfig: { offsetHours: -24 },
      propertyScope: 'valley', channelStrategy: 'email_only', templateKeyByChannel: { email: 'x' },
      enabled: true, mode: 'shadow', audience: 'guest', requiredBookingStatus: ['confirmed']
    });
    await orchestrator.notifyBookingCreated({ bookingId: replacement._id });
    assert.equal(await ScheduledMessageJob.countDocuments({ bookingId: replacement._id, ruleKey: 'xt_guest_pre_arrival' }), 1);
  } finally {
    delete process.env.MESSAGE_ORCHESTRATOR_ENABLED;
  }
});

// ---------------------------------------------------------------------------
// Revenue reporting
// ---------------------------------------------------------------------------

function reportWindow() {
  const fmt = (d) => require('../utils/dateTime').formatSofiaDateOnly(d);
  return { from: fmt(sofiaDay(0)), to: fmt(sofiaDay(60)) };
}

test('reporting: revenue and cash collected are preserved across moves, incl. cheaper moves; no false cancellations', async () => {
  const aFrame = await seedAFrame(100);
  const luxury = await seedLuxuryCabin(150);
  const { from, to } = reportWindow();
  const base = { propertyKind: 'valley', from, to, revenueBasis: 'checkIn' };

  // Stay 1: A-Frame 200 (Stripe) -> Luxury paid upgrade, 100 received by Revolut.
  const s1 = await makeBooking({ cabinTypeId: aFrame.cabinType._id, unitId: aFrame.units[0]._id, totalPrice: 200 });
  const up = await rebookReservation({
    bookingId: s1._id, targetCabinId: luxury._id, idempotencyKey: idem('rep-up'),
    upgradeSettlement: 'revolut', additionalChargeCents: 10000, ctx: adminCtx()
  });
  // Stay 2 (other dates): Luxury 300 (Stripe) -> A-Frame 200, nothing refunded.
  const s2 = await makeBooking({ cabinId: luxury._id, totalPrice: 300, checkIn: sofiaDay(40), checkOut: sofiaDay(42) });
  const down = await rebookReservation({
    bookingId: s2._id, targetCabinTypeId: aFrame.cabinType._id, targetUnitId: aFrame.units[1]._id,
    idempotencyKey: idem('rep-down'), downgradeDifferenceCents: 10000, ctx: adminCtx()
  });

  let summary = await aggregateRevenueSummary(base);
  assert.equal(summary.metrics.bookingCount, 2);
  assert.equal(summary.metrics.cancelledCount, 0, 'a move is not a cancellation');
  assert.equal(summary.metrics.grossBookedRevenueCents, 30000 + 30000);
  assert.equal(summary.metrics.cashCollectedCents, 20000 + 30000, 'Stripe cash carried; difference not yet received');

  await recordRebookDifferencePayment({ bookingId: up.targetBookingId, method: 'revolut', ctx: adminCtx() });
  summary = await aggregateRevenueSummary(base);
  assert.equal(summary.metrics.cashCollectedCents, 30000 + 30000, 'received difference counted once');
  const replacement = await Booking.findById(up.targetBookingId).lean();
  assert.equal(+replacement.createdAt, +s1.createdAt, 'booking date stays the original sale date');

  const insights = await aggregateInsightsBookings({ ...base, status: 'active' });
  const rows = new Map(insights.rows.map(r => [r.bookingId, r]));
  assert.deepEqual([...rows.keys()].sort(), [up.targetBookingId, down.targetBookingId].sort());
  assert.equal(rows.get(down.targetBookingId).bookedRevenueCents, 30000);
  assert.equal(rows.get(down.targetBookingId).paymentSnapshotAtBookingCents, 30000);
  assert.equal(rows.get(up.targetBookingId).paymentSnapshotAtBookingCents, 30000);

  const recon = await aggregateInsightsReconciliation(base);
  assert.equal(recon.variance.snapshotVsLinkedLedgerCents, 0, 'carried cash matches the original Payments + difference');
});

test('reporting: channel of the original sale is kept for the replacement (JS and Mongo paths)', async () => {
  const aFrame = await seedAFrame(100);
  const luxury = await seedLuxuryCabin(150);
  const booking = await makeBooking({ cabinTypeId: aFrame.cabinType._id, unitId: aFrame.units[0]._id, totalPrice: 200 });
  await Booking.updateOne({ _id: booking._id }, { $set: { 'provenance.source': 'guest_portal' } });
  const moved = await rebookReservation({
    bookingId: booking._id, targetCabinId: luxury._id, idempotencyKey: idem('chan'),
    upgradeSettlement: 'complimentary', waiveUpgradeCents: 10000, ctx: adminCtx()
  });
  const { from, to } = reportWindow();
  const summary = await aggregateRevenueSummary({ propertyKind: 'valley', from, to, revenueBasis: 'checkIn', channel: 'website' });
  assert.equal(summary.metrics.bookingCount, 1);
  assert.equal(summary.channelBreakdown.website.revenueCents, 20000);
  const insights = await aggregateInsightsBookings({ propertyKind: 'valley', from, to, revenueBasis: 'checkIn', channel: 'website', status: 'active' });
  assert.deepEqual(insights.rows.map(r => r.bookingId), [moved.targetBookingId]);
  assert.equal(insights.rows[0].channel, 'website');
});

// ---------------------------------------------------------------------------
// Independent review findings (PR #119)
// ---------------------------------------------------------------------------

test('review M1: a replacement with an outstanding upgrade difference cannot be reassigned until it is paid', async () => {
  const aFrame = await seedAFrame(100);
  const luxury = await seedLuxuryCabin(150);
  const other = await seedLuxuryCabin(150);
  const booking = await makeBooking({ cabinTypeId: aFrame.cabinType._id, unitId: aFrame.units[0]._id, totalPrice: 200 });
  const up = await rebookReservation({
    bookingId: booking._id, targetCabinId: luxury._id, idempotencyKey: idem('m1-up'),
    upgradeSettlement: 'bank_transfer', additionalChargeCents: 10000, ctx: adminCtx()
  });
  await assert.rejects(() => getRebookCandidatesReadModel(up.targetBookingId, adminCtx()),
    err => codeOf(err) === 'REASSIGNMENT_DIFFERENCE_OUTSTANDING');
  await assert.rejects(() => rebookReservation({
    bookingId: up.targetBookingId, targetCabinId: other._id, idempotencyKey: idem('m1-again'), ctx: adminCtx()
  }), err => codeOf(err) === 'REASSIGNMENT_DIFFERENCE_OUTSTANDING');
  assert.equal(await StayChange.countDocuments({ bookingId: up.targetBookingId }), 0);
  assert.equal((await Booking.findById(up.targetBookingId).lean()).status, 'confirmed');

  await recordRebookDifferencePayment({ bookingId: up.targetBookingId, method: 'bank_transfer', ctx: adminCtx() });
  const again = await rebookReservation({
    bookingId: up.targetBookingId, targetCabinId: other._id, idempotencyKey: idem('m1-ok'), ctx: adminCtx()
  });
  assert.equal(again.settlementType, 'equal_price');
  assert.equal(again.money.transferredValueCents, 30000);
  const r2 = await Booking.findById(again.targetBookingId).lean();
  assert.equal(r2.status, 'confirmed');
  assert.equal(await classify(r2._id), 'paid');
});

test('review m1: no difference payment while a reassignment owns the booking', async () => {
  const aFrame = await seedAFrame(100);
  const luxury = await seedLuxuryCabin(150);
  const booking = await makeBooking({ cabinTypeId: aFrame.cabinType._id, unitId: aFrame.units[0]._id, totalPrice: 200 });
  const up = await rebookReservation({
    bookingId: booking._id, targetCabinId: luxury._id, idempotencyKey: idem('m1b'),
    upgradeSettlement: 'revolut', additionalChargeCents: 10000, ctx: adminCtx()
  });
  await Booking.updateOne({ _id: up.targetBookingId }, { $set: { rebookSourceOwnerId: new mongoose.Types.ObjectId() } });
  await assert.rejects(() => recordRebookDifferencePayment({ bookingId: up.targetBookingId, method: 'revolut', ctx: adminCtx() }),
    err => codeOf(err) === 'REASSIGNMENT_IN_PROGRESS');
  assert.equal(await Payment.countDocuments({ reservationId: up.targetBookingId }), 0);
});

test('review m2: a recorded difference does not mark a partly paid replacement as paid', async () => {
  const aFrame = await seedAFrame(100);
  const luxury = await seedLuxuryCabin(150);
  const booking = await makeBooking({ cabinTypeId: aFrame.cabinType._id, unitId: aFrame.units[0]._id, totalPrice: 200, paid: false });
  const pi = `pi_xt_${crypto.randomBytes(6).toString('hex')}`;
  await Booking.updateOne({ _id: booking._id }, { $set: { stripePaidAmountCents: 5000, paymentMethod: 'stripe', stripePaymentIntentId: pi } });
  await Payment.create({ reservationId: booking._id, provider: 'stripe', providerReference: pi, status: 'paid', amount: 50, currency: 'eur', source: 'webhook' });
  const up = await rebookReservation({
    bookingId: booking._id, targetCabinId: luxury._id, idempotencyKey: idem('m2'),
    upgradeSettlement: 'bank_transfer', additionalChargeCents: 10000, ctx: adminCtx()
  });
  assert.equal(await classify(up.targetBookingId), 'partial');
  await recordRebookDifferencePayment({ bookingId: up.targetBookingId, method: 'bank_transfer', ctx: adminCtx() });
  assert.equal(await classify(up.targetBookingId), 'partial', '50 + 100 of 300 is not paid');
  assert.equal((await getReservationDetailReadModel(up.targetBookingId)).paymentStatus, 'partial');
});

test('review m3: retrying a completed reassignment restores missing guest scheduling', withArrivalAutomation(async () => {
  const aFrame = await seedAFrame(100);
  const luxury = await seedLuxuryCabin(150);
  const booking = await makeBooking({ cabinTypeId: aFrame.cabinType._id, unitId: aFrame.units[0]._id, totalPrice: 200 });
  const args = { bookingId: booking._id, targetCabinId: luxury._id, idempotencyKey: idem('m3'),
    upgradeSettlement: 'complimentary', waiveUpgradeCents: 10000, ctx: adminCtx() };
  const first = await rebookReservation(args);
  await ScheduledMessageJob.deleteMany({ bookingId: first.targetBookingId }); // simulate interrupted projection
  const retry = await rebookReservation(args);
  assert.equal(retry.targetBookingId, first.targetBookingId);
  assert.equal(await ScheduledMessageJob.countDocuments({ bookingId: first.targetBookingId, ruleKey: ARRIVAL_RULE, status: 'scheduled' }), 1);
}));

test('split payment: unpaid instalments block reassignment; settled instalments do not', async () => {
  const aFrame = await seedAFrame(100);
  const luxury = await seedLuxuryCabin(150);
  const booking = await makeBooking({ cabinTypeId: aFrame.cabinType._id, unitId: aFrame.units[0]._id, totalPrice: 200 });
  await BookingInstallment.collection.insertMany([
    { bookingId: booking._id, sequence: 1, status: 'paid', amountCents: 10000 },
    { bookingId: booking._id, sequence: 2, status: 'scheduled', amountCents: 10000 }
  ]);
  const args = { bookingId: booking._id, targetCabinId: luxury._id, upgradeSettlement: 'complimentary', waiveUpgradeCents: 10000, ctx: adminCtx() };
  await assert.rejects(() => rebookReservation({ ...args, idempotencyKey: idem('split-open') }),
    err => codeOf(err) === 'SPLIT_PAYMENT_OPEN');
  assert.equal(await StayChange.countDocuments(), 0);
  await BookingInstallment.collection.updateOne({ bookingId: booking._id, sequence: 2 }, { $set: { status: 'paid' } });
  const ok = await rebookReservation({ ...args, idempotencyKey: idem('split-done') });
  assert.equal(ok.status, 'completed');
});

test('review nit: carried cash uses the verified difference Payment, not a stale reporting projection', async () => {
  const aFrame = await seedAFrame(100);
  const luxury = await seedLuxuryCabin(150);
  const booking = await makeBooking({ cabinTypeId: aFrame.cabinType._id, unitId: aFrame.units[0]._id, totalPrice: 200 });
  const up = await rebookReservation({
    bookingId: booking._id, targetCabinId: luxury._id, idempotencyKey: idem('nit1'),
    upgradeSettlement: 'revolut', additionalChargeCents: 10000, ctx: adminCtx()
  });
  await recordRebookDifferencePayment({ bookingId: up.targetBookingId, method: 'revolut', ctx: adminCtx() });
  // Simulate the projection update failing after the Payment was written.
  await Booking.updateOne({ _id: up.targetBookingId }, { $set: { 'rebookReporting.differencePaidCents': 0 } });
  const back = await rebookReservation({
    bookingId: up.targetBookingId, targetCabinTypeId: aFrame.cabinType._id, targetUnitId: aFrame.units[0]._id,
    idempotencyKey: idem('nit1-back'), downgradeDifferenceCents: 10000, ctx: adminCtx()
  });
  assert.equal((await Booking.findById(back.targetBookingId).lean()).rebookReporting.carriedCashCents, 30000);
});
