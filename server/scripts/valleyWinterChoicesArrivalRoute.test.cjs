'use strict';

/**
 * Release B, real route: an accepted winter date change and the arrival emails.
 *
 * No scheduler, worker or date-edit mocks. The real handoff schedules the T-3
 * and T-24h access jobs; a worker sweep claims due jobs and runs the real
 * dispatch (processArrivalAutomationJob) at a chosen clock time; the guest asks
 * for new dates and OPS accepts through the real routes (editReservationDates ->
 * messageOrchestrator -> arrival automation). Only SMTP is stubbed.
 *
 * Run: node --test scripts/valleyWinterChoicesArrivalRoute.test.cjs (from server/)
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const request = require('supertest');
const mongoose = require('mongoose');
const moment = require('moment-timezone');
const { MongoMemoryReplSet } = require('mongodb-memory-server');

const Cabin = require('../models/Cabin');
const Booking = require('../models/Booking');
const ScheduledMessageJob = require('../models/ScheduledMessageJob');
const MessageDispatch = require('../models/MessageDispatch');
const ManualReviewItem = require('../models/ManualReviewItem');
const ReservationCreditRequest = require('../models/ReservationCreditRequest');
const ReservationCreditAccessToken = require('../models/ReservationCreditAccessToken');
const { formatSofiaDateOnly, formatSofiaDisplayDate, PROPERTY_TIMEZONE } = require('../utils/dateTime');
const emailService = require('../services/emailService');
const opsPush = require('../services/ops/push/opsPushEventNotifications');
const { scheduleArrivalForConfirmedBooking } = require('../services/messaging/arrival/arrivalScheduleHandoffService');
const { processArrivalAutomationJob } = require('../services/messaging/arrival/arrivalAutoDispatchAdapter');
const { issueAccessToken } = require('../services/creditRequests/reservationCreditAccessTokenService');

const FLAGS = {
  VALLEY_WINTER_CHOICES_ENABLED: '1',
  ARRIVAL_EMAIL_V2: '1',
  ARRIVAL_AUTOMATION_V2: '1',
  ARRIVAL_ACCESS_EMAIL_V2: '1'
};
const T3_RULE = 'arrival_instructions_pre_arrival_valley';
const ACCESS_RULE = 'arrival_access_day_before_valley';
const ADMIN = { id: 'ops-jose', role: 'admin' };
const saved = {};
const sent = [];
let messageCounter = 0;
let mongo;
let app;

function addDays(dateOnly, n) {
  return moment.tz(dateOnly, PROPERTY_TIMEZONE).add(n, 'days').format('YYYY-MM-DD');
}

/** 17:00 Sofia three days before, and 09:00 Sofia the day before, the check-in day. */
function nominalT3(checkInDay) {
  return moment.tz(`${addDays(checkInDay, -3)} 17:00`, 'YYYY-MM-DD HH:mm', PROPERTY_TIMEZONE).toDate();
}
function nominalAccess(checkInDay) {
  return moment.tz(`${addDays(checkInDay, -1)} 09:00`, 'YYYY-MM-DD HH:mm', PROPERTY_TIMEZONE).toDate();
}

/** First day >= offset ahead inside the Valley winter window (Dec-Mar). */
function winterDay(offsetDays) {
  const d = moment.tz(PROPERTY_TIMEZONE).add(offsetDays, 'days');
  if ([11, 0, 1].includes(d.month())) return d.format('YYYY-MM-DD');
  return `${d.month() >= 2 ? d.year() + 1 : d.year()}-01-05`;
}

async function luxCabin() {
  return Cabin.create({
    name: 'Lux Cabin', description: 'd', location: 'The Valley', capacity: 2, minGuests: 1, pricePerNight: 100,
    minNights: 1, imageUrl: 'https://example.com/l.jpg', propertyKind: 'valley', slug: 'lux-cabin',
    arrivalGuideUrl: '/guides/the-valley', arrivalWindowDefault: 'From 15:00.',
    meetingPoint: { label: 'Chereshovo parking', googleMapsUrl: 'https://maps.google.com/?q=41.9,23.7' }
  });
}

async function makeBooking(cabin, checkInDay, nights = 2) {
  return Booking.create({
    cabinId: cabin._id, status: 'confirmed', totalPrice: 300, adults: 2, children: 0, stripePaidAmountCents: 30000,
    guestInfo: { firstName: 'Ada', lastName: 'Guest', email: 'ada@example.test', phone: '+359811111111' },
    checkIn: moment.tz(`${checkInDay} 15:00`, 'YYYY-MM-DD HH:mm', PROPERTY_TIMEZONE).toDate(),
    checkOut: moment.tz(`${addDays(checkInDay, nights)} 11:00`, 'YYYY-MM-DD HH:mm', PROPERTY_TIMEZONE).toDate()
  });
}

/** Worker sweep at a given clock: claim and dispatch every due job of the booking. */
async function sweep(bookingId, at) {
  const due = await ScheduledMessageJob.find({ bookingId, status: 'scheduled', scheduledFor: { $lte: at } }).lean();
  const results = [];
  for (const job of due) {
    const claimed = await ScheduledMessageJob.findOneAndUpdate(
      { _id: job._id, status: 'scheduled' },
      { $set: { status: 'claimed', claimedAt: at, claimedBy: 'test-worker' } },
      { new: true }
    ).lean();
    if (claimed) results.push(await processArrivalAutomationJob(claimed, { now: at }));
  }
  return results;
}

/** The arrival automation runs fire-and-forget after the date edit: wait for it. */
async function waitForJobs(bookingId, predicate, label) {
  for (let i = 0; i < 100; i += 1) {
    const jobs = await ScheduledMessageJob.find({ bookingId, status: 'scheduled' }).lean();
    if (predicate(jobs)) return jobs;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const all = await ScheduledMessageJob.find({ bookingId }).lean();
  throw new Error(`timed out waiting for ${label}: ${JSON.stringify(all.map((j) => [j.ruleKey, j.status, j.payloadSnapshot?.purpose, j.scheduledFor, j.cancelReason]))}`);
}

async function guestMovesAndOpsAccepts(booking, newCheckInDay) {
  const issued = await issueAccessToken({ booking });
  const asked = await request(app)
    .post(`/api/public/reservation-credit-request/${issued.rawToken}/date-change`)
    .send({ checkIn: newCheckInDay });
  assert.equal(asked.status, 200, JSON.stringify(asked.body));
  const req = await ReservationCreditRequest.findOne({ bookingId: booking._id, status: 'pending' }).lean();
  const before = sent.length;
  const accepted = await request(app).post(`/api/ops/reservations/credit-requests/${req._id}/approve`);
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  // Exactly one guest decision email; it is not an arrival email.
  assert.equal(sent.length, before + 1);
  assert.equal(sent.pop().subject, 'Your new dates at The Valley are confirmed');
}

test.before(async () => {
  for (const k of Object.keys(FLAGS)) saved[k] = process.env[k];
  Object.assign(process.env, FLAGS);
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(mongo.getUri());
  await Promise.all([Booking.syncIndexes(), ScheduledMessageJob.syncIndexes(), MessageDispatch.syncIndexes(),
    ReservationCreditRequest.syncIndexes(), ReservationCreditAccessToken.syncIndexes()]);
  emailService.sendEmail = async (options) => {
    sent.push(options);
    messageCounter += 1;
    return { success: true, method: 'sent', messageId: `<m${messageCounter}@test>` };
  };
  opsPush.__setSendOpsPushSafelyForTesting(async () => ({ ok: true }));
  app = express();
  app.use(express.json());
  app.use('/api/public', require('../routes/publicReservationCreditRequestRoutes'));
  app.use('/api/ops/reservations', (req, _res, next) => { req.user = ADMIN; next(); },
    require('../routes/ops/modules/reservationsRoutes'));
});

test.after(async () => {
  opsPush.__resetSendOpsPushSafelyForTesting();
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  await mongoose.disconnect();
  await mongo.stop();
});

test.beforeEach(async () => {
  sent.length = 0;
  await Promise.all([Cabin.deleteMany({}), Booking.deleteMany({}), ScheduledMessageJob.deleteMany({}),
    MessageDispatch.deleteMany({}), ManualReviewItem.deleteMany({}), ReservationCreditRequest.deleteMany({}),
    ReservationCreditAccessToken.deleteMany({})]);
});

test('accepted date change weeks ahead: one T-3 and one access email for the NEW dates, each once, nothing for the old dates', async () => {
  const cabin = await luxCabin();
  const oldDay = winterDay(10);
  const newDay = addDays(oldDay, 21);
  const booking = await makeBooking(cabin, oldDay);

  // Old itinerary: the real handoff schedules both streams; both are SENT for the old dates.
  await scheduleArrivalForConfirmedBooking({ bookingId: booking._id, source: 'test' });
  await sweep(booking._id, nominalT3(oldDay));
  await sweep(booking._id, nominalAccess(oldDay));
  const oldDate = formatSofiaDisplayDate(booking.checkIn, 'en-GB');
  assert.equal(sent.length, 2, 'T-3 and access were sent for the old dates');
  assert.ok(sent.every((m) => m.text.includes(oldDate)));
  assert.match(sent[1].text, /0707/);
  sent.length = 0;

  await guestMovesAndOpsAccepts(booking, newDay);
  const moved = await Booking.findById(booking._id).lean();
  assert.equal(formatSofiaDateOnly(moved.checkIn), newDay);

  const jobs = await waitForJobs(booking._id, (list) =>
    list.some((j) => j.ruleKey === T3_RULE) && list.some((j) => j.ruleKey === ACCESS_RULE), 'T-3 and access corrections');
  const t3 = jobs.filter((j) => j.ruleKey === T3_RULE);
  const access = jobs.filter((j) => j.ruleKey === ACCESS_RULE);
  assert.equal(t3.length, 1);
  assert.equal(access.length, 1);
  assert.equal(t3[0].payloadSnapshot.purpose, 'correction');
  assert.equal(access[0].payloadSnapshot.purpose, 'correction');
  // 17:00 Sofia, 3 days before the NEW check-in; access 09:00 Sofia the day before.
  assert.equal(t3[0].scheduledFor.toISOString(), nominalT3(newDay).toISOString());
  assert.equal(moment.tz(t3[0].scheduledFor, PROPERTY_TIMEZONE).format('YYYY-MM-DD HH:mm'), `${addDays(newDay, -3)} 17:00`);
  assert.equal(access[0].scheduledFor.toISOString(), nominalAccess(newDay).toISOString());
  // No old-itinerary job is still active.
  assert.equal(await ScheduledMessageJob.countDocuments({ bookingId: booking._id, status: { $in: ['scheduled', 'claimed'] } }), 2);

  // Not sent immediately: a sweep now (and a day later) sends nothing.
  assert.deepEqual(await sweep(booking._id, new Date(Date.now() + 60 * 60 * 1000)), []);
  assert.deepEqual(await sweep(booking._id, new Date(Date.now() + 24 * 60 * 60 * 1000)), []);
  assert.equal(sent.length, 0);

  // At the new T-3 time: exactly one arrival email, new dates; a second sweep sends nothing.
  await sweep(booking._id, nominalT3(newDay));
  await sweep(booking._id, nominalT3(newDay));
  const newDate = formatSofiaDisplayDate(moved.checkIn, 'en-GB');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].subject, 'Your winter stay at The Valley: how to prepare');
  assert.ok(sent[0].text.includes(`Arrive from 15:00 on ${newDate}.`));
  assert.ok(!sent[0].text.includes(oldDate));

  // At the new access time: exactly one access email with the code for the new dates.
  await sweep(booking._id, nominalAccess(newDay));
  await sweep(booking._id, nominalAccess(newDay));
  assert.equal(sent.length, 2);
  assert.match(sent[1].text, /0707/);
  assert.ok(sent[1].text.includes(newDate));
  assert.ok(!sent[1].text.includes(oldDate));

  // Nothing else is ever sent for this booking.
  await sweep(booking._id, moment.tz(`${newDay} 11:00`, 'YYYY-MM-DD HH:mm', PROPERTY_TIMEZONE).toDate());
  assert.equal(sent.length, 2);
  assert.equal(await ScheduledMessageJob.countDocuments({ bookingId: booking._id, status: { $in: ['scheduled', 'claimed'] } }), 0);
  const corrections = await MessageDispatch.find({ bookingId: booking._id, status: 'accepted' }).lean();
  assert.equal(corrections.length, 4, 'old T-3 + old access + new T-3 correction + new access correction');
});

test('access email not yet sent for the old dates is moved to the new dates (sent once)', async () => {
  const cabin = await luxCabin();
  const oldDay = winterDay(12);
  const newDay = addDays(oldDay, 14);
  const booking = await makeBooking(cabin, oldDay);
  await scheduleArrivalForConfirmedBooking({ bookingId: booking._id, source: 'test' });
  await sweep(booking._id, nominalT3(oldDay));
  assert.equal(sent.length, 1);
  sent.length = 0;
  await guestMovesAndOpsAccepts(booking, newDay);
  const jobs = await waitForJobs(booking._id, (list) =>
    list.some((j) => j.ruleKey === T3_RULE) && list.some((j) => j.ruleKey === ACCESS_RULE), 'jobs');
  const access = jobs.find((j) => j.ruleKey === ACCESS_RULE);
  assert.equal(access.payloadSnapshot.purpose, 'initial');
  assert.equal(access.scheduledFor.toISOString(), nominalAccess(newDay).toISOString());
  // The old access time passes: nothing is sent.
  await sweep(booking._id, nominalAccess(oldDay));
  assert.equal(sent.length, 0);
  await sweep(booking._id, nominalT3(newDay));
  await sweep(booking._id, nominalAccess(newDay));
  await sweep(booking._id, nominalAccess(newDay));
  assert.equal(sent.length, 2);
  assert.match(sent[1].text, /0707/);
});

test('new check-in less than 3 days away: the guest still gets the information once, soon', async () => {
  const cabin = await luxCabin();
  const oldDay = addDays(formatSofiaDateOnly(new Date()), 30);
  const newDay = addDays(formatSofiaDateOnly(new Date()), 2);
  const booking = await makeBooking(cabin, oldDay);
  await scheduleArrivalForConfirmedBooking({ bookingId: booking._id, source: 'test' });
  await sweep(booking._id, nominalT3(oldDay));
  assert.equal(sent.length, 1);
  sent.length = 0;

  const before = Date.now();
  await guestMovesAndOpsAccepts(booking, newDay);
  const jobs = await waitForJobs(booking._id, (list) => list.some((j) => j.ruleKey === T3_RULE), 'late correction');
  const t3 = jobs.find((j) => j.ruleKey === T3_RULE);
  // Nominal T-3 has passed: correction after the 15-minute coalesce window, before the check-in cutoff.
  assert.ok(t3.scheduledFor.getTime() >= before + 14 * 60 * 1000);
  assert.ok(t3.scheduledFor.getTime() <= Date.now() + 16 * 60 * 1000);
  const soon = new Date(t3.scheduledFor.getTime() + 60 * 1000);
  await sweep(booking._id, soon);
  await sweep(booking._id, soon);
  assert.equal(sent.length, 1, `information sent once: ${JSON.stringify(sent.map((m) => m.subject))}`);
  assert.ok(sent[0].text.includes(formatSofiaDisplayDate((await Booking.findById(booking._id)).checkIn, 'en-GB')));
  // The access email for the new dates follows at its own time.
  const access = await ScheduledMessageJob.findOne({ bookingId: booking._id, ruleKey: ACCESS_RULE, status: 'scheduled' }).lean();
  assert.ok(access, 'access job scheduled for the new dates');
  await sweep(booking._id, access.scheduledFor);
  assert.equal(sent.length, 2);
  assert.match(sent[1].text, /0707/);
});
