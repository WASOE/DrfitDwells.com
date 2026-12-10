'use strict';

/**
 * T-24h access email: scheduling, credentials, duplicate and reschedule safety.
 * MongoMemoryServer; no SMTP.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const moment = require('moment-timezone');

const Booking = require('../models/Booking');
const Cabin = require('../models/Cabin');
const ManualReviewItem = require('../models/ManualReviewItem');
const MessageDispatch = require('../models/MessageDispatch');
const ScheduledMessageJob = require('../models/ScheduledMessageJob');
const emailService = require('../services/emailService');
const { PROPERTY_TIMEZONE } = require('../utils/dateTime');
const {
  ENV_ARRIVAL_EMAIL_V2,
  ENV_ARRIVAL_AUTOMATION_V2,
  ENV_ARRIVAL_ACCESS_EMAIL_V2
} = require('../services/messaging/arrival/arrivalFeatureFlags');
const {
  scheduleArrivalForConfirmedBooking
} = require('../services/messaging/arrival/arrivalScheduleHandoffService');
const {
  processAccessArrivalJob
} = require('../services/messaging/arrival/arrivalAutoDispatchAdapter');
const {
  buildInitialAccessArrivalIdempotencyKey
} = require('../services/messaging/arrival/arrivalDispatchIdentity');
const {
  buildAccessStateKey
} = require('../services/messaging/arrival/arrivalAccessCommunicationRevision');
const {
  scanArrivalCoverage,
  repairMissingArrivalSchedules
} = require('../services/messaging/arrival/arrivalCoverageService');

let mongoServer;

function setFlags() {
  process.env[ENV_ARRIVAL_EMAIL_V2] = '1';
  process.env[ENV_ARRIVAL_AUTOMATION_V2] = '1';
  process.env[ENV_ARRIVAL_ACCESS_EMAIL_V2] = '1';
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

async function insertCabin({ slug = 'lux-cabin', name = 'Lux Cabin' } = {}) {
  const _id = new mongoose.Types.ObjectId();
  await Cabin.collection.insertOne({
    _id,
    propertyKind: 'valley',
    name,
    slug,
    location: 'The Valley',
    meetingPoint: { label: 'Chereshovo parking', googleMapsUrl: 'https://maps.example' },
    arrivalWindowDefault: 'From 15:00.',
    arrivalGuideUrl: '/guides/the-valley'
  });
  return _id;
}

async function insertBooking({ cabinId, checkIn, checkOut, email = 'guest@example.com', overrides = {} }) {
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
      email,
      phone: '+359000000000'
    },
    totalPrice: 500,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides
  });
  return Booking.findById(_id).lean();
}

async function insertAcceptedAccessDispatch(bookingId, stateKey) {
  await MessageDispatch.collection.insertOne({
    _id: new mongoose.Types.ObjectId(),
    bookingId,
    ruleKey: 'arrival_access_day_before_valley',
    templateKey: 'arrival_access_the_valley',
    templateVersion: 1,
    channel: 'email',
    recipient: 'guest@example.com',
    lifecycleSource: 'automatic',
    status: 'accepted',
    providerName: 'postmark',
    providerMessageId: `<access-${String(bookingId)}@test>`,
    idempotencyKey: buildInitialAccessArrivalIdempotencyKey(bookingId),
    details: { arrivalEmailV2: true, arrivalEmailKind: 'access', stateKey },
    createdAt: new Date()
  });
}

test.before(async () => {
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());
});

test.after(async () => {
  await mongoose.disconnect();
  await mongoServer.stop();
});

test.beforeEach(async () => {
  await Promise.all([
    Booking.deleteMany({}),
    Cabin.deleteMany({}),
    MessageDispatch.deleteMany({}),
    ScheduledMessageJob.deleteMany({}),
    ManualReviewItem.deleteMany({})
  ]);
  setFlags();
});

test('schedules both T-3 and T-24h access jobs exactly once', async () => {
  const booking = await insertBooking({
    cabinId: await insertCabin(),
    checkIn: atDays(5),
    checkOut: atDays(8)
  });

  const first = await scheduleArrivalForConfirmedBooking({
    bookingId: booking._id,
    source: 'unit_test'
  });
  assert.equal(first.ran, true);
  assert.equal(first.access.purpose, 'initial');

  const jobs = await ScheduledMessageJob.find({ bookingId: booking._id }).lean();
  assert.equal(jobs.length, 2);
  const t3 = jobs.find((j) => j.ruleKey === 'arrival_instructions_pre_arrival_valley');
  const access = jobs.find((j) => j.ruleKey === 'arrival_access_day_before_valley');
  assert.ok(t3);
  assert.ok(access);
  assert.equal(access.status, 'scheduled');
  assert.equal(access.payloadSnapshot.arrivalEmailKind, 'access');

  const expectedAccess = moment
    .tz(booking.checkIn, PROPERTY_TIMEZONE)
    .startOf('day')
    .subtract(1, 'day')
    .hour(9)
    .minute(0)
    .second(0)
    .millisecond(0);
  assert.equal(
    new Date(access.scheduledFor).toISOString(),
    expectedAccess.utc().toISOString()
  );

  const second = await scheduleArrivalForConfirmedBooking({
    bookingId: booking._id,
    source: 'unit_test_duplicate'
  });
  assert.equal(second.ran, true);
  assert.equal(await ScheduledMessageJob.countDocuments({ bookingId: booking._id }), 2);
  assert.equal(
    await ScheduledMessageJob.countDocuments({
      bookingId: booking._id,
      ruleKey: 'arrival_access_day_before_valley',
      status: 'scheduled'
    }),
    1
  );
});

test('cancellation cancels the access job and never sends', async () => {
  const booking = await insertBooking({
    cabinId: await insertCabin(),
    checkIn: atDays(5),
    checkOut: atDays(8)
  });
  await scheduleArrivalForConfirmedBooking({ bookingId: booking._id, source: 'unit_test' });
  assert.equal(
    await ScheduledMessageJob.countDocuments({
      bookingId: booking._id,
      ruleKey: 'arrival_access_day_before_valley',
      status: 'scheduled'
    }),
    1
  );

  await Booking.collection.updateOne(
    { _id: booking._id },
    { $set: { status: 'cancelled' } }
  );
  const cancelled = await scheduleArrivalForConfirmedBooking({
    bookingId: booking._id,
    source: 'unit_test_cancel'
  });
  assert.equal(cancelled.ran, true);
  assert.equal(cancelled.skipped, 'status_cancelled');
  assert.equal(
    await ScheduledMessageJob.countDocuments({
      bookingId: booking._id,
      ruleKey: 'arrival_access_day_before_valley',
      status: 'scheduled'
    }),
    0
  );
});

test('rescheduling after an accepted access send creates one correction job', async () => {
  const cabinId = await insertCabin();
  const booking = await insertBooking({
    cabinId,
    checkIn: atDays(5),
    checkOut: atDays(8)
  });
  await scheduleArrivalForConfirmedBooking({ bookingId: booking._id, source: 'unit_test' });
  await insertAcceptedAccessDispatch(
    booking._id,
    buildAccessStateKey(booking, 'valley')
  );

  await Booking.collection.updateOne(
    { _id: booking._id },
    { $set: { checkIn: atDays(7), checkOut: atDays(10) } }
  );
  const updated = await Booking.findById(booking._id).lean();
  const result = await scheduleArrivalForConfirmedBooking({
    bookingId: booking._id,
    source: 'unit_test_reschedule'
  });
  assert.equal(result.access.purpose, 'correction');
  assert.equal(result.access.revision, 1);

  const jobs = await ScheduledMessageJob.find({
    bookingId: booking._id,
    ruleKey: 'arrival_access_day_before_valley',
    status: 'scheduled'
  }).lean();
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].payloadSnapshot.purpose, 'correction');
  assert.equal(jobs[0].payloadSnapshot.revision, 1);
  assert.equal(
    jobs[0].payloadSnapshot.stateKey,
    buildAccessStateKey(updated, 'valley')
  );
});

test('missing or invalid recipient never schedules access', async () => {
  const cabinId = await insertCabin();
  const booking = await insertBooking({
    cabinId,
    checkIn: atDays(5),
    checkOut: atDays(8),
    email: ''
  });
  const result = await scheduleArrivalForConfirmedBooking({
    bookingId: booking._id,
    source: 'unit_test'
  });
  assert.equal(result.ran, false);
  assert.equal(result.skipped, 'missing_email');
  assert.equal(
    await ScheduledMessageJob.countDocuments({
      bookingId: booking._id,
      ruleKey: 'arrival_access_day_before_valley'
    }),
    0
  );
});

test('access dispatch sends the resolved lock code and marks the access revision', async () => {
  const cabinId = await insertCabin();
  const booking = await insertBooking({
    cabinId,
    checkIn: atDays(1),
    checkOut: atDays(3)
  });
  await scheduleArrivalForConfirmedBooking({ bookingId: booking._id, source: 'unit_test' });
  const job = await ScheduledMessageJob.findOne({
    bookingId: booking._id,
    ruleKey: 'arrival_access_day_before_valley'
  }).lean();
  await ScheduledMessageJob.updateOne({ _id: job._id }, { $set: { status: 'claimed' } });

  const sends = [];
  const original = emailService.sendEmail;
  emailService.sendEmail = async (params) => {
    sends.push(params);
    return { success: true, method: 'sent', messageId: 'access-msg-1' };
  };
  try {
    const result = await processAccessArrivalJob(job, { now: new Date() });
    assert.equal(result.terminal, 'sent');
  } finally {
    emailService.sendEmail = original;
  }

  assert.equal(sends.length, 1);
  assert.match(sends[0].subject, /Check-in details/);
  assert.match(sends[0].text, /0707/);
  assert.match(sends[0].text, /Drift&Dwells/);

  const dispatch = await MessageDispatch.findOne({
    idempotencyKey: buildInitialAccessArrivalIdempotencyKey(booking._id)
  }).lean();
  assert.equal(dispatch.status, 'accepted');
  assert.equal(dispatch.bookingId.toString(), booking._id.toString());

  const after = await Booking.findById(booking._id).lean();
  assert.equal(after.arrivalCommsV2.lastAccessCommunicatedRevision, 0);
  assert.equal(
    after.arrivalCommsV2.lastAccessCommunicatedStateKey,
    buildAccessStateKey(booking, 'valley')
  );
  assert.equal((await ScheduledMessageJob.findById(job._id).lean()).status, 'sent');
});

test('missing credentials fail closed and open operator review', async () => {
  const cabinId = await insertCabin({ slug: 'unknown-lux', name: 'Unknown Lux' });
  const booking = await insertBooking({
    cabinId,
    checkIn: atDays(1),
    checkOut: atDays(3)
  });
  await scheduleArrivalForConfirmedBooking({ bookingId: booking._id, source: 'unit_test' });
  const job = await ScheduledMessageJob.findOne({
    bookingId: booking._id,
    ruleKey: 'arrival_access_day_before_valley'
  }).lean();
  await ScheduledMessageJob.updateOne({ _id: job._id }, { $set: { status: 'claimed' } });

  const sends = [];
  const original = emailService.sendEmail;
  emailService.sendEmail = async (params) => {
    sends.push(params);
    return { success: true, method: 'sent', messageId: 'should-not-send' };
  };
  try {
    const result = await processAccessArrivalJob(job, { now: new Date() });
    assert.equal(result.terminal, 'failed');
    assert.equal(result.reason, 'access_credentials_missing');
  } finally {
    emailService.sendEmail = original;
  }

  assert.equal(sends.length, 0);
  assert.equal(await MessageDispatch.countDocuments({ bookingId: booking._id }), 0);
  const review = await ManualReviewItem.findOne({
    category: 'comms_arrival_access_requires_review',
    entityId: String(booking._id)
  }).lean();
  assert.ok(review);
});

test('a second access send under the same identity never calls SMTP twice', async () => {
  const cabinId = await insertCabin();
  const booking = await insertBooking({
    cabinId,
    checkIn: atDays(1),
    checkOut: atDays(3)
  });
  await scheduleArrivalForConfirmedBooking({ bookingId: booking._id, source: 'unit_test' });
  const job = await ScheduledMessageJob.findOne({
    bookingId: booking._id,
    ruleKey: 'arrival_access_day_before_valley'
  }).lean();
  await ScheduledMessageJob.updateOne({ _id: job._id }, { $set: { status: 'claimed' } });

  const sends = [];
  const original = emailService.sendEmail;
  emailService.sendEmail = async (params) => {
    sends.push(params);
    return { success: true, method: 'sent', messageId: 'access-once' };
  };
  try {
    await processAccessArrivalJob({ ...job, status: 'claimed' }, { now: new Date() });
    const replay = await processAccessArrivalJob(
      { ...job, status: 'claimed' },
      { now: new Date() }
    );
    assert.equal(replay.terminal, 'sent');
  } finally {
    emailService.sendEmail = original;
  }
  assert.equal(sends.length, 1);
  assert.equal(
    await MessageDispatch.countDocuments({
      idempotencyKey: buildInitialAccessArrivalIdempotencyKey(booking._id)
    }),
    1
  );
});


test('coverage reports and repairs the access stream independently of T-3', async () => {
  const cabinId = await insertCabin();
  const booking = await insertBooking({
    cabinId,
    checkIn: atDays(5),
    checkOut: atDays(8)
  });
  await scheduleArrivalForConfirmedBooking({ bookingId: booking._id, source: 'unit_test' });

  let scan = await scanArrivalCoverage({ now: new Date() });
  const row = scan.rows.find((item) => item.bookingId === String(booking._id));
  assert.equal(row.classification, 'covered_scheduled');
  assert.equal(row.accessClassification, 'access_covered_scheduled');
  assert.equal(scan.accessGapCount, 0);

  await ScheduledMessageJob.updateOne(
    { bookingId: booking._id, ruleKey: 'arrival_access_day_before_valley' },
    { $set: { status: 'cancelled' } }
  );
  scan = await scanArrivalCoverage({ now: new Date() });
  const gap = scan.rows.find((item) => item.bookingId === String(booking._id));
  assert.equal(gap.accessClassification, 'access_missing');
  assert.equal(gap.accessAction, 'repair');
  assert.ok(scan.accessGapCount >= 1);

  const applied = await repairMissingArrivalSchedules({
    now: new Date(),
    dryRun: false
  });
  assert.ok(applied.repaired >= 1);
  assert.equal(
    await ScheduledMessageJob.countDocuments({
      bookingId: booking._id,
      ruleKey: 'arrival_access_day_before_valley',
      status: 'scheduled'
    }),
    1
  );
});


test('dispatch-time cutoff prevents a late access email', async () => {
  const cabinId = await insertCabin();
  const booking = await insertBooking({
    cabinId,
    checkIn: atDays(1),
    checkOut: atDays(3)
  });
  const beforeCutoff = moment
    .tz(booking.checkIn, PROPERTY_TIMEZONE)
    .startOf('day')
    .hour(9)
    .minute(0)
    .second(0)
    .millisecond(0)
    .toDate();
  await scheduleArrivalForConfirmedBooking({
    bookingId: booking._id,
    source: 'unit_test',
    now: beforeCutoff
  });
  const job = await ScheduledMessageJob.findOne({
    bookingId: booking._id,
    ruleKey: 'arrival_access_day_before_valley'
  }).lean();
  await ScheduledMessageJob.updateOne({ _id: job._id }, { $set: { status: 'claimed' } });

  const afterCutoff = moment
    .tz(booking.checkIn, PROPERTY_TIMEZONE)
    .startOf('day')
    .hour(12)
    .minute(1)
    .second(0)
    .millisecond(0)
    .toDate();
  const sends = [];
  const original = emailService.sendEmail;
  emailService.sendEmail = async (params) => {
    sends.push(params);
    return { success: true, method: 'sent', messageId: 'late' };
  };
  try {
    const result = await processAccessArrivalJob(job, { now: afterCutoff });
    assert.equal(result.terminal, 'cancelled');
    assert.equal(result.reason, 'past_cutoff');
  } finally {
    emailService.sendEmail = original;
  }
  assert.equal(sends.length, 0);
  assert.equal(await MessageDispatch.countDocuments({ bookingId: booking._id }), 0);
  assert.ok(
    await ManualReviewItem.findOne({
      category: 'comms_arrival_access_requires_review',
      entityId: String(booking._id)
    }).lean()
  );
});

test('concurrent handoffs create one access job and one correction', async () => {
  const cabinId = await insertCabin();
  const booking = await insertBooking({
    cabinId,
    checkIn: atDays(5),
    checkOut: atDays(8)
  });
  await Promise.all([
    scheduleArrivalForConfirmedBooking({ bookingId: booking._id, source: 'c1' }),
    scheduleArrivalForConfirmedBooking({ bookingId: booking._id, source: 'c2' }),
    scheduleArrivalForConfirmedBooking({ bookingId: booking._id, source: 'c3' })
  ]);
  assert.equal(
    await ScheduledMessageJob.countDocuments({
      bookingId: booking._id,
      ruleKey: 'arrival_access_day_before_valley',
      status: 'scheduled'
    }),
    1
  );
  assert.equal(
    await ScheduledMessageJob.countDocuments({
      bookingId: booking._id,
      ruleKey: 'arrival_instructions_pre_arrival_valley',
      status: 'scheduled'
    }),
    1
  );

  await insertAcceptedAccessDispatch(
    booking._id,
    buildAccessStateKey(booking, 'valley')
  );
  await Booking.collection.updateOne(
    { _id: booking._id },
    { $set: { checkIn: atDays(7), checkOut: atDays(10) } }
  );
  const now = new Date();
  await Promise.all([
    scheduleArrivalForConfirmedBooking({ bookingId: booking._id, source: 'r1', now }),
    scheduleArrivalForConfirmedBooking({ bookingId: booking._id, source: 'r2', now })
  ]);
  const active = await ScheduledMessageJob.find({
    bookingId: booking._id,
    ruleKey: 'arrival_access_day_before_valley',
    status: 'scheduled'
  }).lean();
  assert.equal(active.length, 1);
  assert.equal(active[0].payloadSnapshot.purpose, 'correction');
});
