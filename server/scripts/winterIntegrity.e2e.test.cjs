'use strict';

/**
 * Winter configuration integrity at the real booking endpoints.
 *
 * When a destination has an ambiguous (multiple-active) winter configuration the
 * quote endpoint and checkout creation MUST fail closed with a typed integrity
 * failure — never silently quote non-winter terms.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const request = require('supertest');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const Cabin = require('../models/Cabin');
const WinterOperationsConfig = require('../models/WinterOperationsConfig');
const bookingRoutes = require('../routes/bookingRoutes');
const { formatSofiaDateOnly } = require('../utils/dateTime');
const {
  seedDefaultCancellationPolicies,
  seedWinterPolicyV3,
  seedWinterConfig
} = require('./testHelpers/cancellationPolicyFixture.cjs');

let mongo;
let app;
const saved = {};

function daysFromNow(days) {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return d;
}

async function createCabin(slug) {
  return Cabin.create({
    name: `${slug} integrity`,
    slug,
    description: 'Winter integrity',
    capacity: 4,
    minGuests: 1,
    pricePerNight: 180,
    minNights: 1,
    imageUrl: '/uploads/cabins/winter-integrity.jpg',
    location: 'Bansko',
    propertyKind: 'valley',
    isActive: true,
    transportOptions: []
  });
}

test.before(async () => {
  saved.CHECKOUT_SESSION_V2 = process.env.CHECKOUT_SESSION_V2;
  saved.WINTER = process.env.WINTER_OPERATIONS_ENABLED;
  process.env.CHECKOUT_SESSION_V2 = '1';
  process.env.WINTER_OPERATIONS_ENABLED = '1';
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  await Promise.all([
    Cabin.syncIndexes(),
    WinterOperationsConfig.syncIndexes()
  ]);
  await seedDefaultCancellationPolicies();
  app = express();
  app.set('trust proxy', 1);
  app.use(express.json());
  app.use('/api/bookings', bookingRoutes);
});

test.after(async () => {
  for (const [key, value] of [
    ['CHECKOUT_SESSION_V2', saved.CHECKOUT_SESSION_V2],
    ['WINTER_OPERATIONS_ENABLED', saved.WINTER]
  ]) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await mongoose.disconnect();
  await mongo.stop();
});

test.beforeEach(async () => {
  await Promise.all([
    Cabin.deleteMany({}),
    WinterOperationsConfig.deleteMany({}),
    require('../models/CancellationPolicy').deleteMany({ version: 3 })
  ]);
  await seedWinterPolicyV3({ status: 'active' });
});

async function seedAmbiguousValleyConfigs() {
  const window = { startsOn: formatSofiaDateOnly(daysFromNow(-10)), endsOn: formatSofiaDateOnly(daysFromNow(120)) };
  // Drop the uniqueness guard to simulate a corrupted double-active state.
  await WinterOperationsConfig.collection.dropIndex('winter_config_one_active_per_destination').catch(() => {});
  await seedWinterConfig({ destinationKey: 'valley', status: 'active', version: 1, ...window });
  await seedWinterConfig({ destinationKey: 'valley', status: 'active', version: 2, ...window });
}

test('quote endpoint fails closed with WINTER_CONFIG_INTEGRITY on ambiguous active configs', async () => {
  const cabin = await createCabin('lux-cabin');
  await seedAmbiguousValleyConfigs();
  const body = {
    cabinId: String(cabin._id),
    checkIn: daysFromNow(25).toISOString(),
    checkOut: daysFromNow(28).toISOString(),
    adults: 2,
    children: 0
  };
  const res = await request(app).post('/api/bookings/quote').set('X-Forwarded-For', '10.71.0.1').send(body);
  assert.equal(res.status, 503, JSON.stringify(res.body));
  assert.equal(res.body.success, false);
  assert.equal(res.body.code, 'WINTER_CONFIG_INTEGRITY');

  // Restore a clean indexed state.
  await WinterOperationsConfig.deleteMany({ status: 'active' });
  await WinterOperationsConfig.syncIndexes();
});

test('checkout creation fails closed with WINTER_CONFIG_INTEGRITY on ambiguous active configs', async () => {
  const cabin = await createCabin('stone-house');
  await seedAmbiguousValleyConfigs();
  const body = {
    cabinId: String(cabin._id),
    checkIn: daysFromNow(25).toISOString(),
    checkOut: daysFromNow(28).toISOString(),
    adults: 2,
    children: 0
  };
  const res = await request(app)
    .post('/api/bookings/create-payment-intent')
    .set('X-Forwarded-For', '10.71.0.2')
    .send(body);
  assert.equal(res.status, 503, JSON.stringify(res.body));
  assert.equal(res.body.success, false);
  assert.equal(res.body.code, 'WINTER_CONFIG_INTEGRITY');

  await WinterOperationsConfig.deleteMany({ status: 'active' });
  await WinterOperationsConfig.syncIndexes();
});
