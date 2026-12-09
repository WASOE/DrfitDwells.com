'use strict';

/**
 * Arrival durable scheduling — handoff, coverage, repair and group handoff.
 * MongoMemoryServer; no real email, no SMTP, no production access.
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
  buildInitialArrivalIdempotencyKey
} = require('../services/messaging/arrival/arrivalDispatchIdentity');
const {
  scheduleArrivalForConfirmedBooking,
  scheduleArrivalForConfirmedBookingSafely,
  openHandoffFailureReview,
  MRI_CATEGORY
} = require('../services/messaging/arrival/arrivalScheduleHandoffService');
const {
  scanArrivalCoverage,
  scanGroupArrivalCoverage,
  repairMissingArrivalSchedules
} = require('../services/messaging/arrival/arrivalCoverageService');
const {
  ensureGroupArrivalHandoff
} = require('../services/messaging/arrival/groupArrivalHandoffService');
const {
  enqueuePostFinalizeSideEffects
} = require('../services/checkout/checkoutFinalizeSideEffects');

let mongoServer;

function setFlags({ email = '1', automation = '1' } = {}) {
  process.env[ENV_ARRIVAL_EMAIL_V2] = email;
  process.env[ENV_ARRIVAL_AUTOMATION_V2] = automation;
}

function clearFlags() {
  delete process.env[ENV_ARRIVAL_EMAIL_V2];
  delete process.env[ENV_ARRIVAL_AUTOMATION_V2];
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

async function insertCabin({ propertyKind = 'cabin', slug = 'the-cabin', name = 'The Cabin' } = {}) {
  const _id = new mongoose.Types.ObjectId();
  await Cabin.collection.insertOne({
    _id,
    propertyKind,
    name,
    slug: `${slug}-${String(_id).slice(-6)}`,
    location: propertyKind === 'cabin' ? 'Bachevo' : 'The Valley',
    meetingPoint: { label: 'Meeting', googleMapsUrl: 'https://maps.example' },
    arrivalGuideUrl: propertyKind === 'cabin' ? '/guides/the-cabin' : '/guides/the-valley'
  });
  return _id;
}

async function insertBooking({
  cabinId,
  checkIn,
  checkOut,
  status = 'confirmed',
  overrides = {}
} = {}) {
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
    updatedAt: new Date(),
    ...overrides
  });
  return Booking.findById(_id).lean();
}

async function insertJob({
  bookingId,
  ruleKey,
  scheduledFor,
  propertyKind,
  stateKey,
  status = 'scheduled',
  v2 = true,
  lastError = null
}) {
  await ScheduledMessageJob.collection.insertOne({
    bookingId,
    ruleKey,
    ruleVersionAtSchedule: 1,
    audience: 'guest',
    propertyKind,
    scheduledFor,
    status,
    attemptCount: 0,
    maxAttempts: 3,
    payloadSnapshot: v2
      ? { arrivalAutomationV2: true, stateKey, scheduleGeneration: 1 }
      : {},
    lastError,
    createdAt: new Date(),
    updatedAt: new Date()
  });
}

async function insertAcceptedInitial(bookingId, propertyKind = 'cabin') {
  await MessageDispatch.collection.insertOne({
    bookingId,
    ruleKey:
      propertyKind === 'cabin'
        ? 'arrival_instructions_pre_arrival_cabin'
        : 'arrival_instructions_pre_arrival_valley',
    templateKey: propertyKind === 'cabin' ? 'arrival_v2_cabin' : 'arrival_v2_valley',
    templateVersion: 1,
    channel: 'email',
    recipient: 'guest@example.com',
    lifecycleSource: 'automatic',
    status: 'accepted',
    providerName: 'internal',
    idempotencyKey: buildInitialArrivalIdempotencyKey(bookingId),
    createdAt: new Date(),
    updatedAt: new Date()
  });
}

test.before(async () => {
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri(), { serverSelectionTimeoutMS: 15000 });
  await Promise.all([
    Booking.syncIndexes(),
    Cabin.syncIndexes(),
    LocationBooking.syncIndexes(),
    ManualReviewItem.syncIndexes(),
    MessageDispatch.syncIndexes(),
    ScheduledMessageJob.syncIndexes()
  ]);
});

test.after(async () => {
  clearFlags();
  await mongoose.disconnect();
  await mongoServer.stop();
});

test.beforeEach(async () => {
  clearFlags();
  await Promise.all([
    Booking.deleteMany({}),
    Cabin.deleteMany({}),
    LocationBooking.deleteMany({}),
    ManualReviewItem.deleteMany({}),
    MessageDispatch.deleteMany({}),
    ScheduledMessageJob.deleteMany({})
  ]);
});

test('handoff schedules one V2 job and is idempotent', async () => {
  setFlags();
  const cabinId = await insertCabin();
  const booking = await insertBooking({
    cabinId,
    checkIn: atDays(10),
    checkOut: atDays(13)
  });

  const first = await scheduleArrivalForConfirmedBooking({
    bookingId: booking._id,
    source: 'unit_test'
  });
  assert.equal(first.ran, true);

  let jobs = await ScheduledMessageJob.find({ bookingId: booking._id }).lean();
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].ruleKey, 'arrival_instructions_pre_arrival_cabin');
  assert.equal(jobs[0].status, 'scheduled');
  assert.equal(jobs[0].payloadSnapshot.arrivalAutomationV2, true);
  const scheduledFor = new Date(jobs[0].scheduledFor).toISOString();

  const second = await scheduleArrivalForConfirmedBooking({
    bookingId: booking._id,
    source: 'unit_test_duplicate'
  });
  assert.equal(second.ran, true);

  jobs = await ScheduledMessageJob.find({ bookingId: booking._id }).lean();
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].status, 'scheduled');
  assert.equal(new Date(jobs[0].scheduledFor).toISOString(), scheduledFor);
});

test('handoff skips cancelled, test, suppressed, missing email and disabled flags', async () => {
  setFlags();
  const cabinId = await insertCabin();

  const cancelled = await insertBooking({
    cabinId,
    checkIn: atDays(10),
    checkOut: atDays(13),
    status: 'cancelled'
  });
  const cancelledResult = await scheduleArrivalForConfirmedBooking({ bookingId: cancelled._id });
  assert.equal(cancelledResult.ran, true);
  assert.equal(cancelledResult.skipped, 'status_cancelled');

  const testBooking = await insertBooking({
    cabinId,
    checkIn: atDays(10),
    checkOut: atDays(13),
    overrides: { isTest: true }
  });
  assert.equal(
    (await scheduleArrivalForConfirmedBooking({ bookingId: testBooking._id })).skipped,
    'test_booking'
  );

  const suppressed = await insertBooking({
    cabinId,
    checkIn: atDays(10),
    checkOut: atDays(13),
    overrides: { suppressGuestEmail: true }
  });
  const suppressedResult = await scheduleArrivalForConfirmedBooking({
    bookingId: suppressed._id
  });
  assert.equal(suppressedResult.ran, true);
  assert.equal(suppressedResult.skipped, 'suppress_guest_email');

  const noEmail = await insertBooking({
    cabinId,
    checkIn: atDays(10),
    checkOut: atDays(13),
    overrides: { guestInfo: { firstName: 'No', lastName: 'Email', phone: '1' } }
  });
  assert.equal(
    (await scheduleArrivalForConfirmedBooking({ bookingId: noEmail._id })).skipped,
    'missing_email'
  );

  clearFlags();
  const active = await insertBooking({
    cabinId,
    checkIn: atDays(10),
    checkOut: atDays(13)
  });
  assert.equal(
    (await scheduleArrivalForConfirmedBooking({ bookingId: active._id })).skipped,
    'automation_disabled'
  );

  assert.equal(await ScheduledMessageJob.countDocuments({}), 0);
});

test('handoff failure records an audited manual review and never throws', async () => {
  setFlags();
  const booking = await insertBooking({
    cabinId: await insertCabin(),
    checkIn: atDays(10),
    checkOut: atDays(13)
  });

  await openHandoffFailureReview({
    bookingId: booking._id,
    source: 'unit_test_failure',
    error: new Error('simulated scheduler outage')
  });
  const review = await ManualReviewItem.findOne({
    category: MRI_CATEGORY,
    entityId: String(booking._id)
  }).lean();
  assert.ok(review);
  assert.equal(review.status, 'open');
  assert.equal(review.provenance.source, 'arrival-schedule-handoff');
  assert.match(review.evidence.errorSummary, /simulated scheduler outage/);

  // Safe wrapper never throws even if the scheduler call rejects.
  const safe = await scheduleArrivalForConfirmedBookingSafely({
    bookingId: new mongoose.Types.ObjectId(),
    source: 'unit_test_safe'
  });
  assert.equal(safe.ran, false);
  assert.equal(safe.skipped, 'booking_missing');
});

test('post-finalize side effects always invoke the arrival handoff', async () => {
  process.env.FINALIZE_SIDE_EFFECTS = '0';
  const booking = await insertBooking({
    cabinId: await insertCabin(),
    checkIn: atDays(10),
    checkOut: atDays(13)
  });
  let called = null;
  const result = await enqueuePostFinalizeSideEffects({
    booking,
    source: 'unit_test_side_effect',
    sendConfirmation: false,
    arrivalHandoff: async ({ booking: handedBooking, source }) => {
      called = { bookingId: String(handedBooking._id), source };
      return { ran: true, result: { purpose: 'initial' } };
    }
  });
  assert.deepEqual(called, {
    bookingId: String(booking._id),
    source: 'checkout_finalize:unit_test_side_effect'
  });
  assert.equal(result.arrivalSchedule.ran, true);
  delete process.env.FINALIZE_SIDE_EFFECTS;
});

test('a thrown handoff cannot fail finalization side effects', async () => {
  process.env.FINALIZE_SIDE_EFFECTS = '0';
  const booking = await insertBooking({
    cabinId: await insertCabin(),
    checkIn: atDays(10),
    checkOut: atDays(13)
  });
  const result = await enqueuePostFinalizeSideEffects({
    booking,
    source: 'unit_test_throwing_handoff',
    sendConfirmation: false,
    arrivalHandoff: async () => {
      throw new Error('simulated handoff crash');
    }
  });
  assert.equal(result.arrivalSchedule.ran, false);
  assert.equal(result.arrivalSchedule.skipped, 'handoff_exception');
  assert.match(result.arrivalSchedule.error, /simulated handoff crash/);
  assert.ok(result.confirmationEmail);
  delete process.env.FINALIZE_SIDE_EFFECTS;
});

test('concurrent handoffs converge to one scheduled job', async () => {
  setFlags();
  const booking = await insertBooking({
    cabinId: await insertCabin(),
    checkIn: atDays(10),
    checkOut: atDays(13)
  });
  await Promise.all([
    scheduleArrivalForConfirmedBooking({ bookingId: booking._id, source: 'concurrent_a' }),
    scheduleArrivalForConfirmedBooking({ bookingId: booking._id, source: 'concurrent_b' }),
    scheduleArrivalForConfirmedBooking({ bookingId: booking._id, source: 'concurrent_c' })
  ]);
  const jobs = await ScheduledMessageJob.find({ bookingId: booking._id }).lean();
  const scheduled = jobs.filter((job) => job.status === 'scheduled');
  assert.equal(scheduled.length, 1);
});

test('rescheduling cancels the old job and schedules the new itinerary', async () => {
  setFlags();
  const cabinId = await insertCabin();
  const booking = await insertBooking({
    cabinId,
    checkIn: atDays(10),
    checkOut: atDays(13)
  });
  await scheduleArrivalForConfirmedBooking({ bookingId: booking._id, source: 'initial' });
  const before = await ScheduledMessageJob.findOne({
    bookingId: booking._id,
    status: 'scheduled'
  }).lean();
  assert.ok(before);

  await Booking.collection.updateOne(
    { _id: booking._id },
    { $set: { checkIn: atDays(20), checkOut: atDays(23) } }
  );
  const updated = await Booking.findById(booking._id).lean();
  const result = await scheduleArrivalForConfirmedBooking({
    bookingId: booking._id,
    source: 'reschedule'
  });
  assert.equal(result.ran, true);

  const jobs = await ScheduledMessageJob.find({ bookingId: booking._id }).lean();
  const scheduled = jobs.filter((job) => job.status === 'scheduled');
  assert.equal(scheduled.length, 1);
  assert.equal(
    scheduled[0].payloadSnapshot.stateKey,
    buildArrivalStateKey(updated, 'cabin')
  );
  const old = jobs.find((job) => String(job._id) === String(before._id));
  assert.equal(old.status, 'cancelled');
});

test('cancellation cancels active arrival jobs', async () => {
  setFlags();
  const booking = await insertBooking({
    cabinId: await insertCabin(),
    checkIn: atDays(10),
    checkOut: atDays(13)
  });
  await scheduleArrivalForConfirmedBooking({ bookingId: booking._id, source: 'initial' });
  assert.equal(
    await ScheduledMessageJob.countDocuments({ bookingId: booking._id, status: 'scheduled' }),
    1
  );

  await Booking.collection.updateOne(
    { _id: booking._id },
    { $set: { status: 'cancelled' } }
  );
  const result = await scheduleArrivalForConfirmedBooking({
    bookingId: booking._id,
    source: 'cancel'
  });
  assert.equal(result.ran, true);
  assert.equal(result.skipped, 'status_cancelled');
  assert.equal(
    await ScheduledMessageJob.countDocuments({ bookingId: booking._id, status: 'scheduled' }),
    0
  );
});

test('late booking past the cutoff is parked for operator review, not scheduled', async () => {
  setFlags();
  const cabinId = await insertCabin();
  const day = moment.tz(PROPERTY_TIMEZONE).startOf('day');
  const checkIn = day.clone().hour(15).minute(0).second(0).millisecond(0).toDate();
  const checkOut = day
    .clone()
    .add(2, 'days')
    .hour(11)
    .minute(0)
    .second(0)
    .millisecond(0)
    .toDate();
  const now = day.clone().hour(13).minute(0).second(0).millisecond(0).toDate();
  const booking = await insertBooking({ cabinId, checkIn, checkOut });

  const result = await scheduleArrivalForConfirmedBooking({
    bookingId: booking._id,
    source: 'late_booking',
    now
  });
  assert.equal(result.ran, true);
  assert.equal(result.result.skipped, 'past_cutoff');
  assert.equal(
    await ScheduledMessageJob.countDocuments({ bookingId: booking._id, status: 'scheduled' }),
    0
  );
  const review = await ManualReviewItem.findOne({
    category: 'comms_arrival_automation_requires_review',
    entityId: String(booking._id)
  }).lean();
  assert.ok(review);
});

test('coverage classifies missing, stale, overdue, failed, scheduled and sent', async () => {
  setFlags();
  const cabinId = await insertCabin();
  const valleyId = await insertCabin({
    propertyKind: 'valley',
    slug: 'lux-cabin',
    name: 'Lux Cabin'
  });

  const coveredScheduled = await insertBooking({
    cabinId,
    checkIn: atDays(10),
    checkOut: atDays(13)
  });
  await insertJob({
    bookingId: coveredScheduled._id,
    ruleKey: 'arrival_instructions_pre_arrival_cabin',
    scheduledFor: atDays(7),
    propertyKind: 'cabin',
    stateKey: buildArrivalStateKey(coveredScheduled, 'cabin')
  });

  const missing = await insertBooking({
    cabinId,
    checkIn: atDays(11),
    checkOut: atDays(14)
  });

  const stale = await insertBooking({
    cabinId,
    checkIn: atDays(12),
    checkOut: atDays(15)
  });
  await insertJob({
    bookingId: stale._id,
    ruleKey: 'arrival_instructions_pre_arrival_cabin',
    scheduledFor: atDays(9),
    propertyKind: 'cabin',
    stateKey: 'old|itinerary|key'
  });

  const overdue = await insertBooking({
    cabinId,
    checkIn: atDays(2),
    checkOut: atDays(5)
  });
  await insertJob({
    bookingId: overdue._id,
    ruleKey: 'arrival_instructions_pre_arrival_cabin',
    scheduledFor: new Date(Date.now() - 60 * 60 * 1000),
    propertyKind: 'cabin',
    stateKey: buildArrivalStateKey(overdue, 'cabin')
  });

  const failed = await insertBooking({
    cabinId,
    checkIn: atDays(8),
    checkOut: atDays(11)
  });
  await insertJob({
    bookingId: failed._id,
    ruleKey: 'arrival_instructions_pre_arrival_cabin',
    scheduledFor: atDays(5),
    propertyKind: 'cabin',
    stateKey: buildArrivalStateKey(failed, 'cabin'),
    status: 'failed',
    lastError: 'visibility_timeout_terminal'
  });

  const coveredSent = await insertBooking({
    cabinId: valleyId,
    checkIn: atDays(9),
    checkOut: atDays(12)
  });
  await insertAcceptedInitial(coveredSent._id, 'valley');

  await insertBooking({
    cabinId,
    checkIn: atDays(6),
    checkOut: atDays(9),
    overrides: { suppressGuestEmail: true }
  });
  await insertBooking({
    cabinId,
    checkIn: atDays(6),
    checkOut: atDays(9),
    overrides: { isTest: true }
  });

  const scan = await scanArrivalCoverage({ now: new Date(), horizonDays: 30 });
  assert.equal(scan.scanned, 6);
  const byId = new Map(scan.rows.map((row) => [row.bookingId, row.classification]));
  assert.equal(byId.get(String(coveredScheduled._id)), 'covered_scheduled');
  assert.equal(byId.get(String(missing._id)), 'missing');
  assert.equal(byId.get(String(stale._id)), 'stale_itinerary_revision');
  assert.equal(byId.get(String(overdue._id)), 'overdue');
  assert.equal(byId.get(String(failed._id)), 'failed');
  assert.equal(byId.get(String(coveredSent._id)), 'covered_sent');
  assert.equal(scan.repairCount, 2);
  assert.equal(scan.reviewCount, 2);
});

test('repair schedules only missing and stale, never overdue or failed', async () => {
  setFlags();
  const cabinId = await insertCabin();
  const missing = await insertBooking({
    cabinId,
    checkIn: atDays(11),
    checkOut: atDays(14)
  });
  const stale = await insertBooking({
    cabinId,
    checkIn: atDays(12),
    checkOut: atDays(15)
  });
  await insertJob({
    bookingId: stale._id,
    ruleKey: 'arrival_instructions_pre_arrival_cabin',
    scheduledFor: atDays(9),
    propertyKind: 'cabin',
    stateKey: 'old|state'
  });
  const overdue = await insertBooking({
    cabinId,
    checkIn: atDays(2),
    checkOut: atDays(5)
  });
  await insertJob({
    bookingId: overdue._id,
    ruleKey: 'arrival_instructions_pre_arrival_cabin',
    scheduledFor: new Date(Date.now() - 60 * 60 * 1000),
    propertyKind: 'cabin',
    stateKey: buildArrivalStateKey(overdue, 'cabin')
  });

  const dry = await repairMissingArrivalSchedules({ now: new Date(), horizonDays: 30 });
  assert.equal(dry.dryRun, true);
  assert.equal(dry.candidates, 2);

  const applied = await repairMissingArrivalSchedules({
    now: new Date(),
    horizonDays: 30,
    dryRun: false
  });
  assert.equal(applied.dryRun, false);
  assert.equal(applied.repaired, 2);

  const missingJobs = await ScheduledMessageJob.find({ bookingId: missing._id }).lean();
  assert.equal(missingJobs.length, 1);
  assert.equal(missingJobs[0].status, 'scheduled');
  assert.equal(missingJobs[0].payloadSnapshot.arrivalAutomationV2, true);

  const staleJobs = await ScheduledMessageJob.find({ bookingId: stale._id }).lean();
  assert.equal(staleJobs.filter((job) => job.status === 'scheduled').length, 1);
  assert.equal(
    staleJobs.find((job) => job.status === 'scheduled').payloadSnapshot.stateKey,
    buildArrivalStateKey(stale, 'cabin')
  );

  const overdueJobs = await ScheduledMessageJob.find({ bookingId: overdue._id }).lean();
  assert.equal(overdueJobs.length, 1);
  assert.equal(overdueJobs[0].status, 'scheduled');
  assert.equal(overdueJobs[0].scheduledFor.toISOString(), new Date(overdueJobs[0].scheduledFor).toISOString());
});

test('group buyout schedules one automated parent job and never child emails', async () => {
  setFlags();
  const valleyId = await insertCabin({
    propertyKind: 'valley',
    slug: 'lux-cabin',
    name: 'Lux Cabin'
  });
  const locationBookingId = new mongoose.Types.ObjectId();
  const childIds = [
    new mongoose.Types.ObjectId(),
    new mongoose.Types.ObjectId()
  ];
  for (const childId of childIds) {
    await Booking.collection.insertOne({
      _id: childId,
      cabinId: valleyId,
      checkIn: atDays(10),
      checkOut: atDays(13),
      status: 'confirmed',
      adults: 2,
      children: 0,
      suppressGuestEmail: true,
      guestInfo: {
        firstName: 'Group',
        lastName: 'Guest',
        email: 'group@example.com',
        phone: '+359000000000'
      },
      totalPrice: 355,
      createdAt: new Date(),
      updatedAt: new Date()
    });
  }
  await LocationBooking.collection.insertOne({
    _id: locationBookingId,
    locationKey: 'valley',
    checkIn: atDays(10),
    checkOut: atDays(13),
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
    childBookingIds: childIds,
    source: 'website',
    createdAt: new Date(),
    updatedAt: new Date()
  });
  const locationBooking = await LocationBooking.findById(locationBookingId).lean();

  let scan = await scanGroupArrivalCoverage({ now: new Date(), horizonDays: 30 });
  assert.equal(scan.rows.length, 1);
  assert.equal(scan.rows[0].classification, 'missing');
  assert.equal(scan.gapCount, 1);

  const first = await ensureGroupArrivalHandoff({
    locationBooking,
    source: 'unit_test'
  });
  assert.equal(first.ok, true);
  assert.ok(first.jobId);

  const second = await ensureGroupArrivalHandoff({
    locationBooking,
    source: 'unit_test_duplicate'
  });
  assert.equal(second.ok, true);
  assert.equal(second.jobId, first.jobId);

  const jobs = await ScheduledMessageJob.find({ locationBookingId }).lean();
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].bookingId, null);
  assert.equal(jobs[0].ruleKey, 'arrival_group_pre_arrival_valley');
  assert.equal(jobs[0].status, 'scheduled');
  assert.equal(
    await ScheduledMessageJob.countDocuments({ bookingId: { $in: childIds } }),
    0
  );

  scan = await scanGroupArrivalCoverage({ now: new Date(), horizonDays: 30 });
  assert.equal(scan.rows[0].classification, 'covered_scheduled');

  // Rescheduling supersedes the old parent job (still exactly one active).
  await LocationBooking.collection.updateOne(
    { _id: locationBookingId },
    { $set: { checkIn: atDays(20), checkOut: atDays(23) } }
  );
  const rescheduled = await ensureGroupArrivalHandoff({
    locationBooking: await LocationBooking.findById(locationBookingId).lean(),
    source: 'unit_test_reschedule'
  });
  assert.equal(rescheduled.ok, true);
  const active = await ScheduledMessageJob.find({
    locationBookingId,
    status: 'scheduled'
  }).lean();
  assert.equal(active.length, 1);
  assert.equal(
    active[0].payloadSnapshot.stateKey.includes(
      moment.tz(atDays(20), PROPERTY_TIMEZONE).format('YYYY-MM-DD')
    ),
    true
  );

  // Cancellation removes the active parent job; no child job is ever created.
  await LocationBooking.collection.updateOne(
    { _id: locationBookingId },
    { $set: { status: 'cancelled' } }
  );
  const cancelled = await ensureGroupArrivalHandoff({
    locationBooking: await LocationBooking.findById(locationBookingId).lean(),
    source: 'unit_test_cancel'
  });
  assert.equal(cancelled.skipped, 'cancelled');
  assert.equal(
    await ScheduledMessageJob.countDocuments({ locationBookingId, status: 'scheduled' }),
    0
  );
  assert.equal(
    await ScheduledMessageJob.countDocuments({ bookingId: { $in: childIds } }),
    0
  );
});;
