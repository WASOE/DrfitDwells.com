'use strict';

/**
 * Winter activation atomicity (Batch 1B final corrections).
 *
 * Runs against a replica set so Mongo transactions are genuinely available.
 * Verifies the active configuration is swapped atomically, that concurrent
 * activation never yields two active configurations, and that a broken
 * invariant aborts the transaction without partial writes.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryReplSet } = require('mongodb-memory-server');

const WinterOperationsConfig = require('../models/WinterOperationsConfig');
const {
  activateWinterConfig,
  WinterConfigActivationError
} = require('../services/winter/winterConfigActivationService');
const { canUseMongoTransactions } = require('../utils/mongoTransactions');
const {
  seedDefaultCancellationPolicies,
  seedWinterPolicyV3,
  seedWinterConfig
} = require('./testHelpers/cancellationPolicyFixture.cjs');

let replset;
let txnSupported = false;

const APPROVED = {
  legalApprovalMetadata: {
    reviewedAt: new Date('2026-11-20T00:00:00Z'),
    reviewedBy: 'legal@driftdwells.test',
    notes: null
  }
};

test.before(async () => {
  replset = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(replset.getUri());
  await WinterOperationsConfig.syncIndexes();
  await seedDefaultCancellationPolicies();
  txnSupported = await canUseMongoTransactions();
});

test.after(async () => {
  await mongoose.disconnect();
  if (replset) await replset.stop();
});

test.beforeEach(async () => {
  await WinterOperationsConfig.deleteMany({});
  await require('../models/CancellationPolicy').deleteMany({ version: 3 });
  await seedWinterPolicyV3({ status: 'active' });
});

test('atomic swap: previous retired and target active with exactly one active configuration', async (t) => {
  if (!txnSupported) return t.skip('transactions unavailable');
  const v1 = await seedWinterConfig({ destinationKey: 'cabin', status: 'active', version: 1, overrides: APPROVED });
  const v2 = await seedWinterConfig({ destinationKey: 'cabin', status: 'draft', version: 2, overrides: APPROVED });

  const result = await activateWinterConfig({ destinationKey: 'cabin', version: 2 });
  assert.equal(result.ok, true);
  assert.equal(result.previousVersion, 1);
  assert.equal((await WinterOperationsConfig.findById(v1._id).lean()).status, 'retired');
  assert.equal((await WinterOperationsConfig.findById(v2._id).lean()).status, 'active');
  const actives = await WinterOperationsConfig.find({ destinationKey: 'cabin', status: 'active' }).lean();
  assert.equal(actives.length, 1);
  assert.equal(String(actives[0]._id), String(v2._id));
});

test('concurrent activation never yields two active configurations', async (t) => {
  if (!txnSupported) return t.skip('transactions unavailable');
  await seedWinterConfig({ destinationKey: 'cabin', status: 'active', version: 1, overrides: APPROVED });
  await seedWinterConfig({ destinationKey: 'cabin', status: 'draft', version: 2, overrides: APPROVED });
  await seedWinterConfig({ destinationKey: 'cabin', status: 'draft', version: 3, overrides: APPROVED });

  await Promise.allSettled([
    activateWinterConfig({ destinationKey: 'cabin', version: 2 }),
    activateWinterConfig({ destinationKey: 'cabin', version: 3 })
  ]);

  const actives = await WinterOperationsConfig.find({ destinationKey: 'cabin', status: 'active' }).lean();
  assert.equal(actives.length, 1, 'exactly one active configuration must remain after concurrent activation');
});

test('broken invariant aborts atomically without partial writes', async (t) => {
  if (!txnSupported) return t.skip('transactions unavailable');
  // Drop the uniqueness guard to simulate a corrupted double-active state.
  await WinterOperationsConfig.collection.dropIndex('winter_config_one_active_per_destination').catch(() => {});
  await seedWinterConfig({ destinationKey: 'cabin', status: 'active', version: 1, overrides: APPROVED });
  await seedWinterConfig({ destinationKey: 'cabin', status: 'active', version: 2, overrides: APPROVED });
  const v3 = await seedWinterConfig({ destinationKey: 'cabin', status: 'draft', version: 3, overrides: APPROVED });

  await assert.rejects(
    () => activateWinterConfig({ destinationKey: 'cabin', version: 3 }, { skipIndexCheck: true }),
    (err) => err instanceof WinterConfigActivationError && err.code === 'MULTIPLE_ACTIVE_CONFIGS'
  );
  // The transaction aborted; the target stays a draft and the pre-existing
  // corrupted state is left untouched (no partial write).
  assert.equal((await WinterOperationsConfig.findById(v3._id).lean()).status, 'draft');
  const actives = await WinterOperationsConfig.find({ destinationKey: 'cabin', status: 'active' }).lean();
  assert.equal(actives.length, 2, 'the pre-existing corrupted state is left untouched (no partial write)');

  // Restore a clean, uniquely-indexed state for any later work.
  await WinterOperationsConfig.deleteMany({ status: 'active' });
  await WinterOperationsConfig.syncIndexes();
});
