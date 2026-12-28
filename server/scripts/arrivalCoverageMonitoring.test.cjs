'use strict';

/**
 * Arrival durable handoff sweep, enhanced coverage classification, operational
 * alerts and automated group parent email. MongoMemoryServer only; no SMTP.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const moment = require('moment-timezone');

const Booking = require('../models/Booking');
const Cabin = require('../models/Cabin');
const LocationBooking = require('../models/LocationBooking');
const ManualReviewItem = require('../models/ManualReviewItem');
const MessageDispatch = require('../models/MessageDispatch');
const ScheduledMessageJob = require('../models/ScheduledMessageJob');

const { PROPERTY_TIMEZONE } = require('../utils/dateTime');
const {
  ENV_ARRIVAL_EMAIL_V2,
  ENV_ARRIVAL_AUTOMATION_V2
} = require('../services/messaging/arrival/arrivalFeatureFlags');
const {
  buildArrivalStateKey
} = require('../services/messaging/arrival/arrivalCommunicationRevision');
const {
  markArrivalHandoffPending,
  sweepPendingArrivalHandoffs
} = require('../services/messaging/arrival/arrivalScheduleHandoffService');
const {
  scanArrivalCoverage,
  scanGroupArrivalCoverage
} = require('../services/messaging/arrival/arrivalCoverageService');
const {
  syncArrivalCoverageAlerts,
  CATEGORY
} = require('../services/messaging/arrival/arrivalCoverageAlertService');
const {
  syncGroupArrivalAutomationForLocationBooking
} = require('../services/messaging/arrival/groupArrivalScheduler');
const {
  processGroupArrivalAutomationJob
} = require('../services/messaging/arrival/arrivalAutoDispatchAdapter');
const emailService = require('../services/emailService');

let mongoServer;

function setFlags() {
  process.env[ENV_ARRIVAL_EMAIL_V2] = '1';
  process.env[ENV_ARRIVAL_AUTOMATION_V2] = '1';
}

function atDays(days, hour = 15) {
  return moment
    .tz(PROPERTY_TIMEZONE)
    .startOf('day')
    .add(days, 'days')
    .hour(hour)
    .minute(0)
    .second(0)
    .millisecond(0)
    .toDate();
}

async function insertCabin({ propertyKind = 'cabin' } = {}) {
  const _id = new mongoose.Types.ObjectId();
  await Cabin.collection.insertOne({
    _id,
    propertyKind,
    name: propertyKind === 'valley' ? 'Lux Cabin' : 'The Cabin',
    slug: `${propertyKind}-${String(_id).slice(-6)}`,
    location: propertyKind === 'valley' ? 'The Valley' : 'Bachevo',
    meetingPoint: { label: 'Meeting', googleMapsUrl: 'https://maps.example' },
    arrivalGuideUrl: '/guides/x'
  });
  return _id;
}

async function insertBooking({ cabinId, checkIn, checkOut, overrides = {} }) {
  const _id = new mongoose.Types.ObjectId();
  await Booking.collection.insertOne({
    _id,
    cabinId,
    checkIn,
    checkOut,
    status: 'confirmed',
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
    updatedAt: new Date(),
    ...overrides
  });
  return Booking.findById(_id).lean();
}

async function insertJob({ bookingId, scheduledFor, stateKey, status = 'scheduled', propertyKind = 'cabin' }) {
  return ScheduledMessageJob.create({
    bookingId,
    ruleKey: propertyKind === 'valley'
      ? 'arrival_instructions_pre_arrival_valley'
      : 'arrival_instructions_pre_arrival_cabin',
    ruleVersionAtSchedule: 1,
    audience: 'guest',
    propertyKind,
    scheduledFor,
    status,
    attemptCount: 0,
    maxAttempts: 3,
    payloadSnapshot: { arrivalAutomationV2: true, stateKey, scheduleGeneration: 1 }
  });
}

async function insertLocationBooking({ checkIn, checkOut, childBookingIds = [] }) {
  return LocationBooking.create({
    locationKey: 'valley',
    checkIn,
    checkOut,
    adults: 4,
    children: 0,
    guestInfo: {
      firstName: 'Group',
      lastName: 'Guest',
      email: 'group@example.com',
      phone: '+359000000000'
    },
    totalPrice: 710,
    status: 'confirmed',
    childBookingIds,
    source: 'website'
  });
}

test.before(async () => {
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());
  setFlags();
});

test.after(async () => {
  await mongoose.disconnect();
  await mongoServer.stop();
});

test.beforeEach(async () => {
  await Promise.all([
    Booking.deleteMany({}),
    Cabin.deleteMany({}),
    LocationBooking.deleteMany({}),
    MessageDispatch.deleteMany({}),
    ScheduledMessageJob.deleteMany({}),
    ManualReviewItem.deleteMany({})
  ]);
  setFlags();
});

test('pending handoff marker is completed by the sweep after a simulated crash', async () => {
  const booking = await insertBooking({
    cabinId: await insertCabin(),
    checkIn: atDays(10),
    checkOut: atDays(13)
  });
  // Simulate: confirmation committed + marker written, process died before the
  // scheduler call.
  await markArrivalHandoffPending({ bookingId: booking._id, source: 'unit_crash', now: new Date(0) });
  assert.equal(await ScheduledMessageJob.countDocuments({ bookingId: booking._id }), 0);

  const dry = await sweepPendingArrivalHandoffs({ now: new Date(), olderThanMs: 0 });
  assert.equal(dry.dryRun, true);
  assert.equal(dry.candidates, 1);

  const applied = await sweepPendingArrivalHandoffs({
    now: new Date(),
    olderThanMs: 0,
    dryRun: false
  });
  assert.equal(applied.completed, 1);
  assert.equal(await ScheduledMessageJob.countDocuments({ bookingId: booking._id, status: 'scheduled' }), 1);
  const after = await Booking.findById(booking._id).lean();
  assert.equal(after.arrivalCommsV2.handoffPendingAt, null);
});

test('pending marker is preserved while automation is disabled', async () => {
  const booking = await insertBooking({
    cabinId: await insertCabin(),
    checkIn: atDays(10),
    checkOut: atDays(13)
  });
  await markArrivalHandoffPending({ bookingId: booking._id, source: 'unit_disabled', now: new Date(0) });
  delete process.env[ENV_ARRIVAL_AUTOMATION_V2];

  const applied = await sweepPendingArrivalHandoffs({
    now: new Date(),
    olderThanMs: 0,
    dryRun: false
  });
  assert.equal(applied.completed, 0);
  assert.equal(applied.retrying, 1);
  const after = await Booking.findById(booking._id).lean();
  assert.ok(after.arrivalCommsV2.handoffPendingAt);
  assert.equal(await ScheduledMessageJob.countDocuments({ bookingId: booking._id }), 0);
  setFlags();
});

test('coverage flags ambiguous dispatches instead of assuming delivery', async () => {
  const booking = await insertBooking({
    cabinId: await insertCabin(),
    checkIn: atDays(10),
    checkOut: atDays(13)
  });
  await MessageDispatch.create({
    bookingId: booking._id,
    ruleKey: 'arrival_instructions_pre_arrival_cabin',
    templateKey: 'arrival_3d_the_cabin',
    templateVersion: 1,
    channel: 'email',
    recipient: 'guest@example.com',
    lifecycleSource: 'automatic',
    status: 'pending',
    providerName: 'postmark',
    idempotencyKey: `arrival_v2:email:${booking._id}:initial`,
    details: { arrivalEmailV2: true, phase: 'sending' }
  });

  const scan = await scanArrivalCoverage({ now: new Date() });
  assert.equal(scan.rows[0].classification, 'ambiguous_dispatch');
  assert.equal(scan.rows[0].action, 'operator_review');
});

test('coverage flags duplicate jobs and wrong schedule times', async () => {
  const cabinId = await insertCabin();
  const duplicate = await insertBooking({
    cabinId,
    checkIn: atDays(10),
    checkOut: atDays(13)
  });
  const stateKey = buildArrivalStateKey(duplicate, 'cabin');
  await insertJob({ bookingId: duplicate._id, scheduledFor: atDays(7), stateKey });
  await insertJob({ bookingId: duplicate._id, scheduledFor: atDays(7, 18), stateKey });

  const wrong = await insertBooking({
    cabinId,
    checkIn: atDays(10),
    checkOut: atDays(13)
  });
  await insertJob({
    bookingId: wrong._id,
    scheduledFor: atDays(0),
    stateKey: buildArrivalStateKey(wrong, 'cabin')
  });

  const scan = await scanArrivalCoverage({ now: new Date() });
  const byId = new Map(scan.rows.map((row) => [row.bookingId, row]));
  assert.equal(byId.get(String(duplicate._id)).classification, 'duplicate_jobs');
  assert.equal(byId.get(String(wrong._id)).classification, 'wrong_schedule_time');
  assert.equal(byId.get(String(wrong._id)).action, 'repair');
});

test('explicit monitoring limit is never silent', async () => {
  const cabinId = await insertCabin();
  await insertBooking({ cabinId, checkIn: atDays(10), checkOut: atDays(13) });
  await insertBooking({ cabinId, checkIn: atDays(11), checkOut: atDays(14) });

  const scan = await scanArrivalCoverage({ now: new Date(), limit: 1 });
  assert.equal(scan.truncated, true);
  assert.equal(scan.scanned, 1);
  const truncation = scan.rows.find((row) => row.classification === 'scan_truncated');
  assert.ok(truncation);
  assert.equal(truncation.action, 'operator_review');
});

test('coverage alerts open and resolve operational review items', async () => {
  const cabinId = await insertCabin();
  const booking = await insertBooking({
    cabinId,
    checkIn: atDays(10),
    checkOut: atDays(13)
  });

  const gapReport = await scanArrivalCoverage({ now: new Date() });
  assert.equal(gapReport.gapCount, 1);
  const opened = await syncArrivalCoverageAlerts({ report: gapReport, dryRun: false });
  assert.equal(opened.opened, 1);
  const item = await ManualReviewItem.findOne({
    category: CATEGORY,
    entityId: String(booking._id)
  }).lean();
  assert.ok(item);

  await insertJob({
    bookingId: booking._id,
    scheduledFor: atDays(7),
    stateKey: buildArrivalStateKey(booking, 'cabin')
  });
  const coveredReport = await scanArrivalCoverage({ now: new Date() });
  const resolved = await syncArrivalCoverageAlerts({ report: coveredReport, dryRun: false });
  assert.equal(resolved.resolved, 1);
  const after = await ManualReviewItem.findById(item._id).lean();
  assert.equal(after.status, 'resolved');
});

test('group parent email is sent once through the V2 dispatch outbox', async () => {
  const childIds = [new mongoose.Types.ObjectId(), new mongoose.Types.ObjectId()];
  const locationBooking = await insertLocationBooking({
    checkIn: atDays(10),
    checkOut: atDays(13),
    childBookingIds: childIds
  });

  const scheduled = await syncGroupArrivalAutomationForLocationBooking({
    locationBookingId: locationBooking._id,
    reason: 'unit_test'
  });
  assert.equal(scheduled.ran, true);
  assert.ok(scheduled.jobId);

  const job = await ScheduledMessageJob.findById(scheduled.jobId).lean();
  assert.equal(job.status, 'scheduled');
  // Claim as the worker would.
  await ScheduledMessageJob.updateOne({ _id: job._id }, { $set: { status: 'claimed' } });

  const sends = [];
  const original = emailService.sendEmail;
  emailService.sendEmail = async (params) => {
    sends.push(params);
    return { success: true, method: 'sent', messageId: 'msg-group-1' };
  };
  try {
    const result = await processGroupArrivalAutomationJob(job, { now: new Date() });
    assert.equal(result.terminal, 'sent');
  } finally {
    emailService.sendEmail = original;
  }

  assert.equal(sends.length, 1);
  // The stay is relative to today: between December and March it carries the winter subject.
  const { requiresValleyWinterPreparation } = require('../services/messaging/arrival/valleyWinterPreparation');
  assert.match(
    sends[0].subject,
    requiresValleyWinterPreparation(locationBooking)
      ? /^Your winter stay at The Valley: how to prepare$/
      : /group arrival/i
  );
  assert.equal(sends[0].to, 'group@example.com');
  assert.equal(sends[0].bookingId, null);

  const dispatches = await MessageDispatch.find({
    'details.locationBookingId': String(locationBooking._id)
  }).lean();
  assert.equal(dispatches.length, 1);
  assert.equal(dispatches[0].status, 'accepted');
  assert.equal(dispatches[0].bookingId, null);

  const after = await ScheduledMessageJob.findById(job._id).lean();
  assert.equal(after.status, 'sent');
  const parent = await LocationBooking.findById(locationBooking._id).lean();
  assert.equal(parent.arrivalCommsV2.lastCommunicatedRevision, 0);
  assert.equal(
    await ScheduledMessageJob.countDocuments({ bookingId: { $in: childIds } }),
    0
  );

  const scan = await scanGroupArrivalCoverage({ now: new Date() });
  assert.equal(scan.rows[0].classification, 'covered_sent');
});
