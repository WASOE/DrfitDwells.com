'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const express = require('express');
const request = require('supertest');

const {
  approveReservationCreditRequest
} = require('../services/creditRequests/reservationCreditApprovalService');

let mongo;
let savedApprovalFlag;

test.before(async () => {
  savedApprovalFlag = process.env.RESERVATION_CREDIT_APPROVAL_ENABLED;
  process.env.RESERVATION_CREDIT_APPROVAL_ENABLED = '1';
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
});

test.after(async () => {
  if (savedApprovalFlag === undefined) {
    delete process.env.RESERVATION_CREDIT_APPROVAL_ENABLED;
  } else {
    process.env.RESERVATION_CREDIT_APPROVAL_ENABLED = savedApprovalFlag;
  }
  await mongoose.disconnect();
  await mongo.stop();
});

test('approval activation fails closed before request mutation when MongoDB transactions are unavailable', async () => {
  const result = await approveReservationCreditRequest({
    requestId: new mongoose.Types.ObjectId(),
    ctx: { actorId: 'ops-test' }
  });

  assert.deepEqual(result, {
    ok: false,
    code: 'CREDIT_APPROVAL_REQUIRES_TRANSACTIONS',
    status: 'unavailable'
  });
});

test('the OPS credit-approval surface returns 503 on standalone MongoDB', async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/ops/reservations', (req, res, next) => {
    req.user = { id: 'ops-test', role: 'admin', email: 'ops@test.local' };
    next();
  });
  app.use('/api/ops/reservations', require('../routes/ops/modules/reservationsRoutes'));

  const response = await request(app).post(
    `/api/ops/reservations/credit-requests/${new mongoose.Types.ObjectId()}/approve`
  );

  assert.equal(response.status, 503, JSON.stringify(response.body));
  assert.equal(response.body.success, false);
  assert.equal(response.body.code, 'CREDIT_APPROVAL_REQUIRES_TRANSACTIONS');
});

test('the OPS credit-request list is routed before the generic reservation detail route', async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/ops/reservations', (req, res, next) => {
    req.user = { id: 'ops-test', role: 'admin', email: 'ops@test.local' };
    next();
  });
  app.use('/api/ops/reservations', require('../routes/ops/modules/reservationsRoutes'));

  process.env.RESERVATION_CREDIT_APPROVAL_ENABLED = '0';
  const disabled = await request(app).get('/api/ops/reservations/credit-requests');
  assert.equal(disabled.status, 404, JSON.stringify(disabled.body));
  assert.equal(disabled.body.success, false);

  process.env.RESERVATION_CREDIT_APPROVAL_ENABLED = '1';
  const standalone = await request(app).get('/api/ops/reservations/credit-requests');
  assert.equal(standalone.status, 503, JSON.stringify(standalone.body));
  assert.equal(standalone.body.code, 'CREDIT_APPROVAL_REQUIRES_TRANSACTIONS');
});
