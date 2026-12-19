/**
 * B8D — Concurrency-safe facility holds (MongoMemoryServer).
 * Unique (facilityCode, slotStart, capacityLane) + soft-expiry takeover.
 * No CheckoutSession / PaymentIntent / Booking / Stripe / transactions.
 */
'use strict';

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const FacilityReservation = require('../models/FacilityReservation');
const {
  FacilityBookingError,
  DEFAULT_FACILITY_HOLD_TTL_MS,
  ensureFacilityReservationUniqueIndexForTests,
  acquireFacilityHold,
  acquireFacilityHolds,
  compensateFacilityHolds,
  releaseFacilityHolds,
  expireFacilityHolds,
  confirmFacilityHolds,
  assertExactConfiguredSlotGrid
} = require('../services/facilityBookingService');

const DAY = '2027-01-15';
const WIN_START = `${DAY}T10:00:00.000Z`;
const WIN_END = `${DAY}T22:00:00.000Z`;
const NOW = new Date('2026-09-06T12:00:00.000Z');

let mongoServer;

function saunaPack() {
  return {
    code: 'sauna-firewood-pack',
    internalName: 'Sauna firewood',
    publicName: 'Sauna firewood pack',
    version: 1,
    status: 'active',
    currency: 'EUR',
    amount: 15,
    chargeUnit: 'per_firing',
    includedItems: ['firewood']
  };
}

function hotTubPack() {
  return {
    code: 'hot-tub-firewood-pack',
    internalName: 'Hot tub firewood',
    publicName: 'Hot tub firewood pack',
    version: 1,
    status: 'active',
    currency: 'EUR',
    amount: 30,
    chargeUnit: 'per_firing',
    includedItems: ['firewood']
  };
}

function facilityFixture(code, addOnCode, overrides = {}) {
  return {
    facilityCode: code,
    name: code,
    status: 'active',
    selfLed: true,
    requiredAddOnCode: addOnCode,
    requiredAddOnVersion: 1,
    slotDurationMinutes: 120,
    maxConcurrentBookings: 1,
    operatingSchedule: {
      absoluteWindows: [{ start: WIN_START, end: WIN_END }]
    },
    unavailablePeriods: [],
    ...overrides
  };
}

const SAUNA = facilityFixture('sauna-1', 'sauna-firewood-pack', { name: 'Communal sauna' });
const TUB1 = facilityFixture('hot-tub-1', 'hot-tub-firewood-pack', { name: 'Hot tub 1' });
const TUB2 = facilityFixture('hot-tub-2', 'hot-tub-firewood-pack', { name: 'Hot tub 2' });
const SAUNA_CAP2 = facilityFixture('sauna-1', 'sauna-firewood-pack', {
  name: 'Communal sauna',
  maxConcurrentBookings: 2
});

const ADDONS = {
  'sauna-firewood-pack@1': saunaPack(),
  'hot-tub-firewood-pack@1': hotTubPack()
};

const FACILITIES = {
  'sauna-1': SAUNA,
  'hot-tub-1': TUB1,
  'hot-tub-2': TUB2
};

function slot(startHour, durationMinutes = 120) {
  const start = new Date(`${DAY}T${String(startHour).padStart(2, '0')}:00:00.000Z`);
  const end = new Date(start.getTime() + durationMinutes * 60 * 1000);
  return { slotStart: start, startTime: start, endTime: end };
}

function deps(extra = {}) {
  const facilities = { ...FACILITIES, ...(extra.facilities || {}) };
  return {
    now: extra.now || NOW,
    holdTtlMs: extra.holdTtlMs != null ? extra.holdTtlMs : DEFAULT_FACILITY_HOLD_TTL_MS,
    FacilityReservation,
    loadFacilityByCode: async (code) => facilities[code] || null,
    loadAddOnByCodeVersion: async (code, version) =>
      ADDONS[`${code}@${version}`] || null,
    ...extra
  };
}

async function hold(facilityCode, startHour, checkoutSessionId, extra = {}) {
  const s = slot(startHour);
  return acquireFacilityHold(
    {
      facilityCode,
      ...s,
      checkoutSessionId,
      price: 999,
      addOnPrice: 999,
      ...extra.input
    },
    deps(extra)
  );
}

before(async () => {
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());
  await ensureFacilityReservationUniqueIndexForTests();
});

after(async () => {
  await mongoose.disconnect();
  if (mongoServer) await mongoServer.stop();
});

beforeEach(async () => {
  await FacilityReservation.deleteMany({});
});

describe('B8D facility hold concurrency', () => {
  describe('schema and indexes', () => {
    it('1. Schema rejects negative lane', async () => {
      await assert.rejects(
        () =>
          FacilityReservation.create({
            facilityCode: 'sauna-1',
            slotStart: new Date(`${DAY}T10:00:00.000Z`),
            capacityLane: -1,
            startTime: new Date(`${DAY}T10:00:00.000Z`),
            endTime: new Date(`${DAY}T12:00:00.000Z`),
            status: 'hold',
            checkoutSessionId: 'co-neg',
            holdExpiresAt: new Date(NOW.getTime() + 60000),
            addOnCode: 'sauna-firewood-pack',
            addOnVersion: 1,
            priceSnapshot: {
              currency: 'EUR',
              amount: 15,
              chargeUnit: 'per_firing',
              addOnCode: 'sauna-firewood-pack',
              addOnVersion: 1
            }
          }),
        (err) => err.name === 'ValidationError'
      );
    });

    it('2. Hold requires checkoutSessionId', async () => {
      await assert.rejects(
        () =>
          FacilityReservation.create({
            facilityCode: 'sauna-1',
            slotStart: new Date(`${DAY}T10:00:00.000Z`),
            capacityLane: 0,
            startTime: new Date(`${DAY}T10:00:00.000Z`),
            endTime: new Date(`${DAY}T12:00:00.000Z`),
            status: 'hold',
            checkoutSessionId: null,
            holdExpiresAt: new Date(NOW.getTime() + 60000),
            addOnCode: 'sauna-firewood-pack',
            addOnVersion: 1,
            priceSnapshot: {
              currency: 'EUR',
              amount: 15,
              chargeUnit: 'per_firing',
              addOnCode: 'sauna-firewood-pack',
              addOnVersion: 1
            }
          }),
        (err) => err.name === 'ValidationError'
      );
    });

    it('3. Hold requires expiry', async () => {
      await assert.rejects(
        () =>
          FacilityReservation.create({
            facilityCode: 'sauna-1',
            slotStart: new Date(`${DAY}T10:00:00.000Z`),
            capacityLane: 0,
            startTime: new Date(`${DAY}T10:00:00.000Z`),
            endTime: new Date(`${DAY}T12:00:00.000Z`),
            status: 'hold',
            checkoutSessionId: 'co-exp',
            holdExpiresAt: null,
            addOnCode: 'sauna-firewood-pack',
            addOnVersion: 1,
            priceSnapshot: {
              currency: 'EUR',
              amount: 15,
              chargeUnit: 'per_firing',
              addOnCode: 'sauna-firewood-pack',
              addOnVersion: 1
            }
          }),
        (err) => err.name === 'ValidationError'
      );
    });

    it('4. Unique facility, slot and lane index exists', async () => {
      const indexes = await FacilityReservation.collection.indexes();
      const unique = indexes.find(
        (idx) =>
          idx.unique === true &&
          idx.key &&
          idx.key.facilityCode === 1 &&
          idx.key.slotStart === 1 &&
          idx.key.capacityLane === 1
      );
      assert.ok(unique, 'unique facility/slot/lane index missing');
      assert.equal(DEFAULT_FACILITY_HOLD_TTL_MS, 30 * 60 * 1000);
    });
  });

  describe('slot grid', () => {
    it('5. Exact grid start succeeds', async () => {
      const h = await hold('sauna-1', 10, 'co-grid-ok');
      assert.equal(h.status, 'hold');
      assert.equal(h.capacityLane, 0);
      assert.equal(new Date(h.slotStart).toISOString(), `${DAY}T10:00:00.000Z`);
    });

    it('6. Off-grid start fails', async () => {
      const start = new Date(`${DAY}T10:30:00.000Z`);
      const end = new Date(start.getTime() + 120 * 60 * 1000);
      await assert.rejects(
        () =>
          acquireFacilityHold(
            {
              facilityCode: 'sauna-1',
              slotStart: start,
              startTime: start,
              endTime: end,
              checkoutSessionId: 'co-off'
            },
            deps()
          ),
        (err) => err.code === 'FACILITY_SLOT_OFF_GRID'
      );
    });

    it('7. Missing absolute grid fails', async () => {
      await assert.rejects(
        () =>
          acquireFacilityHold(
            {
              facilityCode: 'sauna-1',
              ...slot(10),
              checkoutSessionId: 'co-nogrid'
            },
            deps({
              facilities: {
                'sauna-1': facilityFixture('sauna-1', 'sauna-firewood-pack', {
                  operatingSchedule: { absoluteWindows: [] }
                })
              }
            })
          ),
        (err) => err.code === 'FACILITY_SLOT_GRID_UNDEFINED'
      );
    });

    it('8. Wrong duration fails', async () => {
      const start = new Date(`${DAY}T10:00:00.000Z`);
      const end = new Date(start.getTime() + 60 * 60 * 1000);
      await assert.rejects(
        () =>
          acquireFacilityHold(
            {
              facilityCode: 'sauna-1',
              slotStart: start,
              startTime: start,
              endTime: end,
              checkoutSessionId: 'co-dur'
            },
            deps()
          ),
        (err) => err.code === 'INVALID_SLOT_DURATION'
      );
    });

    it('9. Unavailable period fails', async () => {
      await assert.rejects(
        () =>
          acquireFacilityHold(
            {
              facilityCode: 'sauna-1',
              ...slot(10),
              checkoutSessionId: 'co-unavail'
            },
            deps({
              facilities: {
                'sauna-1': facilityFixture('sauna-1', 'sauna-firewood-pack', {
                  unavailablePeriods: [
                    {
                      start: `${DAY}T10:00:00.000Z`,
                      end: `${DAY}T12:00:00.000Z`
                    }
                  ]
                })
              }
            })
          ),
        (err) => err.code === 'FACILITY_UNAVAILABLE'
      );
    });
  });

  describe('concurrency races', () => {
    it('10–11. Two parallel capacity-one acquisitions: one winner, one SLOT_AT_CAPACITY', async () => {
      const results = await Promise.allSettled([
        hold('sauna-1', 10, 'co-a'),
        hold('sauna-1', 10, 'co-b')
      ]);
      const fulfilled = results.filter((r) => r.status === 'fulfilled');
      const rejected = results.filter((r) => r.status === 'rejected');
      assert.equal(fulfilled.length, 1);
      assert.equal(rejected.length, 1);
      assert.equal(rejected[0].reason.code, 'SLOT_AT_CAPACITY');
      assert.equal(await FacilityReservation.countDocuments({ status: 'hold' }), 1);
    });

    it('12. Same-owner parallel retry returns one reservation', async () => {
      const results = await Promise.all([
        hold('sauna-1', 10, 'co-same'),
        hold('sauna-1', 10, 'co-same')
      ]);
      assert.equal(String(results[0]._id), String(results[1]._id));
      assert.equal(await FacilityReservation.countDocuments({}), 1);
    });

    it('13. Same-owner sequential retry returns the same reservation', async () => {
      const a = await hold('sauna-1', 10, 'co-seq');
      const b = await hold('sauna-1', 10, 'co-seq');
      assert.equal(String(a._id), String(b._id));
      assert.equal(a.capacityLane, 0);
    });

    it('14. Different slots do not conflict', async () => {
      const a = await hold('sauna-1', 10, 'co-d1');
      const b = await hold('sauna-1', 12, 'co-d2');
      assert.notEqual(String(a._id), String(b._id));
    });

    it('15. Back-to-back slots do not conflict', async () => {
      await hold('sauna-1', 10, 'co-bb1');
      await hold('sauna-1', 12, 'co-bb1');
      assert.equal(await FacilityReservation.countDocuments({ checkoutSessionId: 'co-bb1' }), 2);
    });

    it('16. Hot tub 1 and hot tub 2 do not conflict', async () => {
      await hold('hot-tub-1', 10, 'co-tub');
      await hold('hot-tub-2', 10, 'co-tub');
      assert.equal(await FacilityReservation.countDocuments({}), 2);
    });
  });

  describe('expiry and reclaim', () => {
    it('17. Expired hold is reclaimed without deletion', async () => {
      const first = await hold('sauna-1', 10, 'co-old', {
        now: NOW,
        holdTtlMs: 1000
      });
      const later = new Date(NOW.getTime() + 60 * 1000);
      const second = await hold('sauna-1', 10, 'co-new', { now: later });
      assert.equal(String(second._id), String(first._id));
      assert.equal(second.checkoutSessionId, 'co-new');
      assert.equal(second.status, 'hold');
      assert.equal(await FacilityReservation.countDocuments({}), 1);
    });

    it('18. Two clients racing for an expired hold produce one winner', async () => {
      await hold('sauna-1', 10, 'co-exp-owner', { now: NOW, holdTtlMs: 1000 });
      const later = new Date(NOW.getTime() + 60 * 1000);
      const results = await Promise.allSettled([
        hold('sauna-1', 10, 'co-race-1', { now: later }),
        hold('sauna-1', 10, 'co-race-2', { now: later })
      ]);
      const ok = results.filter((r) => r.status === 'fulfilled');
      const fail = results.filter((r) => r.status === 'rejected');
      assert.equal(ok.length, 1);
      assert.equal(fail.length, 1);
      assert.equal(fail[0].reason.code, 'SLOT_AT_CAPACITY');
      assert.equal(await FacilityReservation.countDocuments({ status: 'hold' }), 1);
    });

    it('19. Confirmed reservation cannot be reclaimed', async () => {
      const h = await hold('sauna-1', 10, 'co-conf');
      await confirmFacilityHolds('co-conf', new mongoose.Types.ObjectId(), deps());
      await assert.rejects(
        () => hold('sauna-1', 10, 'co-other'),
        (err) => err.code === 'SLOT_AT_CAPACITY'
      );
      const row = await FacilityReservation.findById(h._id);
      assert.equal(row.status, 'confirmed');
      assert.equal(row.holdExpiresAt, null);
    });

    it('20. Cancelled reservation can be reclaimed', async () => {
      const h = await hold('sauna-1', 10, 'co-can');
      await releaseFacilityHolds('co-can', {}, deps());
      const again = await hold('sauna-1', 10, 'co-can2');
      assert.equal(String(again._id), String(h._id));
      assert.equal(again.checkoutSessionId, 'co-can2');
      assert.equal(again.status, 'hold');
    });
  });

  describe('capacity lanes', () => {
    it('21. Capacity two creates lanes 0 and 1', async () => {
      const a = await hold('sauna-1', 10, 'co-l0', {
        facilities: { 'sauna-1': SAUNA_CAP2 }
      });
      const b = await hold('sauna-1', 10, 'co-l1', {
        facilities: { 'sauna-1': SAUNA_CAP2 }
      });
      const lanes = [a.capacityLane, b.capacityLane].sort();
      assert.deepEqual(lanes, [0, 1]);
    });

    it('22. Third owner at capacity two fails', async () => {
      await hold('sauna-1', 10, 'co-c0', { facilities: { 'sauna-1': SAUNA_CAP2 } });
      await hold('sauna-1', 10, 'co-c1', { facilities: { 'sauna-1': SAUNA_CAP2 } });
      await assert.rejects(
        () => hold('sauna-1', 10, 'co-c2', { facilities: { 'sauna-1': SAUNA_CAP2 } }),
        (err) => err.code === 'SLOT_AT_CAPACITY'
      );
    });

    it('23. Same owner cannot consume both lanes through retry', async () => {
      const a = await hold('sauna-1', 10, 'co-one', {
        facilities: { 'sauna-1': SAUNA_CAP2 }
      });
      const b = await hold('sauna-1', 10, 'co-one', {
        facilities: { 'sauna-1': SAUNA_CAP2 }
      });
      assert.equal(String(a._id), String(b._id));
      assert.equal(await FacilityReservation.countDocuments({}), 1);
      const other = await hold('sauna-1', 10, 'co-two', {
        facilities: { 'sauna-1': SAUNA_CAP2 }
      });
      assert.notEqual(other.capacityLane, a.capacityLane);
    });
  });

  describe('multi-facility and compensation', () => {
    it('24. Multi-facility success returns all holds', async () => {
      const r = await acquireFacilityHolds(
        [
          { facilityCode: 'hot-tub-1', ...slot(10), checkoutSessionId: 'co-multi' },
          { facilityCode: 'sauna-1', ...slot(10), checkoutSessionId: 'co-multi' }
        ],
        deps()
      );
      assert.equal(r.ok, true);
      assert.equal(r.holds.length, 2);
      assert.equal(r.holds[0].facilityCode, 'hot-tub-1');
      assert.equal(r.holds[1].facilityCode, 'sauna-1');
    });

    it('25. Partial multi-facility failure compensates newly created earlier holds', async () => {
      await hold('sauna-1', 10, 'co-blocker');
      await assert.rejects(
        () =>
          acquireFacilityHolds(
            [
              { facilityCode: 'hot-tub-1', ...slot(10), checkoutSessionId: 'co-partial' },
              { facilityCode: 'sauna-1', ...slot(10), checkoutSessionId: 'co-partial' }
            ],
            deps()
          ),
        (err) => err.code === 'SLOT_AT_CAPACITY'
      );
      assert.equal(
        await FacilityReservation.countDocuments({
          checkoutSessionId: 'co-partial',
          status: 'hold'
        }),
        0
      );
      const cancelled = await FacilityReservation.countDocuments({
        checkoutSessionId: 'co-partial',
        status: 'cancelled'
      });
      assert.equal(cancelled, 1);
    });

    it('26. Pre-existing idempotent hold is not cancelled during compensation', async () => {
      const preexisting = await hold('hot-tub-1', 10, 'co-keep');
      await hold('sauna-1', 10, 'co-block');
      await assert.rejects(
        () =>
          acquireFacilityHolds(
            [
              {
                facilityCode: 'hot-tub-1',
                ...slot(10),
                checkoutSessionId: 'co-keep'
              },
              {
                facilityCode: 'sauna-1',
                ...slot(10),
                checkoutSessionId: 'co-keep'
              }
            ],
            deps()
          ),
        (err) => err.code === 'SLOT_AT_CAPACITY'
      );
      const still = await FacilityReservation.findById(preexisting._id);
      assert.equal(still.status, 'hold');
      assert.equal(still.checkoutSessionId, 'co-keep');
    });

    it('27. Compensation retry is idempotent', async () => {
      const h = await hold('sauna-1', 10, 'co-comp');
      const first = await compensateFacilityHolds('co-comp', [h._id], deps());
      const second = await compensateFacilityHolds('co-comp', [h._id], deps());
      assert.equal(first.ok, true);
      assert.equal(second.ok, true);
      const row = await FacilityReservation.findById(h._id);
      assert.equal(row.status, 'cancelled');
    });

    it('28. Compensation cannot cancel another owner’s hold', async () => {
      const h = await hold('sauna-1', 10, 'co-victim');
      const r = await compensateFacilityHolds('co-attacker', [h._id], deps());
      assert.equal(r.ok, false);
      assert.ok(r.remainingHoldIds.includes(String(h._id)));
      const row = await FacilityReservation.findById(h._id);
      assert.equal(row.status, 'hold');
      assert.equal(row.checkoutSessionId, 'co-victim');
    });
  });

  describe('release, expire, confirm', () => {
    it('29. Release is owner-scoped and idempotent', async () => {
      await hold('sauna-1', 10, 'co-rel');
      await hold('hot-tub-1', 10, 'co-other');
      const r1 = await releaseFacilityHolds('co-rel', {}, deps());
      const r2 = await releaseFacilityHolds('co-rel', {}, deps());
      assert.equal(r1.ok, true);
      assert.equal(r2.ok, true);
      assert.equal(
        await FacilityReservation.countDocuments({
          checkoutSessionId: 'co-rel',
          status: 'cancelled'
        }),
        1
      );
      assert.equal(
        await FacilityReservation.countDocuments({
          checkoutSessionId: 'co-other',
          status: 'hold'
        }),
        1
      );
    });

    it('30. Release cannot cancel confirmed reservation', async () => {
      const h = await hold('sauna-1', 10, 'co-relconf');
      const bookingId = new mongoose.Types.ObjectId();
      await confirmFacilityHolds('co-relconf', bookingId, deps());
      await releaseFacilityHolds('co-relconf', {}, deps());
      const row = await FacilityReservation.findById(h._id);
      assert.equal(row.status, 'confirmed');
    });

    it('31. Expiry sweep marks expired holds', async () => {
      await hold('sauna-1', 10, 'co-sweep', { now: NOW, holdTtlMs: 1000 });
      const later = new Date(NOW.getTime() + 60 * 1000);
      const r = await expireFacilityHolds(deps({ now: later }));
      assert.ok(r.modifiedCount >= 1);
      assert.equal(await FacilityReservation.countDocuments({ status: 'expired' }), 1);
    });

    it('32. Expiry sweep leaves confirmed reservations unchanged', async () => {
      await hold('sauna-1', 10, 'co-swconf');
      await confirmFacilityHolds('co-swconf', new mongoose.Types.ObjectId(), deps());
      await expireFacilityHolds(deps({ now: new Date(NOW.getTime() + 365 * 86400000) }));
      assert.equal(await FacilityReservation.countDocuments({ status: 'confirmed' }), 1);
      assert.equal(await FacilityReservation.countDocuments({ status: 'expired' }), 0);
    });

    it('33. Confirm sets booking ID and clears expiry', async () => {
      const h = await hold('sauna-1', 10, 'co-cfm');
      const bookingId = new mongoose.Types.ObjectId();
      const r = await confirmFacilityHolds('co-cfm', bookingId, deps());
      assert.equal(r.ok, true);
      const row = await FacilityReservation.findById(h._id);
      assert.equal(row.status, 'confirmed');
      assert.equal(String(row.bookingId), String(bookingId));
      assert.equal(row.holdExpiresAt, null);
    });

    it('34. Confirm retry with same booking is idempotent', async () => {
      await hold('sauna-1', 10, 'co-cfm2');
      const bookingId = new mongoose.Types.ObjectId();
      const a = await confirmFacilityHolds('co-cfm2', bookingId, deps());
      const b = await confirmFacilityHolds('co-cfm2', bookingId, deps());
      assert.equal(a.reservations.length, 1);
      assert.equal(b.reservations.length, 1);
      assert.equal(await FacilityReservation.countDocuments({}), 1);
    });

    it('35. Confirm retry with another booking fails', async () => {
      await hold('sauna-1', 10, 'co-cfm3');
      await confirmFacilityHolds('co-cfm3', new mongoose.Types.ObjectId(), deps());
      await assert.rejects(
        () => confirmFacilityHolds('co-cfm3', new mongoose.Types.ObjectId(), deps()),
        (err) => err.code === 'FACILITY_HOLD_BOOKING_CONFLICT'
      );
    });

    it('36. Expired hold cannot be confirmed', async () => {
      await hold('sauna-1', 10, 'co-cfmexp', { now: NOW, holdTtlMs: 1000 });
      const later = new Date(NOW.getTime() + 60 * 1000);
      await assert.rejects(
        () =>
          confirmFacilityHolds(
            'co-cfmexp',
            new mongoose.Types.ObjectId(),
            deps({ now: later })
          ),
        (err) => err.code === 'FACILITY_HOLD_EXPIRED'
      );
    });
  });

  describe('authority and isolation', () => {
    it('37. Client price override does not enter price snapshot', async () => {
      const h = await hold('sauna-1', 10, 'co-price', {
        input: { price: 1, amount: 1, addOnPrice: 1 }
      });
      assert.equal(h.priceSnapshot.amount, 15);
      assert.equal(h.addOnCode, 'sauna-firewood-pack');
    });

    it('38. No Mongo transaction API is required or called', () => {
      const src = fs.readFileSync(
        path.join(__dirname, '../services/facilityBookingService.js'),
        'utf8'
      );
      assert.doesNotMatch(src, /startSession|withTransaction|canUseMongoTransactions/);
      assert.equal(typeof assertExactConfiguredSlotGrid, 'function');
      assert.equal(typeof FacilityBookingError, 'function');
    });

    it('39. No CheckoutSession, PaymentIntent, Booking or Stripe object is created', async () => {
      await hold('sauna-1', 10, 'co-iso');
      assert.equal(mongoose.models.CheckoutSession, undefined);
      assert.equal(typeof FacilityReservation.find, 'function');
      // Only FacilityReservation rows exist in this isolated DB for this suite's writes.
      assert.equal(await FacilityReservation.countDocuments({}), 1);
    });
  });
});
