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
    minNights: 1, pricePerNight, imageUrl: 'https://example.com/a.jpg', location: 'Bulgaria', isActive: true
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
    minNights: 1, imageUrl: 'https://example.com/l.jpg', location: 'Bulgaria', isActive: true
  });
}

async function attachStripePaid(booking) {
  const cents = booking.totalValueCents;
  booking.stripePaidAmountCents = cents;
  await booking.save();
  await Payment.create({
    reservationId: booking._id, provider: 'stripe',
    providerReference: `pi_xt_${crypto.randomBytes(6).toString('hex')}`,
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
    ManualReviewItem.deleteMany({}), OpsUser.deleteMany({})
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
  assert.equal(replacement.totalValueCents, 20000);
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

  // Before the difference is received, only the original 200 carries over.
  let preview = await getRebookCandidatesReadModel(up.targetBookingId, adminCtx());
  assert.equal(preview.transferableValueCents, 20000);

  await recordRebookDifferencePayment({ bookingId: up.targetBookingId, method: 'revolut', ctx: adminCtx() });
  preview = await getRebookCandidatesReadModel(up.targetBookingId, adminCtx());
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
