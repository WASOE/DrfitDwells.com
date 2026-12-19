/**
 * Scratch runtime smoke for REBOOK-S1.7 authoritative writers.
 * Run: cd server && node --test ../.scratch/s17-authoritative-smoke.test.cjs
 */
'use strict';

process.env.CABIN_NIGHT_CLAIM_MODE = 'authoritative';

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const SERVER = __dirname;
const req = (rel) => require(require('node:path').join(SERVER, rel));

const Booking = req('models/Booking');
const Cabin = req('models/Cabin');
const CabinNightClaim = req('models/CabinNightClaim');
const AvailabilityBlock = req('models/AvailabilityBlock');
const { AUTHORITATIVE_UNIQUE_INDEX_SPEC } = req('models/CabinNightClaim');
const { normalizeDateToSofiaDayStart, formatSofiaDateOnly } = req('utils/dateTime');
const {
  createManualReservation,
  editReservationDates,
  reassignReservation,
  transitionReservation
} = req('services/ops/domain/reservationWriteService');
const {
  assertCabinNightClaimAuthoritativeBootReady
} = req('services/inventory/cabinNightClaimAuthoritativeBoot');
const { archiveReservation, deleteFixtureReservation } = req(
  'services/maintenance/maintenanceOpsService'
);

let mongoServer;

function sofiaDay(d) {
  return normalizeDateToSofiaDayStart(`${d}T12:00:00.000Z`);
}

function adminCtx(extra = {}) {
  return {
    user: { role: 'admin', id: new mongoose.Types.ObjectId(), email: 'a@example.com' },
    req: { headers: {}, ip: '127.0.0.1' },
    ...extra
  };
}

async function makeCabin(name = 'S17') {
  return Cabin.create({
    name: `${name}-${new mongoose.Types.ObjectId()}`,
    location: 'Valley',
    description: 'smoke',
    imageUrl: 'https://example.com/c.jpg',
    capacity: 2,
    pricePerNight: 100,
    isActive: true
  });
}

async function nights(bookingId) {
  const rows = await CabinNightClaim.find({ bookingId }).lean();
  return rows.map((r) => formatSofiaDateOnly(r.night)).sort();
}

const guest = () => ({
  firstName: 'Test',
  lastName: 'Guest',
  email: `s17-${new mongoose.Types.ObjectId()}@example.com`,
  phone: '+35900000000'
});

test.before(async () => {
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri(), { dbName: 's17smoke' });
  await CabinNightClaim.collection.createIndex(
    AUTHORITATIVE_UNIQUE_INDEX_SPEC.keys,
    AUTHORITATIVE_UNIQUE_INDEX_SPEC.options
  );
});

test.after(async () => {
  await mongoose.disconnect();
  if (mongoServer) await mongoServer.stop();
});

test('boot gate passes with the exact unique index present', async () => {
  const boot = await assertCabinNightClaimAuthoritativeBootReady({ processName: 'smoke' });
  assert.equal(boot.required, true);
  assert.equal(boot.ok, true);
});

test('manual create claims target nights before persistence', async () => {
  const cabin = await makeCabin();
  const res = await createManualReservation({
    cabinId: cabin._id,
    checkInDate: '2027-03-10',
    checkOutDate: '2027-03-13',
    guestInfo: guest(),
    adults: 2,
    children: 0,
    totalPrice: 300,
    ctx: adminCtx()
  });
  assert.ok(res.reservationId);
  assert.deepEqual(await nights(res.reservationId), [
    '2027-03-10',
    '2027-03-11',
    '2027-03-12'
  ]);
});

test('manual create hard-conflicts on an owned night and leaves no partial claims', async () => {
  const cabin = await makeCabin();
  const first = await createManualReservation({
    cabinId: cabin._id,
    checkInDate: '2027-04-10',
    checkOutDate: '2027-04-12',
    guestInfo: guest(),
    adults: 2,
    children: 0,
    totalPrice: 200,
    ctx: adminCtx()
  });
  const before = await CabinNightClaim.countDocuments({ cabinId: cabin._id });
  await assert.rejects(
    () =>
      createManualReservation({
        cabinId: cabin._id,
        checkInDate: '2027-04-11',
        checkOutDate: '2027-04-14',
        guestInfo: guest(),
        adults: 2,
        children: 0,
        totalPrice: 300,
        ctx: adminCtx()
      }),
    (err) => err.type === 'conflict' && err.status === 409
  );
  assert.equal(await CabinNightClaim.countDocuments({ cabinId: cabin._id }), before);
  assert.deepEqual(await nights(first.reservationId), ['2027-04-10', '2027-04-11']);
});

test('date edit claims newOnly and releases oldOnly', async () => {
  const cabin = await makeCabin();
  const res = await createManualReservation({
    cabinId: cabin._id,
    checkInDate: '2027-05-10',
    checkOutDate: '2027-05-13',
    guestInfo: guest(),
    adults: 2,
    children: 0,
    totalPrice: 300,
    ctx: adminCtx()
  });
  await editReservationDates({
    bookingId: res.reservationId,
    checkInDate: '2027-05-12',
    checkOutDate: '2027-05-15',
    ctx: adminCtx()
  });
  assert.deepEqual(await nights(res.reservationId), [
    '2027-05-12',
    '2027-05-13',
    '2027-05-14'
  ]);
});

test('reassign acquires target first then releases source, and re-points reservation blocks', async () => {
  const from = await makeCabin('S17-from');
  const to = await makeCabin('S17-to');
  const res = await createManualReservation({
    cabinId: from._id,
    checkInDate: '2027-06-10',
    checkOutDate: '2027-06-12',
    guestInfo: guest(),
    adults: 2,
    children: 0,
    totalPrice: 200,
    ctx: adminCtx()
  });
  await AvailabilityBlock.create({
    cabinId: from._id,
    reservationId: res.reservationId,
    blockType: 'reservation',
    status: 'active',
    startDate: sofiaDay('2027-06-10'),
    endDate: sofiaDay('2027-06-12'),
    source: 'manual'
  });
  const hold = await AvailabilityBlock.create({
    cabinId: from._id,
    blockType: 'external_hold',
    status: 'active',
    startDate: sofiaDay('2027-09-01'),
    endDate: sofiaDay('2027-09-03'),
    source: 'ical'
  });

  await reassignReservation({
    bookingId: res.reservationId,
    toCabinId: to._id,
    ctx: adminCtx()
  });

  assert.equal(await CabinNightClaim.countDocuments({ cabinId: from._id }), 0);
  assert.equal(await CabinNightClaim.countDocuments({ cabinId: to._id }), 2);
  const block = await AvailabilityBlock.findOne({
    reservationId: res.reservationId,
    blockType: 'reservation',
    status: 'active'
  }).lean();
  assert.equal(String(block.cabinId), String(to._id));
  const holdAfter = await AvailabilityBlock.findById(hold._id).lean();
  assert.equal(String(holdAfter.cabinId), String(from._id));
});

test('reassign to an owned target cabin is rejected and keeps source claims', async () => {
  const from = await makeCabin('S17-cf');
  const to = await makeCabin('S17-ct');
  const mover = await createManualReservation({
    cabinId: from._id,
    checkInDate: '2027-07-10',
    checkOutDate: '2027-07-12',
    guestInfo: guest(),
    adults: 2,
    children: 0,
    totalPrice: 200,
    ctx: adminCtx()
  });
  await createManualReservation({
    cabinId: to._id,
    checkInDate: '2027-07-11',
    checkOutDate: '2027-07-13',
    guestInfo: guest(),
    adults: 2,
    children: 0,
    totalPrice: 200,
    ctx: adminCtx()
  });

  await assert.rejects(
    () =>
      reassignReservation({
        bookingId: mover.reservationId,
        toCabinId: to._id,
        ctx: adminCtx()
      }),
    (err) => err.type === 'conflict' && err.status === 409
  );
  const live = await Booking.findById(mover.reservationId);
  assert.equal(String(live.cabinId), String(from._id));
  assert.deepEqual(await nights(mover.reservationId), ['2027-07-10', '2027-07-11']);
});

test('cancel releases all owned nights', async () => {
  const cabin = await makeCabin();
  const res = await createManualReservation({
    cabinId: cabin._id,
    checkInDate: '2027-08-10',
    checkOutDate: '2027-08-12',
    guestInfo: guest(),
    adults: 2,
    children: 0,
    totalPrice: 200,
    ctx: adminCtx()
  });
  await transitionReservation({
    bookingId: res.reservationId,
    kind: 'cancel',
    reason: 'smoke cancel reason',
    ctx: adminCtx()
  });
  assert.equal(await CabinNightClaim.countDocuments({ bookingId: res.reservationId }), 0);
});

test('archive and fixture delete release nights after canonical stops blocking', async () => {
  const cabin = await makeCabin();
  const res = await createManualReservation({
    cabinId: cabin._id,
    checkInDate: '2027-10-10',
    checkOutDate: '2027-10-12',
    guestInfo: guest(),
    adults: 2,
    children: 0,
    totalPrice: 200,
    ctx: adminCtx()
  });
  await archiveReservation(res.reservationId, 'smoke archive reason', {
    user: { role: 'admin', id: new mongoose.Types.ObjectId() },
    req: { headers: {} }
  });
  assert.equal(await CabinNightClaim.countDocuments({ bookingId: res.reservationId }), 0);

  const res2 = await createManualReservation({
    cabinId: cabin._id,
    checkInDate: '2027-11-10',
    checkOutDate: '2027-11-12',
    guestInfo: guest(),
    adults: 2,
    children: 0,
    totalPrice: 200,
    ctx: adminCtx()
  });
  await Booking.updateOne({ _id: res2.reservationId }, { $set: { isTest: true } });
  await deleteFixtureReservation(res2.reservationId, 'smoke fixture delete reason', {
    user: { role: 'admin', id: new mongoose.Types.ObjectId() },
    req: { headers: {} }
  });
  assert.equal(await Booking.countDocuments({ _id: res2.reservationId }), 0);
  assert.equal(await CabinNightClaim.countDocuments({ bookingId: res2.reservationId }), 0);
});
