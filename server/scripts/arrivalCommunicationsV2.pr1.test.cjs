'use strict';

/**
 * Arrival Communications V2 — PR1 + Phase 2B remediation contract tests.
 * No real guest email delivery. Uses mongodb-memory-server + mocked emailService.sendEmail.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const Booking = require('../models/Booking');
const Cabin = require('../models/Cabin');
const CabinType = require('../models/CabinType');
const Unit = require('../models/Unit');
const MessageDispatch = require('../models/MessageDispatch');
const ManualReviewItem = require('../models/ManualReviewItem');

const { isArrivalEmailV2Enabled, ENV_ARRIVAL_EMAIL_V2 } = require('../services/messaging/arrival/arrivalFeatureFlags');
const {
  GUEST_CHECK_OUT_BY,
  GUEST_CHECK_IN_FROM,
  VALLEY,
  CABIN,
  valleyTransferOfferLine,
  resolveGuestCheckoutDisplay
} = require('../services/messaging/arrival/arrivalPropertyFacts');
const {
  buildInitialArrivalIdempotencyKey,
  buildResendArrivalIdempotencyKey
} = require('../services/messaging/arrival/arrivalDispatchIdentity');
const { CHECK_OUT_TIME } = require('../utils/dateTime');

let mongoServer;
let sendEmailCalls = [];
let sendEmailImpl = null;

function withFlag(value, fn) {
  const prev = process.env[ENV_ARRIVAL_EMAIL_V2];
  if (value == null) delete process.env[ENV_ARRIVAL_EMAIL_V2];
  else process.env[ENV_ARRIVAL_EMAIL_V2] = value;
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      if (prev === undefined) delete process.env[ENV_ARRIVAL_EMAIL_V2];
      else process.env[ENV_ARRIVAL_EMAIL_V2] = prev;
    });
}

function futureStay(checkInDays = 10, nights = 2) {
  const checkIn = new Date(Date.now() + checkInDays * 24 * 3600 * 1000);
  const checkOut = new Date(checkIn.getTime() + nights * 24 * 3600 * 1000);
  return { checkIn, checkOut };
}

async function insertCabin(overrides = {}) {
  const _id = new mongoose.Types.ObjectId();
  await Cabin.collection.insertOne({
    _id,
    propertyKind: 'cabin',
    name: 'The Cabin',
    location: 'Bachevo',
    slug: 'the-cabin',
    meetingPoint: {
      label: 'Park and walk',
      googleMapsUrl: CABIN.parkAndWalkNavigateUrl
    },
    arrivalGuideUrl: '/guides/the-cabin',
    ...overrides
  });
  return _id;
}

async function insertValleyCabin({ name, slug, propertyKind = 'valley' } = {}) {
  const _id = new mongoose.Types.ObjectId();
  await Cabin.collection.insertOne({
    _id,
    propertyKind,
    name,
    slug,
    location: 'The Valley',
    meetingPoint: {
      label: VALLEY.parkingLabel,
      googleMapsUrl: VALLEY.parkingNavigateUrl
    },
    arrivalGuideUrl: '/guides/the-valley'
  });
  return _id;
}

async function insertAFrameType() {
  const _id = new mongoose.Types.ObjectId();
  await CabinType.collection.insertOne({
    _id,
    propertyKind: 'valley',
    name: 'A-Frame',
    slug: 'a-frame',
    arrivalGuideUrl: '/guides/the-valley'
  });
  return _id;
}

async function insertUnit({ cabinTypeId, displayName, unitNumber }) {
  const _id = new mongoose.Types.ObjectId();
  await Unit.collection.insertOne({
    _id,
    cabinTypeId,
    displayName,
    unitNumber,
    status: 'active'
  });
  return _id;
}

async function insertBooking({
  cabinId = null,
  cabinTypeId = null,
  unitId = null,
  craft = undefined,
  guestInfo = undefined,
  overrides = {}
} = {}) {
  const _id = new mongoose.Types.ObjectId();
  const { checkIn, checkOut } = futureStay();
  const {
    craft: craftFromOverrides,
    guestInfo: guestFromOverrides,
    ...rest
  } = overrides;
  await Booking.collection.insertOne({
    _id,
    cabinId,
    cabinTypeId,
    unitId,
    status: 'confirmed',
    paymentStatus: 'paid',
    checkIn,
    checkOut,
    totalPrice: 200,
    guestInfo: {
      firstName: 'Ada',
      lastName: 'Lovelace',
      email: 'ada.arrival.v2.test@example.com',
      phone: '+359888000111',
      ...(guestFromOverrides || {}),
      ...(guestInfo || {})
    },
    craft: craft || craftFromOverrides || undefined,
    ...rest
  });
  return Booking.findById(_id).lean();
}

async function ensureArrivalDispatchIndexes() {
  // dropDatabase() removes collections AND indexes. Mongoose autoIndex is not
  // reliably on in this suite, so unique idempotencyKey must be re-applied or
  // concurrent-send tests falsely allow duplicate SMTP.
  await MessageDispatch.syncIndexes();
  const idx = await MessageDispatch.collection.indexes();
  const uniqueIdem = idx.find((i) => i.unique && i.key && i.key.idempotencyKey === 1);
  if (!uniqueIdem) {
    throw new Error('MessageDispatch unique idempotencyKey index missing after syncIndexes');
  }
}

test.before(async () => {
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri(), { serverSelectionTimeoutMS: 10000 });
  await ensureArrivalDispatchIndexes();

  const emailService = require('../services/emailService');
  const originalSend = emailService.sendEmail.bind(emailService);
  emailService.sendEmail = async (opts) => {
    sendEmailCalls.push(opts);
    if (typeof sendEmailImpl === 'function') return sendEmailImpl(opts);
    return { success: true, method: 'sent', messageId: `mock_${sendEmailCalls.length}` };
  };
  emailService.__arrivalV2OriginalSend = originalSend;
});

test.after(async () => {
  const emailService = require('../services/emailService');
  if (emailService.__arrivalV2OriginalSend) {
    emailService.sendEmail = emailService.__arrivalV2OriginalSend;
  }
  await mongoose.disconnect();
  if (mongoServer) await mongoServer.stop();
});

test.beforeEach(async () => {
  sendEmailCalls = [];
  sendEmailImpl = null;
  await mongoose.connection.dropDatabase();
  await ensureArrivalDispatchIndexes();
});

test('ARRIVAL_EMAIL_V2 defaults OFF and enables only on exact "1"', () => {
  delete process.env[ENV_ARRIVAL_EMAIL_V2];
  assert.equal(isArrivalEmailV2Enabled(), false);
  assert.equal(isArrivalEmailV2Enabled({ [ENV_ARRIVAL_EMAIL_V2]: '1' }), true);
  assert.equal(isArrivalEmailV2Enabled({ [ENV_ARRIVAL_EMAIL_V2]: 'true' }), false);
  assert.equal(isArrivalEmailV2Enabled({ [ENV_ARRIVAL_EMAIL_V2]: '0' }), false);
});

test('standard guest checkout is 11:00 and matches CHECK_OUT_TIME', () => {
  assert.equal(CHECK_OUT_TIME, '11:00');
  assert.equal(GUEST_CHECK_OUT_BY, '11:00');
  assert.equal(GUEST_CHECK_IN_FROM, '15:00');
  const standard = resolveGuestCheckoutDisplay({});
  assert.equal(standard.time, '11:00');
  assert.equal(standard.source, 'standard');
  assert.equal(standard.isLateCheckout, false);
});

test('approved late checkout override is honored only when explicitly approved', () => {
  const ignoredFreeText = resolveGuestCheckoutDisplay({
    specialRequests: 'Please late checkout at 12:00'
  });
  assert.equal(ignoredFreeText.time, '11:00');

  const unapprovedExtras = resolveGuestCheckoutDisplay({
    craft: { extras: { approvedLateCheckoutBy: '12:00' } }
  });
  assert.equal(unapprovedExtras.time, '11:00');

  const approved = resolveGuestCheckoutDisplay({
    craft: { extras: { lateCheckoutApproved: true, approvedLateCheckoutBy: '12:00' } }
  });
  assert.equal(approved.time, '12:00');
  assert.equal(approved.source, 'approved_late_checkout');
  assert.equal(approved.isLateCheckout, true);
});

test('Valley transfer line uses EUR and Anife phone', () => {
  const line = valleyTransferOfferLine();
  assert.match(line, /EUR 20/);
  assert.match(line, /EUR 30/);
  assert.match(line, /087 954 7051/);
});

test('Cabin Navigate destination is Park and walk, never building pin', () => {
  assert.match(CABIN.parkAndWalkNavigateUrl, /41\.93357665629961/);
  assert.doesNotMatch(CABIN.parkAndWalkNavigateUrl, /41\.930873/);
});

test('idempotency keys: booking-scoped initial + operationId resend', () => {
  const bookingId = '507f1f77bcf86cd799439011';
  assert.equal(buildInitialArrivalIdempotencyKey(bookingId), `arrival_v2:email:${bookingId}:initial`);
  assert.equal(
    buildResendArrivalIdempotencyKey(bookingId, 'ops_arrival_resend_abc-def'),
    `arrival_v2:email:${bookingId}:resend:ops_arrival_resend_abc-def`
  );
});

test('Valley / Cabin / unit facilities compose with standard 11:00 checkout', async () => {
  const { composeArrivalGuestEmail } = require('../services/messaging/arrival/arrivalEmailComposer');

  const luxId = await insertValleyCabin({ name: 'Lux Cabin', slug: 'lux-cabin' });
  const luxBooking = await insertBooking({ cabinId: luxId });
  const lux = await composeArrivalGuestEmail({ booking: luxBooking, purpose: 'confirmation' });
  assert.equal(lux.ok, true);
  assert.match(lux.text, /Checkout: by 11:00/);
  assert.match(lux.text, /pet-free/i);
  assert.doesNotMatch(lux.text, /12:00/);
  assert.doesNotMatch(lux.text, /three days/i);
  assert.doesNotMatch(lux.text, /automatic reminder/i);

  const stoneId = await insertValleyCabin({ name: 'Stone House', slug: 'stone-house' });
  const stone = await composeArrivalGuestEmail({
    booking: await insertBooking({ cabinId: stoneId }),
    purpose: 'arrival'
  });
  assert.match(stone.text, /Starlink/i);
  assert.match(stone.text, /11:00/);

  const cabinId = await insertCabin();
  const cabin = await composeArrivalGuestEmail({
    booking: await insertBooking({ cabinId }),
    purpose: 'arrival'
  });
  assert.match(cabin.html, /Park and walk/);
  assert.match(cabin.html, /earth\.google\.com/);
  assert.doesNotMatch(cabin.html, /destination=41\.93087/);
  assert.match(cabin.text, /Checkout by 11:00/);

  const cabinTypeId = await insertAFrameType();
  const unitId = await insertUnit({ cabinTypeId, displayName: 'A-Frame 2', unitNumber: '2' });
  const aframe = await composeArrivalGuestEmail({
    booking: await insertBooking({ cabinTypeId, unitId }),
    purpose: 'arrival'
  });
  assert.equal(aframe.propertyName, 'A-Frame 2');
  assert.match(aframe.text, /shared Stone House/i);
});


test('winter preparation window: Valley stays with a Sofia night from 1 December to 31 March', () => {
  const { requiresValleyWinterPreparation } = require('../services/messaging/arrival/valleyWinterPreparation');
  const stay = (start, end) => ({ checkIn: new Date(start), checkOut: new Date(end) });
  // 22:00 UTC on Nov 30 is Dec 1 in Sofia; checkout day is exclusive.
  assert.equal(requiresValleyWinterPreparation(stay('2026-11-29T22:00:00Z', '2026-11-30T22:00:00Z')), false);
  assert.equal(requiresValleyWinterPreparation(stay('2026-11-29T22:00:00Z', '2026-12-01T22:00:00Z')), true);
  assert.equal(requiresValleyWinterPreparation(stay('2027-03-30T21:00:00Z', '2027-03-31T21:00:00Z')), true);
  assert.equal(requiresValleyWinterPreparation(stay('2027-03-31T21:00:00Z', '2027-04-02T21:00:00Z')), false);
  assert.equal(requiresValleyWinterPreparation(stay('2027-12-05T00:00:00Z', '2027-12-07T00:00:00Z')), true);
  assert.equal(requiresValleyWinterPreparation({}), false);
});

const WINTER = { checkIn: new Date('2027-01-15T00:00:00Z'), checkOut: new Date('2027-01-17T00:00:00Z') };
const SUMMER = { checkIn: new Date('2027-07-15T00:00:00Z'), checkOut: new Date('2027-07-17T00:00:00Z') };
const WINTER_EN = [
  'Winter at The Valley is quiet, white and properly off-grid. A little preparation makes it a great stay.',
  'In the cold months we switch off the water to protect the pipes, so there is no running water or regular shower. You will have composting toilets and a portable camping shower, with water you warm on the stove.',
  'Please bring drinking water for your whole stay, warm layers, winter shoes with good grip, a headlamp and a power bank. Solar power is limited, and the last 2.5 km can be snowy or icy.',
  'Would you prefer other dates? Message us on WhatsApp before you travel: https://wa.me/359876342540'
];
const WINTER_BG = [
  'Зимата в The Valley е тиха, бяла и истински офгрид. С малко подготовка престоят ще бъде чудесен.',
  'През студените месеци спираме водата, за да предпазим тръбите, затова няма течаща вода и обичаен душ. Има компостни тоалетни и преносим къмпинг душ с вода, която затопляте на печката.',
  'Моля, носете питейна вода за целия престой, топли дрехи, зимни обувки с добро сцепление, челник и външна батерия. Слънчевата енергия е ограничена, а последните 2,5 км може да са заснежени или заледени.',
  'Предпочитате други дати? Пишете ни в WhatsApp, преди да тръгнете: https://wa.me/359876342540'
];

function assertWinterBlockBeforeRoute(text, lines) {
  const checkout = text.indexOf('Checkout by');
  const route = text.indexOf('\n\nROUTE\n\n');
  assert.ok(checkout >= 0 && route > checkout, 'checkout line then route');
  const block = text.slice(text.indexOf('\n\n', checkout) + 2, route);
  assert.equal(block.split('\n\n').slice(0, lines.length).join('\n\n'), lines.join('\n\n'));
}

test('winter Valley T-3: approved EN text before route, no hot shower promise, one language', async () => {
  const { composeArrivalGuestEmail } = require('../services/messaging/arrival/arrivalEmailComposer');
  const cabinTypeId = await insertAFrameType();
  const unitId = await insertUnit({ cabinTypeId, displayName: 'A-Frame 2', unitNumber: '2' });
  for (const legalAcceptance of [undefined, { locale: 'en' }, { locale: 'en-GB' }, { locale: '' }]) {
    const booking = await insertBooking({ cabinTypeId, unitId, overrides: { ...WINTER, legalAcceptance } });
    const message = await composeArrivalGuestEmail({ booking, purpose: 'arrival' });
    assert.equal(message.ok, true);
    assert.equal(message.subject, 'Your winter stay at The Valley: how to prepare');
    assert.equal(message.templateVersion, 2);
    assert.equal(message.winterPreparationVersion, 2);
    assert.equal(message.winterPreparationLocale, 'en');
    assertWinterBlockBeforeRoute(message.text, WINTER_EN);
    assert.match(message.text, /Winter guide: https:\/\/driftdwells\.com\/guides\/valley-winter\n\nROUTE/);
    assert.doesNotMatch(message.text, /[\u0400-\u04ff]/);
    assert.doesNotMatch(message.text, /hot shower/i);
    assert.doesNotMatch(message.text, /toilets, and hot showers/i);
    assert.match(message.text, /The kitchen is in the shared Stone House\./);
    assert.match(message.html, /<a href="https:\/\/wa\.me\/359876342540">https:\/\/wa\.me\/359876342540<\/a>/);
    assert.match(message.html, /<a href="https:\/\/driftdwells\.com\/guides\/valley-winter">/);
    assert.doesNotMatch(message.html, /<p lang="bg"/);
  }
  for (const [name, slug, forbidden] of [['Lux Cabin', 'lux-cabin', /private bathroom/], ['Stone House', 'stone-house', /hot shower/i]]) {
    const booking = await insertBooking({ cabinId: await insertValleyCabin({ name, slug }), overrides: WINTER });
    const message = await composeArrivalGuestEmail({ booking, purpose: 'arrival' });
    assertWinterBlockBeforeRoute(message.text, WINTER_EN);
    assert.doesNotMatch(message.text, forbidden);
    assert.doesNotMatch(message.text, /hot shower/i);
  }
});

test('winter Valley T-3 in Bulgarian when legalAcceptance.locale starts with "bg"', async () => {
  const { composeArrivalGuestEmail } = require('../services/messaging/arrival/arrivalEmailComposer');
  for (const locale of ['bg', 'bg-BG', 'BG']) {
    const booking = await insertBooking({
      cabinId: await insertValleyCabin({ name: 'Stone House', slug: `stone-house-${locale}` }),
      overrides: { ...WINTER, legalAcceptance: { locale } }
    });
    const message = await composeArrivalGuestEmail({ booking, purpose: 'arrival' });
    assert.equal(message.subject, 'Вашият зимен престой в The Valley: как да се подготвите');
    assert.equal(message.winterPreparationLocale, 'bg');
    assertWinterBlockBeforeRoute(message.text, WINTER_BG);
    assert.match(message.text, /Зимен наръчник: https:\/\/driftdwells\.com\/bg\/guides\/valley-winter\n\nROUTE/);
    for (const line of WINTER_EN) assert.ok(!message.text.includes(line.slice(0, 40)), 'no English winter copy');
    assert.match(message.html, /<p lang="bg"[^>]*>Зимата в The Valley/);
    assert.match(message.html, /<p lang="bg"[^>]*>Предпочитате други дати\? Пишете ни в WhatsApp, преди да тръгнете: <a href="https:\/\/wa\.me\/359876342540">/);
  }
});

test('winter notice is T-3 only: confirmation, access, summer and Cabin keep master content', async () => {
  const { composeArrivalGuestEmail, composeAccessGuestEmail } = require('../services/messaging/arrival/arrivalEmailComposer');
  const cabinTypeId = await insertAFrameType();
  const unitId = await insertUnit({ cabinTypeId, displayName: 'A-Frame 2', unitNumber: '2' });
  const noWinter = (message) => {
    assert.equal(message.ok, true);
    assert.equal(message.templateVersion, 1);
    assert.equal(message.winterPreparationVersion, null);
    assert.doesNotMatch(message.subject, /winter/i);
    assert.doesNotMatch(message.text, /Winter at The Valley|valley-winter|wa\.me|[\u0400-\u04ff]/);
  };
  const winterConfirmation = await composeArrivalGuestEmail({
    booking: await insertBooking({ cabinTypeId, unitId, overrides: { ...WINTER, legalAcceptance: { locale: 'bg' } } }),
    purpose: 'confirmation'
  });
  // Release B: winter confirmations carry no winter block, but use the winter
  // facility lines (no toilet / hot-shower promise) and template version 2.
  assert.equal(winterConfirmation.ok, true);
  assert.equal(winterConfirmation.templateVersion, 2);
  assert.equal(winterConfirmation.winterPreparationVersion, null);
  assert.doesNotMatch(winterConfirmation.text, /Winter at The Valley|valley-winter|wa\.me|[\u0400-\u04ff]/);
  assert.doesNotMatch(winterConfirmation.text, /hot shower/i);
  assert.match(winterConfirmation.text, /The kitchen is in the shared Stone House\./);

  const summer = await composeArrivalGuestEmail({
    booking: await insertBooking({ cabinTypeId, unitId, overrides: SUMMER }),
    purpose: 'arrival'
  });
  noWinter(summer);
  assert.match(summer.subject, /^Your arrival to The Valley — /);
  assert.match(summer.text, /Kitchen, toilets, and hot showers are in the shared Stone House\./);

  const cabin = await composeArrivalGuestEmail({
    booking: await insertBooking({ cabinId: await insertCabin(), overrides: { ...WINTER, legalAcceptance: { locale: 'bg' } } }),
    purpose: 'arrival'
  });
  noWinter(cabin);
  assert.match(cabin.subject, /^Your arrival to The Cabin — /);

  const access = await composeAccessGuestEmail({
    booking: await insertBooking({ cabinTypeId, unitId, overrides: WINTER })
  });
  if (access.ok) {
    assert.equal(access.templateVersion, 1);
    assert.doesNotMatch(access.text, /Winter at The Valley|valley-winter/);
  }
});

test('winter group parent: one English notice; no duplicate SMTP for group or individual, even across template versions', async () => {
  await withFlag('1', async () => {
    const { sendArrivalEmailV2, sendGroupArrivalEmailV2 } = require('../services/messaging/arrival/arrivalEmailSendService');
    const booking = await insertBooking({
      cabinId: await insertValleyCabin({ name: 'Stone House', slug: 'stone-house' }),
      overrides: { ...WINTER, legalAcceptance: { locale: 'bg-BG' } }
    });
    const group = {
      _id: new mongoose.Types.ObjectId(), status: 'confirmed', locationKey: 'valley',
      adults: 6, children: 0, guestInfo: { firstName: 'Group', email: 'winter.group@example.com' }, ...WINTER
    };
    const individual = await sendArrivalEmailV2({ booking, kind: 'send' });
    assert.equal(individual.ok, true);
    assert.equal((await sendArrivalEmailV2({ booking, kind: 'send' })).duplicate, true);
    const parent = await sendGroupArrivalEmailV2({ locationBooking: group });
    assert.equal(parent.ok, true);
    assert.equal((await sendGroupArrivalEmailV2({ locationBooking: group })).duplicate, true);
    assert.equal(sendEmailCalls.length, 2);
    assert.equal(sendEmailCalls[0].subject, 'Вашият зимен престой в The Valley: как да се подготвите');
    assert.equal(sendEmailCalls[1].subject, 'Your winter stay at The Valley: how to prepare');
    assert.ok(sendEmailCalls[1].text.includes(WINTER_EN[0]));
    assert.ok(sendEmailCalls[1].text.indexOf('has exclusive use of The Valley') < sendEmailCalls[1].text.indexOf(WINTER_EN[0]));
    const rows = await MessageDispatch.find({ status: 'accepted' }).lean();
    assert.equal(rows.length, 2);
    assert.ok(rows.every((row) => row.templateVersion === 2 && row.details.winterPreparationVersion === 2));
    const parentRow = rows.find((row) => row.details.groupArrival);
    assert.equal(String(parentRow.details.locationBookingId), String(group._id));
    assert.equal(parentRow.bookingId, null);

    // An initial accepted by the old release (template 1, no winter notice) is
    // still the same booking-scoped initial: the new release never re-sends it.
    const old = await insertBooking({
      cabinId: await insertValleyCabin({ name: 'Lux Cabin', slug: 'lux-cabin' }),
      overrides: WINTER
    });
    assert.equal((await sendArrivalEmailV2({ booking: old, kind: 'send' })).ok, true);
    await MessageDispatch.updateOne(
      { idempotencyKey: buildInitialArrivalIdempotencyKey(old._id) },
      { $set: { templateVersion: 1 }, $unset: { 'details.winterPreparationVersion': '' } }
    );
    const before = sendEmailCalls.length;
    assert.equal((await sendArrivalEmailV2({ booking: old, kind: 'send' })).duplicate, true);
    assert.equal(sendEmailCalls.length, before);
  });
});

test('explicit approved late checkout appears only for that booking', async () => {
  const { composeArrivalGuestEmail } = require('../services/messaging/arrival/arrivalEmailComposer');
  const cabinId = await insertCabin();
  const booking = await insertBooking({
    cabinId,
    craft: { extras: { lateCheckoutApproved: true, approvedLateCheckoutBy: '12:00' } }
  });
  const composed = await composeArrivalGuestEmail({ booking, purpose: 'confirmation' });
  assert.equal(composed.ok, true);
  assert.equal(composed.checkoutTime, '12:00');
  assert.match(composed.text, /Checkout: by 12:00/);
  assert.doesNotMatch(composed.text, /EUR \d+.*late checkout/i);
});

test('definitive pre-provider failure is recoverable on same initial key', async () => {
  await withFlag('1', async () => {
    const { sendArrivalEmailV2 } = require('../services/messaging/arrival/arrivalEmailSendService');
    const cabinId = await insertCabin();
    const booking = await insertBooking({ cabinId });

    sendEmailImpl = async () => ({ success: true, method: 'logged', messageId: 'log_1' });
    const first = await sendArrivalEmailV2({ booking, kind: 'send' });
    assert.equal(first.ok, false);
    assert.equal(first.retriable, true);
    assert.equal(first.uncertain, false);

    const row = await MessageDispatch.findById(first.dispatchId).lean();
    assert.equal(row.status, 'failed');
    assert.equal(row.details.retriable, true);
    assert.equal(row.details.phase, 'pre_provider_failed');

    sendEmailImpl = async () => ({ success: true, method: 'sent', messageId: 'msg_recovered' });
    const second = await sendArrivalEmailV2({ booking, kind: 'send' });
    assert.equal(second.ok, true);
    assert.equal(second.status, 'accepted');
    assert.equal(second.duplicate, false);
    assert.equal(String(second.dispatchId), String(first.dispatchId));
    assert.equal(second.providerMessageId, 'msg_recovered');

    const rows = await MessageDispatch.find({
      idempotencyKey: buildInitialArrivalIdempotencyKey(booking._id)
    }).lean();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, 'accepted');
  });
});

test('ambiguous provider throw remains non-retriable on same key', async () => {
  await withFlag('1', async () => {
    const { sendArrivalEmailV2 } = require('../services/messaging/arrival/arrivalEmailSendService');
    const cabinId = await insertCabin();
    const booking = await insertBooking({ cabinId });

    sendEmailImpl = async () => {
      throw new Error('SMTP socket hang up');
    };
    const first = await sendArrivalEmailV2({ booking, kind: 'send' });
    assert.equal(first.ok, false);
    assert.equal(first.uncertain, true);

    const smtpBefore = sendEmailCalls.length;
    const second = await sendArrivalEmailV2({ booking, kind: 'send' });
    assert.equal(second.ok, false);
    assert.equal(second.uncertain, true);
    assert.equal(sendEmailCalls.length, smtpBefore);
  });
});

test('manual send accepted + durable duplicate; resend needs operationId', async () => {
  await withFlag('1', async () => {
    const { sendArrivalEmailV2 } = require('../services/messaging/arrival/arrivalEmailSendService');
    const cabinId = await insertValleyCabin({ name: 'Lux Cabin', slug: 'lux-cabin' });
    const booking = await insertBooking({ cabinId });

    const first = await sendArrivalEmailV2({ booking, kind: 'send', actor: { id: 'ops1', role: 'admin' } });
    assert.equal(first.ok, true);
    const dup = await sendArrivalEmailV2({ booking, kind: 'send' });
    assert.equal(dup.duplicate, true);
    assert.equal(sendEmailCalls.length, 1);

    await assert.rejects(() => sendArrivalEmailV2({ booking, kind: 'resend' }), /operationId|idempotency/i);
    const op = 'ops_arrival_resend_aaaaaaaa';
    const r1 = await sendArrivalEmailV2({ booking, kind: 'resend', operationId: op });
    assert.equal(r1.ok, true);
    const r2 = await sendArrivalEmailV2({ booking, kind: 'resend', operationId: op });
    assert.equal(r2.duplicate, true);
    assert.equal(sendEmailCalls.length, 2);
  });
});

test('pending dispatch blocks duplicate SMTP', async () => {
  await withFlag('1', async () => {
    const { sendArrivalEmailV2 } = require('../services/messaging/arrival/arrivalEmailSendService');
    const cabinId = await insertCabin();
    const booking = await insertBooking({ cabinId });
    await MessageDispatch.create({
      scheduledMessageJobId: null,
      bookingId: booking._id,
      ruleKey: 'manual_arrival_send',
      templateKey: 'arrival_3d_the_cabin',
      templateVersion: 1,
      channel: 'email',
      recipient: 'ada.arrival.v2.test@example.com',
      lifecycleSource: 'manual_first_send',
      status: 'pending',
      providerName: 'postmark',
      idempotencyKey: buildInitialArrivalIdempotencyKey(booking._id),
      details: { shadow: false, phase: 'sending', arrivalEmailV2: true }
    });
    const blocked = await sendArrivalEmailV2({ booking, kind: 'send' });
    assert.equal(blocked.code, 'dispatch_pending_requires_review');
    assert.equal(sendEmailCalls.length, 0);
  });
});

test('concurrent initial sends: only one SMTP under unique idempotency key', async () => {
  await withFlag('1', async () => {
    const { sendArrivalEmailV2 } = require('../services/messaging/arrival/arrivalEmailSendService');
    const cabinId = await insertCabin();
    const booking = await insertBooking({ cabinId });

    // Prove the unique index is present for this assertion (not a silent flake).
    const idx = await MessageDispatch.collection.indexes();
    assert.ok(
      idx.some((i) => i.unique && i.key && i.key.idempotencyKey === 1),
      'unique idempotencyKey index required for concurrency proof'
    );

    let releaseSend;
    const gate = new Promise((resolve) => {
      releaseSend = resolve;
    });
    let entered = 0;
    sendEmailImpl = async () => {
      entered += 1;
      await gate;
      return { success: true, method: 'sent', messageId: 'concurrent_1' };
    };

    const p1 = sendArrivalEmailV2({ booking, kind: 'send' });
    await new Promise((r) => setTimeout(r, 30));
    const p2 = sendArrivalEmailV2({ booking, kind: 'send' });
    releaseSend();
    const [r1, r2] = await Promise.all([p1, p2]);

    assert.ok([r1, r2].some((r) => r.ok && r.status === 'accepted'));
    assert.ok([r1, r2].some((r) => r.duplicate === true || r.status === 'pending' || r.ok));
    assert.equal(entered, 1);
    const rows = await MessageDispatch.find({
      idempotencyKey: buildInitialArrivalIdempotencyKey(booking._id)
    }).lean();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, 'accepted');
  });
});

test('concurrent stress: 20 parallel initial sends → exactly one SMTP and one row', async () => {
  await withFlag('1', async () => {
    const { sendArrivalEmailV2 } = require('../services/messaging/arrival/arrivalEmailSendService');
    const cabinId = await insertCabin();
    const booking = await insertBooking({ cabinId });

    let entered = 0;
    sendEmailImpl = async () => {
      entered += 1;
      await new Promise((r) => setImmediate(r));
      return {
        success: true,
        method: 'sent',
        messageId: `stress_${entered}_${Date.now()}`
      };
    };

    const results = await Promise.all(
      Array.from({ length: 20 }, () => sendArrivalEmailV2({ booking, kind: 'send' }))
    );
    const accepted = results.filter((r) => r.ok && r.status === 'accepted' && !r.duplicate);
    const refusedOrDup = results.filter(
      (r) => r.duplicate || r.status === 'pending' || (r.ok && r.duplicate)
    );
    assert.equal(entered, 1, `SMTP entered=${entered}`);
    assert.equal(accepted.length, 1);
    assert.ok(refusedOrDup.length + accepted.length === 20 || results.every((r) => r.ok || r.duplicate || r.status === 'pending'));
    const rows = await MessageDispatch.find({
      idempotencyKey: buildInitialArrivalIdempotencyKey(booking._id)
    }).lean();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, 'accepted');
  });
});

test('SMTP claim still single-flight when unique index is absent (defense in depth)', async () => {
  await withFlag('1', async () => {
    const { sendArrivalEmailV2 } = require('../services/messaging/arrival/arrivalEmailSendService');
    const cabinId = await insertCabin();
    const booking = await insertBooking({ cabinId });

    // Reproduce the Phase-7B failure mode: drop indexes so duplicate reserved
    // rows can exist, then race many sends with no stagger. Lowest-_id claim
    // must still allow only one provider call.
    await MessageDispatch.collection.dropIndexes();
    const idx = await MessageDispatch.collection.indexes();
    assert.equal(
      idx.some((i) => i.unique && i.key && i.key.idempotencyKey === 1),
      false
    );

    let entered = 0;
    sendEmailImpl = async () => {
      entered += 1;
      await new Promise((r) => setImmediate(r));
      return { success: true, method: 'sent', messageId: `noindex_${entered}` };
    };

    const results = await Promise.all(
      Array.from({ length: 12 }, () => sendArrivalEmailV2({ booking, kind: 'send' }))
    );
    assert.equal(entered, 1, `entered=${entered} results=${results.map((r) => r.status || r.code).join(',')}`);
    assert.ok(results.some((r) => r.ok && r.status === 'accepted'));
    const rowCount = await MessageDispatch.countDocuments({
      idempotencyKey: buildInitialArrivalIdempotencyKey(booking._id)
    });
    assert.ok(rowCount >= 2, 'expected duplicate reserved rows without unique index');
    // Restore indexes for subsequent tests (must clear duplicate keys first).
    await mongoose.connection.dropDatabase();
    await ensureArrivalDispatchIndexes();
  });
});

test('confirmation prep failure opens MRI and does not claim complete instructions', async () => {
  await withFlag('1', async () => {
    const bookingLifecycleEmailService = require('../services/bookingLifecycleEmailService');
    const cabinId = await insertCabin();
    // Force unresolved property by wiping propertyKind resolution: use cabin without propertyKind
    await Cabin.collection.updateOne({ _id: cabinId }, { $unset: { propertyKind: 1 }, $set: { name: 'Unknown Stay Xyz' } });
    const booking = await insertBooking({ cabinId });

    const preview = await bookingLifecycleEmailService.previewGuestLifecycleEmail({
      booking,
      templateKey: 'booking_confirmed'
    });
    assert.match(preview.html, /full arrival preparation guide could not be attached/i);
    assert.doesNotMatch(preview.html, /a few days before you travel/);
    assert.match(preview.text, /IMPORTANT:/);

    const mri = await ManualReviewItem.findOne({
      category: 'comms_arrival_confirmation_prep_failed',
      entityId: String(booking._id)
    }).lean();
    assert.ok(mri);
    assert.equal(mri.status, 'open');
    assert.equal(mri.severity, 'high');
  });
});

test('ops communicationWriteService: flag-off fails closed; resend without opId rejected', async () => {
  const { sendArrivalInstructions } = require('../services/ops/domain/communicationWriteService');
  const cabinId = await insertCabin();
  const booking = await insertBooking({ cabinId });
  const ctx = { user: { id: 'admin1', role: 'admin' }, req: { headers: {}, body: {} }, route: 'test' };

  await withFlag(undefined, async () => {
    await assert.rejects(
      () => sendArrivalInstructions({ bookingId: booking._id, kind: 'send', ctx }),
      (err) => /disabled|not available/i.test(String(err.message || err))
    );
  });

  await withFlag('1', async () => {
    await assert.rejects(
      () => sendArrivalInstructions({ bookingId: booking._id, kind: 'resend', ctx }),
      (err) => /operationId/i.test(String(err.message || err))
    );
  });
});

test('print checklist Navigate uses Park and walk coords', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const printHtml = fs.readFileSync(
    path.join(__dirname, '../../client/public/guides/the-cabin/arrival-pack-print.html'),
    'utf8'
  );
  assert.match(printHtml, /Park and walk/);
  assert.match(printHtml, /41\.933577/);
});
