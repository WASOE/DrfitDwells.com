'use strict';

/**
 * SEC-1 Fix 1: the public dev defaults in config/defaults.js must never authenticate
 * or sign tokens in production. Development keeps working with the defaults.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const request = require('supertest');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const AUTH_ENV_KEYS = [
  'NODE_ENV',
  'ADMIN_USER',
  'ADMIN_PASS',
  'ADMIN_JWT_SECRET',
  'ADMIN_OPERATOR_USER',
  'ADMIN_OPERATOR_PASS'
];
const savedEnv = Object.fromEntries(AUTH_ENV_KEYS.map((k) => [k, process.env[k]]));

// Read the bundled dev defaults with no env overrides, so the test never hard-codes them.
function loadBundledDefaults() {
  for (const k of AUTH_ENV_KEYS) delete process.env[k];
  const modulePath = require.resolve('../config/defaults');
  delete require.cache[modulePath];
  const defaults = { ...require(modulePath) };
  delete require.cache[modulePath];
  return defaults;
}
const DEFAULTS = loadBundledDefaults();

const ENV_ADMIN = { username: 'sec1-env-admin', password: 'sec1-env-admin-password' };
const ENV_OPERATOR = { username: 'sec1-env-operator', password: 'sec1-env-operator-password' };
const ENV_SECRET = 'sec1-test-jwt-secret-at-least-16';

let mongoServer;
let app;
let verifyToken;

function setAuthEnv(values) {
  for (const k of AUTH_ENV_KEYS) delete process.env[k];
  for (const [k, v] of Object.entries(values)) {
    if (v !== undefined) process.env[k] = v;
  }
}

function productionEnv(extra = {}) {
  return {
    NODE_ENV: 'production',
    ADMIN_USER: ENV_ADMIN.username,
    ADMIN_PASS: ENV_ADMIN.password,
    ADMIN_JWT_SECRET: ENV_SECRET,
    ...extra
  };
}

function login(username, password) {
  return request(app).post('/api/admin/login').send({ username, password });
}

function assertRejected(res, label) {
  assert.equal(res.status, 401, `${label}: expected 401, got ${res.status}`);
  assert.equal(res.body.success, false, label);
  assert.equal(res.body.token, undefined, `${label}: no token may be issued`);
}

test.before(async () => {
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri(), { serverSelectionTimeoutMS: 10000 });
  ({ verifyToken } = require('../middleware/adminAuth'));
  const { createOpsUser } = require('../services/ops/opsUserService');
  await createOpsUser({
    email: 'sec1.opsuser@example.test',
    name: 'SEC-1 Ops User',
    password: 'sec1-opsuser-password',
    role: 'operator'
  });
  app = express();
  app.use(express.json());
  app.use('/api/admin', require('../routes/adminRoutes'));
});

test.after(async () => {
  setAuthEnv(savedEnv);
  await mongoose.disconnect();
  if (mongoServer) await mongoServer.stop();
});

test('bundled defaults exist (guards the rest of this file)', () => {
  for (const k of ['adminUser', 'adminPass', 'adminJwtSecret', 'operatorUser', 'operatorPass']) {
    assert.ok(DEFAULTS[k], `defaults.${k} missing`);
  }
});

test('production: public default admin and operator credentials are rejected (operator env unset)', async () => {
  setAuthEnv(productionEnv());
  assertRejected(await login(DEFAULTS.adminUser, DEFAULTS.adminPass), 'default admin');
  assertRejected(await login(DEFAULTS.operatorUser, DEFAULTS.operatorPass), 'default operator');
});

test('production: operator login stays disabled when only one operator variable is set', async () => {
  setAuthEnv(productionEnv({ ADMIN_OPERATOR_USER: ENV_OPERATOR.username }));
  assertRejected(await login(ENV_OPERATOR.username, DEFAULTS.operatorPass), 'env user + default pass');
  assertRejected(await login(DEFAULTS.operatorUser, DEFAULTS.operatorPass), 'default operator');

  setAuthEnv(productionEnv({ ADMIN_OPERATOR_PASS: ENV_OPERATOR.password }));
  assertRejected(await login(DEFAULTS.operatorUser, ENV_OPERATOR.password), 'default user + env pass');
  assertRejected(await login(DEFAULTS.operatorUser, DEFAULTS.operatorPass), 'default operator');
});

test('production: env-configured admin login works and is signed with the env secret', async () => {
  setAuthEnv(productionEnv());
  const res = await login(ENV_ADMIN.username, ENV_ADMIN.password);
  assert.equal(res.status, 200);
  assert.equal(res.body.role, 'admin');
  const payload = verifyToken(res.body.token, ENV_SECRET);
  assert.ok(payload, 'token must verify with ADMIN_JWT_SECRET');
  assert.equal(payload.src, 'legacy_env');
  assert.equal(verifyToken(res.body.token, DEFAULTS.adminJwtSecret), null, 'must not verify with the default secret');
});

test('production: env-configured operator login works when both variables are set', async () => {
  setAuthEnv(
    productionEnv({
      ADMIN_OPERATOR_USER: ENV_OPERATOR.username,
      ADMIN_OPERATOR_PASS: ENV_OPERATOR.password
    })
  );
  const res = await login(ENV_OPERATOR.username, ENV_OPERATOR.password);
  assert.equal(res.status, 200);
  assert.equal(res.body.role, 'operator');
  assert.ok(verifyToken(res.body.token, ENV_SECRET));
  assertRejected(await login(DEFAULTS.operatorUser, DEFAULTS.operatorPass), 'default operator');
  assertRejected(await login(DEFAULTS.adminUser, DEFAULTS.adminPass), 'default admin');
});

test('production: OpsUser (database) login is unchanged', async () => {
  setAuthEnv(productionEnv());
  const res = await login('sec1.opsuser@example.test', 'sec1-opsuser-password');
  assert.equal(res.status, 200);
  assert.equal(res.body.role, 'operator');
  const payload = verifyToken(res.body.token, ENV_SECRET);
  assert.ok(payload);
  assert.equal(payload.src, 'ops_user');
  assertRejected(await login('sec1.opsuser@example.test', 'wrong-password'), 'wrong OpsUser password');
});

test('production: no token is signed when ADMIN_JWT_SECRET is missing (fail closed)', async () => {
  setAuthEnv(productionEnv({ ADMIN_JWT_SECRET: undefined }));
  for (const [user, pass] of [
    [ENV_ADMIN.username, ENV_ADMIN.password],
    ['sec1.opsuser@example.test', 'sec1-opsuser-password']
  ]) {
    const res = await login(user, pass);
    assert.equal(res.status, 500);
    assert.equal(res.body.success, false);
    assert.equal(res.body.token, undefined);
  }
});

test('development: bundled defaults still work', async () => {
  setAuthEnv({ NODE_ENV: 'test' });
  const admin = await login(DEFAULTS.adminUser, DEFAULTS.adminPass);
  assert.equal(admin.status, 200);
  assert.equal(admin.body.role, 'admin');
  assert.ok(verifyToken(admin.body.token, DEFAULTS.adminJwtSecret));

  const operator = await login(DEFAULTS.operatorUser, DEFAULTS.operatorPass);
  assert.equal(operator.status, 200);
  assert.equal(operator.body.role, 'operator');
});
