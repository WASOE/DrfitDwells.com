'use strict';

/**
 * Legacy arrival retirement proposal — dry-run classification and apply safety.
 * Uses MongoMemoryServer and spawns the real CLI so the proposal surface is
 * exercised end-to-end. No production access, no email, no late sends.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const moment = require('moment-timezone');
const { execFileSync } = require('node:child_process');
const path = require('node:path');

const Booking = require('../models/Booking');
const Cabin = require('../models/Cabin');
const ScheduledMessageJob = require('../models/ScheduledMessageJob');
const { PROPERTY_TIMEZONE } = require('../utils/dateTime');

const SCRIPT = path.join(__dirname, 'retireLegacyArrivalJobs.cjs');

let mongoServer;

function atDays(days) {
  return moment
    .tz(PROPERTY_TIMEZONE)
    .startOf('day')
    .add(days, 'days')
    .hour(15)
    .minute(0)
    .second(0)
    .millisecond(0)
    .toDate();
}

async function insertCabin() {
  const _id = new mongoose.Types.ObjectId();
  await Cabin.collection.insertOne({
    _id,
    propertyKind: 'cabin',
    name: 'The Cabin',
    slug: `the-cabin-${String(_id).slice(-6)}`,
    location: 'Bachevo',
    meetingPoint: { label: 'Meeting', googleMapsUrl: 'https://maps.example' },
    arrivalGuideUrl: '/guides/the-cabin'
  });
  return _id;
}

async function insertBooking({ cabinId, checkIn, checkOut, status = 'confirmed' }) {
  const _id = new mongoose.Types.ObjectId();
  await Booking.collection.insertOne({
    _id,
    cabinId,
    checkIn,
    checkOut,
    status,
    adults: 2,
    children: 0,
    guestInfo: {
      firstName: 'Test',
      lastName: 'Guest',
      email: 'guest@example.com',
      phone: '+359000000000'
    },
    totalPrice: 100,
    createdAt: new Date(),
    updatedAt: new Date()
  });
  return Booking.findById(_id).lean();
}

async function insertJob({ bookingId, ruleKey, scheduledFor, v2 = false, status = 'scheduled' }) {
  await ScheduledMessageJob.collection.insertOne({
    bookingId,
    ruleKey,
    ruleVersionAtSchedule: 1,
    audience: 'guest',
    propertyKind: 'cabin',
    scheduledFor,
    status,
    attemptCount: 0,
    maxAttempts: 3,
    payloadSnapshot: v2
      ? { arrivalAutomationV2: true, stateKey: 'v2', scheduleGeneration: 1 }
      : { propertyKind: 'cabin' },
    createdAt: new Date(),
    updatedAt: new Date()
  });
}

function runScript(args = []) {
  const output = execFileSync(process.execPath, [SCRIPT, ...args], {
    cwd: path.join(__dirname, '..'),
    env: {
      ...process.env,
      MONGODB_URI: mongoServer.getUri(),
      NODE_ENV: 'test'
    },
    encoding: 'utf8',
    timeout: 30000
  });
  return JSON.parse(output);
}

test.before(async () => {
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri(), { serverSelectionTimeoutMS: 15000 });
  await Promise.all([
    Booking.syncIndexes(),
    Cabin.syncIndexes(),
    ScheduledMessageJob.syncIndexes()
  ]);
});

test.after(async () => {
  await mongoose.disconnect();
  await mongoServer.stop();
});

test.beforeEach(async () => {
  await Promise.all([
    Booking.deleteMany({}),
    Cabin.deleteMany({}),
    ScheduledMessageJob.deleteMany({})
  ]);
});

test('retirement proposal classifies access rows and preserves V2 rows', async () => {
  const cabinId = await insertCabin();

  const future = await insertBooking({
    cabinId,
    checkIn: atDays(40),
    checkOut: atDays(43)
  });
  const past = await insertBooking({
    cabinId,
    checkIn: atDays(-10),
    checkOut: atDays(-7)
  });
  const cancelled = await insertBooking({
    cabinId,
    checkIn: atDays(20),
    checkOut: atDays(23),
    status: 'cancelled'
  });

  // V2 row: must remain untouched.
  await insertJob({
    bookingId: future._id,
    ruleKey: 'arrival_instructions_pre_arrival_cabin',
    scheduledFor: atDays(37),
    v2: true
  });
  // Legacy T-3 future row.
  await insertJob({
    bookingId: future._id,
    ruleKey: 'arrival_instructions_pre_arrival_cabin',
    scheduledFor: atDays(35)
  });
  // Legacy access rows: future, past, cancelled.
  await insertJob({
    bookingId: future._id,
    ruleKey: 'check_in_access_day_before_cabin',
    scheduledFor: atDays(39)
  });
  await insertJob({
    bookingId: past._id,
    ruleKey: 'check_in_access_day_before_cabin',
    scheduledFor: atDays(-11)
  });
  await insertJob({
    bookingId: cancelled._id,
    ruleKey: 'check_in_access_day_before_cabin',
    scheduledFor: atDays(19)
  });

  const report = runScript();
  assert.equal(report.dryRun, true);
  assert.equal(report.keepV2Jobs, 1);
  assert.equal(report.retireCandidates, 4);
  assert.equal(report.retireCandidatesNow, 3);
  assert.equal(report.futureAccessRetained, 1);
  assert.equal(report.futureLegacyAccessNeedsBusinessDecision, 1);
  assert.ok(report.byRuleKey.check_in_access_day_before_cabin);
  assert.equal(report.byRuleKey.check_in_access_day_before_cabin.scanned, 3);
  assert.equal(report.byRuleKey.check_in_access_day_before_cabin.retire, 3);

  const relevance = report.jobs.map((row) => row.relevance);
  assert.ok(relevance.includes('obsolete_cancelled'));
  assert.ok(relevance.includes('obsolete_checkin_passed'));
  assert.ok(relevance.includes('future_legacy_gma_row'));
  assert.ok(relevance.includes('keep_v2_job'));
});

test('apply cancels only non-V2 scheduled/claimed rows and never sends', async () => {
  const cabinId = await insertCabin();
  const past = await insertBooking({
    cabinId,
    checkIn: atDays(-10),
    checkOut: atDays(-7)
  });

  await insertJob({
    bookingId: past._id,
    ruleKey: 'arrival_instructions_pre_arrival_cabin',
    scheduledFor: atDays(-11),
    v2: true
  });
  await insertJob({
    bookingId: past._id,
    ruleKey: 'check_in_access_day_before_cabin',
    scheduledFor: atDays(-11)
  });

  const report = runScript(['--apply', '--confirm-retire-legacy']);
  assert.equal(report.dryRun, false);
  assert.equal(report.modified, 1);

  const jobs = await ScheduledMessageJob.find({ bookingId: past._id }).lean();
  const v2 = jobs.find((job) => job.payloadSnapshot?.arrivalAutomationV2 === true);
  const access = jobs.find((job) => job.ruleKey === 'check_in_access_day_before_cabin');
  assert.equal(v2.status, 'scheduled');
  assert.equal(access.status, 'cancelled');
  assert.equal(access.cancelReason, 'legacy_pre_v2_retirement');
});

test('future access rows are retained unless explicitly included', async () => {
  const cabinId = await insertCabin();
  const future = await insertBooking({
    cabinId,
    checkIn: atDays(40),
    checkOut: atDays(43)
  });
  await insertJob({
    bookingId: future._id,
    ruleKey: 'check_in_access_day_before_cabin',
    scheduledFor: atDays(39)
  });

  const retained = runScript(['--apply', '--confirm-retire-legacy']);
  assert.equal(retained.modified, 0);
  assert.equal(retained.futureAccessRetained, 1);
  let access = await ScheduledMessageJob.findOne({
    bookingId: future._id,
    ruleKey: 'check_in_access_day_before_cabin'
  }).lean();
  assert.equal(access.status, 'scheduled');

  const included = runScript([
    '--apply',
    '--confirm-retire-legacy',
    '--include-future-access'
  ]);
  assert.equal(included.modified, 1);
  access = await ScheduledMessageJob.findOne({
    bookingId: future._id,
    ruleKey: 'check_in_access_day_before_cabin'
  }).lean();
  assert.equal(access.status, 'cancelled');
});

test('apply refuses without explicit confirmation', async () => {
  assert.throws(() => runScript(['--apply']), (error) => {
    return error.status === 2;
  });
});
