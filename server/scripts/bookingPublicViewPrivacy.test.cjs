'use strict';

/**
 * SEC-1 Fix 2: unauthenticated GET /api/bookings/:id and /:id/confirmation must not
 * leak guest personal data or internal fields to anyone without the matching ?email.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const request = require('supertest');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

process.env.NODE_ENV = 'test';

const Cabin = require('../models/Cabin');
const Booking = require('../models/Booking');
const bookingRoutes = require('../routes/bookingRoutes');
const {
  PUBLIC_BOOKING_FIELDS,
  OWNER_BOOKING_FIELDS,
  OWNER_LEGAL_ACCEPTANCE_FIELDS
} = require('../services/bookings/bookingPublicView');

const OWNER_EMAIL = 'sec1.guest@example.test';

// Distinct sentinel values, so a leak is detectable anywhere in the JSON body.
const PERSONAL = {
  guestFirstName: 'SentinelFirstName',
  guestLastName: 'SentinelLastName',
  guestPhone: '+359880009876',
  legalFirstName: 'SentinelLegalFirst',
  legalLastName: 'SentinelLegalLast',
  specialRequests: 'SentinelSpecialRequest',
  promoCode: 'SENTINELPROMO'
};
const NEVER = {
  ip: '203.0.113.77',
  userAgent: 'SentinelUserAgent/1.0',
  stripeCustomerId: 'cus_sentinel123',
  stripeReusablePaymentMethodId: 'pm_sentinel123',
  cashRefundNote: 'SentinelCashRefundNote',
  reviewNote: 'SentinelReviewNote',
  resolvedNote: 'SentinelResolvedNote',
  cleaningNotes: 'SentinelCleaningNote',
  metadataFlag: 'SentinelMetadataFlag',
  auditReason: 'SentinelAuditReason'
};

let mongoServer;
let app;

function nextDate(days) {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return d;
}

async function createSensitiveBooking() {
  const cabin = await Cabin.create({
    name: 'Stone House',
    description: 'Quiet cabin',
    capacity: 4,
    minGuests: 1,
    pricePerNight: 180,
    minNights: 1,
    imageUrl: '/uploads/cabins/test.jpg',
    location: 'The Valley',
    isActive: true,
    transportOptions: []
  });
  const booking = await Booking.create({
    cabinId: cabin._id,
    checkIn: nextDate(10),
    checkOut: nextDate(12),
    adults: 2,
    children: 1,
    guestInfo: {
      firstName: PERSONAL.guestFirstName,
      lastName: PERSONAL.guestLastName,
      email: OWNER_EMAIL,
      phone: PERSONAL.guestPhone
    },
    status: 'confirmed',
    totalPrice: 360,
    subtotalPrice: 360,
    discountAmount: 0,
    totalValueCents: 36000,
    specialRequests: PERSONAL.specialRequests,
    promoCode: PERSONAL.promoCode
  });
  // Raw write: these fields are set by checkout/ops flows, not by Booking.create.
  await Booking.collection.updateOne(
    { _id: booking._id },
    {
      $set: {
        legalAcceptance: {
          firstName: PERSONAL.legalFirstName,
          lastName: PERSONAL.legalLastName,
          ip: NEVER.ip,
          userAgent: NEVER.userAgent,
          termsVersion: 'v1'
        },
        stripeCustomerId: NEVER.stripeCustomerId,
        stripeReusablePaymentMethodId: NEVER.stripeReusablePaymentMethodId,
        cancellationSettlement: { outcome: 'unresolved', cashRefundNote: NEVER.cashRefundNote },
        cancellationReview: {
          status: 'open',
          resolvedNote: NEVER.resolvedNote,
          notes: [{ at: new Date(), actorId: 'ops-1', text: NEVER.reviewNote }]
        },
        cleaningNotes: NEVER.cleaningNotes,
        metadata: { flag: NEVER.metadataFlag },
        legalConsentEvidenceAudit: { reason: NEVER.auditReason }
      }
    }
  );
  return booking;
}

function assertNoneIn(body, values, label) {
  const json = JSON.stringify(body);
  for (const [name, value] of Object.entries(values)) {
    assert.equal(json.includes(value), false, `${label}: leaked ${name}`);
  }
}

test.before(async () => {
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri(), { serverSelectionTimeoutMS: 10000 });
  app = express();
  app.use(express.json());
  app.use('/api/bookings', bookingRoutes);
});

test.after(async () => {
  await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
  if (mongoServer) await mongoServer.stop();
});

test.beforeEach(async () => {
  await Promise.all([Booking.deleteMany({}), Cabin.deleteMany({})]);
});

test('GET /:id without email returns only the public allowlist', async () => {
  const booking = await createSensitiveBooking();
  for (const query of [{}, { email: 'someone.else@example.test' }, { email: '' }]) {
    const res = await request(app).get(`/api/bookings/${booking._id}`).query(query);
    assert.equal(res.status, 200);
    const view = res.body.data.booking;
    for (const key of Object.keys(view)) {
      assert.ok(PUBLIC_BOOKING_FIELDS.includes(key), `unexpected field for non-owner: ${key}`);
    }
    assert.equal(view.guestInfo, undefined);
    assert.equal(view.legalAcceptance, undefined);
    assertNoneIn(res.body, { ...PERSONAL, ...NEVER, email: OWNER_EMAIL, emailPrefix: 'sec***@' }, 'non-owner');
    // ValleyGuide needs these.
    assert.equal(String(view._id), String(booking._id));
    assert.equal(view.cabinId.location, 'The Valley');
    assert.equal(view.status, 'confirmed');
    assert.equal(view.adults, 2);
    assert.ok(view.checkInDateOnly);
  }
});

test('GET /:id with matching email keeps owner data but never ip, userAgent, Stripe IDs or internal notes', async () => {
  const booking = await createSensitiveBooking();
  const res = await request(app)
    .get(`/api/bookings/${booking._id}`)
    .query({ email: `  ${OWNER_EMAIL.toUpperCase()} ` });
  assert.equal(res.status, 200);
  const view = res.body.data.booking;
  assert.equal(view.guestInfo.email, OWNER_EMAIL);
  assert.equal(view.guestInfo.phone, PERSONAL.guestPhone);
  assert.equal(view.guestInfo.firstName, PERSONAL.guestFirstName);
  assert.equal(view.legalAcceptance.termsVersion, 'v1');
  assert.equal(view.legalAcceptance.ip, undefined);
  assert.equal(view.legalAcceptance.userAgent, undefined);
  assert.equal(view.specialRequests, PERSONAL.specialRequests);
  assert.equal(view.totalPrice, 360);
  assertNoneIn(res.body, NEVER, 'owner');
});

// ---- Every top-level Booking field set: the views must equal their allowlists exactly. ----

const SENTINEL = 'sentinel:';

function setPath(obj, dottedPath, value) {
  const parts = dottedPath.split('.');
  let cur = obj;
  for (const part of parts.slice(0, -1)) {
    if (!cur[part] || typeof cur[part] !== 'object') cur[part] = {};
    cur = cur[part];
  }
  cur[parts[parts.length - 1]] = value;
}

/** A typed, path-tagged value for a schema path, so a leak names the field it came from. */
function sampleValue(schemaType, label) {
  if (schemaType.schema && schemaType.$isMongooseDocumentArray) {
    return [fillSchema(schemaType.schema, `${label}[].`)];
  }
  if (schemaType.schema) return fillSchema(schemaType.schema, `${label}.`);
  switch (schemaType.instance) {
    case 'String':
      return schemaType.enumValues && schemaType.enumValues.length
        ? schemaType.enumValues.find(Boolean)
        : `${SENTINEL}${label}`;
    case 'Number':
      return 7;
    case 'Date':
      return nextDate(10);
    case 'Boolean':
      return true;
    case 'ObjectId':
      return new mongoose.Types.ObjectId();
    case 'Array': {
      const inner = schemaType.caster || schemaType.embeddedSchemaType;
      return inner ? [sampleValue(inner, `${label}[]`)] : [`${SENTINEL}${label}`];
    }
    default:
      return { sentinel: `${SENTINEL}${label}` };
  }
}

function fillSchema(schema, prefix = '') {
  const doc = {};
  schema.eachPath((p, schemaType) => {
    if (p === '_id' && prefix) return;
    setPath(doc, p, sampleValue(schemaType, `${prefix}${p}`));
  });
  return doc;
}

const TOP_LEVEL_FIELDS = [...new Set(Object.keys(Booking.schema.paths).map((p) => p.split('.')[0]))];

async function createBookingWithEveryField() {
  const doc = fillSchema(Booking.schema);
  doc._id = new mongoose.Types.ObjectId();
  doc.checkIn = nextDate(10);
  doc.checkOut = nextDate(12);
  doc.guestInfo.email = OWNER_EMAIL;
  doc.legalAcceptance.ip = NEVER.ip;
  doc.legalAcceptance.userAgent = NEVER.userAgent;
  // Raw insert: no validators or defaults; every schema path is present.
  await Booking.collection.insertOne(doc);
  const loaded = (await Booking.findById(doc._id)).toObject();
  for (const field of TOP_LEVEL_FIELDS) {
    assert.ok(loaded[field] !== undefined, `fixture must set top-level field ${field}`);
  }
  return doc;
}

test('fixture sets every top-level Booking field', async () => {
  assert.ok(TOP_LEVEL_FIELDS.length >= 70, `unexpectedly few Booking fields: ${TOP_LEVEL_FIELDS.length}`);
  await createBookingWithEveryField();
});

test('every field set: non-owner view keys equal the public allowlist exactly', async () => {
  const doc = await createBookingWithEveryField();
  const res = await request(app).get(`/api/bookings/${doc._id}`);
  assert.equal(res.status, 200);
  const view = res.body.data.booking;
  assert.deepEqual(Object.keys(view).sort(), [...PUBLIC_BOOKING_FIELDS].sort());
  for (const field of TOP_LEVEL_FIELDS.filter((f) => !PUBLIC_BOOKING_FIELDS.includes(f))) {
    assert.equal(JSON.stringify(res.body).includes(`${SENTINEL}${field}`), false, `non-owner leaked ${field}`);
  }
  assertNoneIn(res.body, { email: OWNER_EMAIL, ip: NEVER.ip, userAgent: NEVER.userAgent }, 'non-owner');
});

test('every field set: owner view keys equal the owner allowlist exactly', async () => {
  const doc = await createBookingWithEveryField();
  const res = await request(app).get(`/api/bookings/${doc._id}`).query({ email: OWNER_EMAIL });
  assert.equal(res.status, 200);
  const view = res.body.data.booking;
  const ownerAllowlist = [...PUBLIC_BOOKING_FIELDS, ...OWNER_BOOKING_FIELDS];

  assert.deepEqual(Object.keys(view).sort(), [...ownerAllowlist].sort());
  assert.deepEqual(Object.keys(view.guestInfo).sort(), ['email', 'firstName', 'lastName', 'phone']);
  assert.deepEqual(Object.keys(view.legalAcceptance).sort(), [...OWNER_LEGAL_ACCEPTANCE_FIELDS].sort());
  assert.equal(view.guestInfo.email, OWNER_EMAIL);
  assert.equal(view.legalAcceptance.termsVersion, `${SENTINEL}legalAcceptance.termsVersion`);

  const json = JSON.stringify(res.body);
  for (const field of TOP_LEVEL_FIELDS.filter((f) => !ownerAllowlist.includes(f))) {
    assert.equal(json.includes(`${SENTINEL}${field}`), false, `owner leaked ${field}`);
  }
  for (const sub of ['ip', 'userAgent', 'firstName', 'lastName']) {
    assert.equal(json.includes(`${SENTINEL}legalAcceptance.${sub}`), false, `owner leaked legalAcceptance.${sub}`);
  }
  assertNoneIn(res.body, { ip: NEVER.ip, userAgent: NEVER.userAgent }, 'owner');
});

test('GET /:id/confirmation without matching email returns no personal data', async () => {
  const booking = await createSensitiveBooking();
  for (const query of [{}, { email: 'someone.else@example.test' }]) {
    const res = await request(app).get(`/api/bookings/${booking._id}/confirmation`).query(query);
    assert.equal(res.status, 200);
    const dto = res.body.data.confirmation;
    assert.deepEqual(dto.guest, { firstName: '', lastName: '', email: '', phone: '' });
    assert.equal(dto.specialRequests, null);
    assert.equal(dto.promoCode, null);
    assertNoneIn(res.body, { ...PERSONAL, ...NEVER, email: OWNER_EMAIL, emailPrefix: 'sec***@' }, 'non-owner confirmation');
    // BookingSuccess still has what it renders.
    assert.equal(dto.displayEntity.name, 'Stone House');
    assert.ok(dto.bookingRef);
    assert.equal(dto.adults, 2);
    assert.equal(dto.totalNights, 2);
    assert.equal(dto.paymentSummary.displayAmount, 360);
  }
});

test('GET /:id/confirmation with matching email returns the owner view', async () => {
  const booking = await createSensitiveBooking();
  const res = await request(app)
    .get(`/api/bookings/${booking._id}/confirmation`)
    .query({ email: OWNER_EMAIL });
  assert.equal(res.status, 200);
  const dto = res.body.data.confirmation;
  assert.deepEqual(dto.guest, {
    firstName: PERSONAL.guestFirstName,
    lastName: PERSONAL.guestLastName,
    email: OWNER_EMAIL
  });
  assert.equal(dto.specialRequests, PERSONAL.specialRequests);
  assert.equal(dto.promoCode, PERSONAL.promoCode);
  assertNoneIn(res.body, NEVER, 'owner confirmation');
});
