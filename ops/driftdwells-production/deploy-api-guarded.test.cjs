'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { API_PRODUCTION_FLAGS, WORKER_PRODUCTION_FLAGS } = require('./arrivalEmailGuard.cjs');
const {
  API_RUNTIME_FLAGS,
  DEDICATED_WORKER_FLAGS,
  DISABLED_API_FLAGS,
  REQUIRED_WORKER_ROLES,
  assertWorkerTopology,
  attachArrivalRuntimeEvidence,
  validateTopology,
  verifyFiles,
  compositeManifest,
  verifyRelease,
  effectiveEnvironment,
  assertArrivalConfiguration,
  productionStartEnvironment,
  verifyOwnershipRelease,
  verifyRebookSettlementRelease,
  effectiveMongoUri,
  assertRebookEnablementReady,
  assertRebookGatePlan,
  validateRebookGatePlan,
  rebookGateForStart,
  readRebookOwnershipCounts,
  readRebookHistory,
  validateReconciledRebookPlan,
  assertRebookHistoryReconciled,
  cutover,
  checkHttp,
  releasePaymentContract,
  linkSharedUploads
} = require('./deploy-api-guarded.cjs');

const REQUIRED_WORKER_FIXTURES = [
  {
    name: 'driftdwells-confirmation-worker',
    exec: '/release/server/scripts/runBookingConfirmationDeliveryWorker.js'
  },
  {
    name: 'driftdwells-accommodation-hold-expiry-worker',
    exec: '/release/server/scripts/runAccommodationCheckoutHoldExpiryWorker.js'
  },
  {
    name: 'driftdwells-split-payment-collection-worker',
    exec: '/release/server/scripts/runSplitPaymentCollectionWorker.js'
  },
  {
    name: 'driftdwells-finalize-worker',
    exec: '/release/server/scripts/runCheckoutFinalizationWorker.js'
  },
  {
    name: 'driftdwells-paid-checkout-reconciler-9731d3e',
    exec: '/release/server/scripts/runPaidCheckoutReconciler.js'
  },
  {
    name: 'driftdwells-arrival-automation-worker',
    exec: '/release/server/scripts/runArrivalAutomationWorker.js',
    env: { ...WORKER_PRODUCTION_FLAGS }
  }
];

function freshArrivalHealth(overrides = {}) {
  const observedAt = Date.now();
  return {
    running: true,
    dueCount: 0,
    overdueCount: 0,
    failedCount: 0,
    lastTickAt: new Date(observedAt - 30_000).toISOString(),
    lastTickError: null,
    now: observedAt,
    ...overrides
  };
}

function fixture(extraWorkers = []) {
  const apps = [31, 40, 41].map((id, index) => ({
    name: `driftdwells-${index ? 'probe' : 'production'}-abcdef`,
    pid: id + 1000,
    pm2_env: { pm_id: id, pm_exec_path: '/release/server/server.js', status: 'online' }
  }));
  REQUIRED_WORKER_FIXTURES.forEach((worker, index) => {
    apps.push({
      name: worker.name,
      pid: index + 100,
      pm2_env: {
        pm_id: index + 1,
        pm_exec_path: worker.exec,
        status: 'online',
        restart_time: 0,
        ...(worker.env || {})
      },
      ...(worker.name === 'driftdwells-arrival-automation-worker'
        ? { arrivalHealth: freshArrivalHealth() }
        : {})
    });
  });
  extraWorkers.forEach((worker, index) => {
    apps.push({
      name: worker.name,
      pid: index + 200,
      pm2_env: {
        pm_id: index + 20,
        pm_exec_path: worker.exec,
        status: 'online',
        restart_time: 0
      }
    });
  });
  return {
    apps, currentId: 31, candidateId: 40, rollbackId: 41,
    listeners: Object.fromEntries([5000, 5001, 5002].map((port, i) =>
      [port, [{ pid: apps[i].pid, host: i ? '127.0.0.1' : '0.0.0.0' }]])),
    environments: Object.fromEntries([31, 40, 41].map((id, i) =>
      [id, {
        PORT: String(5000 + i),
        NODE_ENV: 'production',
        API_HOST: i ? '127.0.0.1' : '0.0.0.0',
        ...(i === 0 ? API_PRODUCTION_FLAGS : {})
      }]))
  };
}
test('valid isolated probes preserve required dedicated workers', () => {
  assert.equal(REQUIRED_WORKER_ROLES.length, 6);
  assert.equal(validateTopology(fixture()).length, 6);
});

test('current arrival configuration uses effective PM2 overrides, including empty values', () => {
  const file = { ...API_PRODUCTION_FLAGS, ARRIVAL_EMAIL_V2: '0', ARRIVAL_AUTOMATION_V2: '0' };
  const pm2 = { ARRIVAL_EMAIL_V2: '1', ARRIVAL_AUTOMATION_V2: '1' };
  assert.doesNotThrow(() => assertArrivalConfiguration('current', file, pm2));
  assert.equal(effectiveEnvironment(file, pm2).ARRIVAL_EMAIL_V2, '1');
  assert.throws(() => assertArrivalConfiguration('current', file, { ...pm2, ARRIVAL_EMAIL_V2: '' }), /ARRIVAL_EMAIL_V2/);
  assert.throws(() => assertArrivalConfiguration('current', file, { ...pm2, MESSAGE_DISPATCHER_ENABLED: '1' }), /MESSAGE_DISPATCHER_ENABLED/);
  assert.throws(() => assertArrivalConfiguration('current', file, {}), /ARRIVAL_EMAIL_V2/);
});

test('candidate and rollback arrival configuration must be safe in the file, regardless of PM2', () => {
  for (const role of ['candidate', 'rollback']) {
    assert.doesNotThrow(() => assertArrivalConfiguration(role, API_PRODUCTION_FLAGS, { ARRIVAL_EMAIL_V2: '0' }));
    assert.throws(() => assertArrivalConfiguration(role, { ...API_PRODUCTION_FLAGS, ARRIVAL_EMAIL_V2: '0' }, API_PRODUCTION_FLAGS), /ARRIVAL_EMAIL_V2/);
    assert.throws(() => assertArrivalConfiguration(role, { ...API_PRODUCTION_FLAGS, MESSAGE_DISPATCHER_ENABLED: '1' }, API_PRODUCTION_FLAGS), /MESSAGE_DISPATCHER_ENABLED/);
  }
});

test('production starts use protected release configuration rather than probe overrides', () => {
  for (const role of ['candidate', 'rollback']) {
    const item = {
      sha: 'a'.repeat(40),
      fileEnv: { ...API_PRODUCTION_FLAGS, APP_URL: 'https://driftdwells.com', SAMPLE: 'file' },
      env: { ...API_PRODUCTION_FLAGS, ARRIVAL_EMAIL_V2: '0', SAMPLE: 'probe', OPS_VERIFY_TOKEN: 'probe-token' }
    };
    const env = productionStartEnvironment(item, role, {});
    assert.equal(env.SAMPLE, 'file');
    assert.equal(env.ARRIVAL_EMAIL_V2, '1');
    assert.equal(env.OPS_VERIFY_TOKEN, undefined);
    assert.equal(env.REBOOK_ENABLED, 'false');
    assert.equal(env.NODE_ENV, 'production');
    for (const flag of DISABLED_API_FLAGS) assert.equal(env[flag], '0');
    assert.throws(() => productionStartEnvironment({ ...item, fileEnv: { ...item.fileEnv, ARRIVAL_EMAIL_V2: '0' } }, role, {}), /ARRIVAL_EMAIL_V2/);
  }
});

test('production release directory names do not collide with arrival worker identity', () => {
  const f = fixture();
  const root = '/home/illoc/releases/arrival-automation-worker-2a47276c38486db90ae57782ab09f02d1135b452/server/scripts';
  const confirmation = f.apps.find(app => app.name === 'driftdwells-confirmation-worker');
  const arrival = f.apps.find(app => app.name === 'driftdwells-arrival-automation-worker');
  confirmation.pm2_env.pm_exec_path = `${root}/runBookingConfirmationDeliveryWorker.js`;
  arrival.pm2_env.pm_exec_path = `${root}/runArrivalAutomationWorker.js`;
  delete arrival.arrivalHealth;
  const now = Date.now();
  attachArrivalRuntimeEvidence(f.apps, {
    logText: JSON.stringify({ source: 'arrival-automation-worker', phase: 'health', running: true,
      lastTickAt: new Date(now).toISOString(), lastTickError: null }),
    counts: { dueCount: 0, overdueCount: 0, failedCount: 0 }, now
  });
  assert.equal(confirmation.arrivalHealth, undefined);
  assert.equal(assertWorkerTopology(f.apps).length, 6);
  f.apps.push({
    name: 'driftdwells-arrival-automation-worker-copy', pid: 9876,
    pm2_env: { pm_id: 999, status: 'online', pm_exec_path: '/another/release/runArrivalAutomationWorker.js', ...WORKER_PRODUCTION_FLAGS },
    arrivalHealth: freshArrivalHealth()
  });
  assert.throws(() => assertWorkerTopology(f.apps), /missing or duplicated: arrival/);
});

test('only the attested current release may use its exact legacy PM2 name', () => {
  const f = fixture();
  f.apps[0].name = 'driftdwells-production-2a47276c3848act17';
  assert.throws(() => validateTopology(f), /name is not unique/);
  assert.equal(validateTopology({ ...f, currentAttestation: '2a47276-pr43' }).length, 6);
  f.apps[0].name += 'extra';
  assert.throws(() => validateTopology({ ...f, currentAttestation: '2a47276-pr43' }), /name is not unique/);
});

test('additional healthy workers are allowed when required roles remain unique', () => {
  const f = fixture([{
    name: 'driftdwells-build-enquiry-email-worker',
    exec: '/release/server/scripts/runBuildEnquiryEmailWorker.js'
  }]);
  assert.equal(validateTopology(f).length, 7);
  assert.equal(assertWorkerTopology(f.apps).length, 7);
});

test('missing or duplicated required worker roles are refused', () => {
  const missing = fixture();
  missing.apps = missing.apps.filter(app => app.name !== 'driftdwells-finalize-worker');
  assert.throws(() => validateTopology(missing), /finalize/);
  const duplicated = fixture([{
    name: 'driftdwells-finalize-worker-copy',
    exec: '/release/server/scripts/runCheckoutFinalizationWorker-copy.js'
  }]);
  // name+path both match finalize role via finalize-worker substring
  duplicated.apps[duplicated.apps.length - 1].name = 'driftdwells-finalize-worker-extra';
  duplicated.apps[duplicated.apps.length - 1].pm2_env.pm_exec_path =
    '/other/runCheckoutFinalizationWorker.js';
  assert.throws(() => validateTopology(duplicated), /finalize/);
});

test('an online arrival worker that is parked, staff-scoped, or idle while jobs are due is refused', () => {
  const parked = fixture();
  const worker = parked.apps.find(app => app.name === 'driftdwells-arrival-automation-worker');
  worker.pm2_env.ARRIVAL_EMAIL_V2 = '0';
  worker.pm2_env.ARRIVAL_AUTOMATION_V2 = '0';
  worker.pm2_env.MESSAGE_SCHEDULER_WORKER_ENABLED = '0';
  assert.throws(() => validateTopology(parked), /parked while PM2 can still report online/);

  const staff = fixture();
  staff.apps.find(app => app.name === 'driftdwells-arrival-automation-worker')
    .pm2_env.ARRIVAL_AUTOMATION_WORKER_EMAIL_ALLOWLIST = 'jose@driftdwells.com';
  assert.throws(() => validateTopology(staff), /staff-scoped/);

  const due = fixture();
  const observedAt = Date.parse('2026-11-05T06:00:00.000Z');
  due.apps.find(app => app.name === 'driftdwells-arrival-automation-worker').arrivalHealth = freshArrivalHealth({
    dueCount: 2,
    lastTickAt: '2026-11-05T05:00:00.000Z',
    now: observedAt
  });
  assert.throws(() => validateTopology(due), /not ticking/);
});

test('a parked or stalled arrival worker blocks deployment even when PM2 is online', () => {
  const missing = fixture();
  delete missing.apps.find(app => app.name === 'driftdwells-arrival-automation-worker').arrivalHealth;
  assert.throws(() => validateTopology(missing), /missing data is not zero/);

  const partial = fixture();
  partial.apps.find(app => app.name === 'driftdwells-arrival-automation-worker').arrivalHealth = {
    dueCount: 0,
    status: 'online'
  };
  assert.throws(() => validateTopology(partial), /missing overdueCount/);

  const now = Date.parse('2026-11-05T06:00:00.000Z');
  const healthLine = JSON.stringify({
    source: 'arrival-automation-worker',
    phase: 'health',
    running: true,
    lastTickAt: '2026-11-05T05:59:30.000Z',
    lastTickError: null
  });
  const collected = fixture();
  delete collected.apps.find(app => app.name === 'driftdwells-arrival-automation-worker').arrivalHealth;
  attachArrivalRuntimeEvidence(collected.apps, {
    logText: healthLine,
    counts: { dueCount: 0, overdueCount: 0, failedCount: 0 },
    now
  });
  assert.equal(validateTopology(collected).length, 6);

  const stalled = fixture();
  delete stalled.apps.find(app => app.name === 'driftdwells-arrival-automation-worker').arrivalHealth;
  attachArrivalRuntimeEvidence(stalled.apps, {
    logText: JSON.stringify({
      source: 'arrival-automation-worker',
      phase: 'health',
      running: true,
      lastTickAt: '2026-11-05T04:00:00.000Z',
      lastTickError: null
    }),
    counts: { dueCount: 0, overdueCount: 0, failedCount: 0 },
    now
  });
  assert.throws(() => validateTopology(stalled), /not ticking/);

  const parkedLog = fixture();
  delete parkedLog.apps.find(app => app.name === 'driftdwells-arrival-automation-worker').arrivalHealth;
  attachArrivalRuntimeEvidence(parkedLog.apps, {
    logText: '[arrival-automation-worker] parked: activation OFF\n',
    counts: { dueCount: 0, overdueCount: 0, failedCount: 0 },
    now
  });
  assert.throws(() => validateTopology(parkedLog), /no tick evidence/);
});

test('production API without guest arrival scheduling is refused', () => {
  const disabled = fixture();
  disabled.environments[31].ARRIVAL_AUTOMATION_V2 = '0';
  assert.throws(() => validateTopology(disabled), /ARRIVAL_AUTOMATION_V2/);
  const legacy = fixture();
  legacy.environments[31].MESSAGE_DISPATCHER_ENABLED = '1';
  assert.throws(() => validateTopology(legacy), /MESSAGE_DISPATCHER_ENABLED/);
});

test('REBOOK enablement is explicit and only applies to the verified candidate start', () => {
  assert.equal(rebookGateForStart('candidate', {}), 'false');
  assert.equal(rebookGateForStart('rollback', { enableRebookOnCutover: true }), 'false');
  assert.equal(rebookGateForStart('candidate', { enableRebookOnCutover: true }), 'true');
});

test('REBOOK enablement requires the exact same ownership release and a closed rollback', () => {
  const root = path.resolve(__dirname, '../..');
  verifyOwnershipRelease(root);
  const app = { pm2_env: { REBOOK_ENABLED: 'false' } };
  const prepared = {
    current: { sha: 'a'.repeat(40), root, app },
    candidate: { sha: 'a'.repeat(40), root, env: { REBOOK_ENABLED: 'false' } },
    rollback: { sha: 'b'.repeat(40), root: `${root}-rollback`, env: { REBOOK_ENABLED: 'false' } }
  };
  const plan = { enableRebookOnCutover: true };
  assert.doesNotThrow(() => assertRebookEnablementReady(plan, prepared, {
    rebookChanges: 0, sourceOwners: 0
  }));
  for (const counts of [
    { rebookChanges: 1, sourceOwners: 0 },
    { rebookChanges: 0, sourceOwners: 1 }
  ]) {
    assert.throws(() => assertRebookEnablementReady(plan, prepared, counts), /manual reconciliation/);
  }
  assert.throws(() => assertRebookEnablementReady(plan, {
    ...prepared, candidate: { ...prepared.candidate, sha: 'c'.repeat(40) }
  }, { rebookChanges: 0, sourceOwners: 0 }), /same ownership release/);
  assert.throws(() => assertRebookEnablementReady(plan, {
    ...prepared, current: { ...prepared.current, app: { pm2_env: { REBOOK_ENABLED: 'true' } } }
  }, { rebookChanges: 0, sourceOwners: 0 }), /explicitly gate-disabled/);
  assert.throws(() => assertRebookEnablementReady(plan, {
    ...prepared, rollback: { ...prepared.rollback, env: { REBOOK_ENABLED: 'true' } }
  }, { rebookChanges: 0, sourceOwners: 0 }), /explicitly gate-disabled/);
});

test('REBOOK history verification uses the effective API Mongo configuration', () => {
  const root = path.resolve(__dirname, '../..');
  assert.equal(effectiveMongoUri(root, {
    MONGODB_URI: 'mongodb://effective-host/production'
  }), 'mongodb://effective-host/production');
  assert.equal(effectiveMongoUri(root, {
    MONGO_URI: 'mongodb://alias-host/production'
  }), 'mongodb://alias-host/production');
  assert.equal(effectiveMongoUri(root, {}), 'mongodb://127.0.0.1:27017/drift-dwells-booking');
});

test('REBOOK enablement history check is read-only and counts legacy operations and source fences', async () => {
  const calls = [];
  const connection = {
    collection(name) {
      return {
        countDocuments: async filter => {
          calls.push([name, filter]);
          return name === 'staychanges' ? 0 : 0;
        }
      };
    }
  };
  assert.deepEqual(await readRebookOwnershipCounts(connection), { rebookChanges: 0, sourceOwners: 0 });
  assert.deepEqual(calls, [
    ['staychanges', { kind: 'rebook' }],
    ['bookings', { rebookSourceOwnerId: { $exists: true, $ne: null } }]
  ]);
});
const unsafe = {
  duplicateAPI: f => f.apps.push({ ...f.apps[0], name: 'driftdwells-extra' }),
  duplicateListener: f => f.listeners[5000].push({ pid: 9000, host: '0.0.0.0' }),
  wrongListener: f => { f.listeners[5001][0].pid = 9999; },
  publicCandidate: f => { f.listeners[5001][0].host = '0.0.0.0'; },
  sharedName: f => { f.apps[0].name = 'driftdwells'; },
  stoppedWorker: f => { f.apps[3].pm2_env.status = 'stopped'; },
  duplicateWorker: f => { f.apps[4].pm2_env.pm_exec_path = f.apps[5].pm2_env.pm_exec_path; },
  duplicateIDs: f => { f.rollbackId = f.candidateId; },
  wrongPort: f => { f.environments[40].PORT = '5000'; }
};
for (const [name, corrupt] of Object.entries(unsafe)) {
  test(`deployment refuses ${name}`, () => {
    const f = fixture();
    corrupt(f);
    assert.throws(() => validateTopology(f));
  });
}
for (const flag of DISABLED_API_FLAGS) {
  test(`deployment refuses API runtime ${flag}`, () => {
    const f = fixture();
    f.environments[40][flag] = '1';
    assert.throws(() => validateTopology(f), /API worker enabled/);
  });
}
for (const flag of API_RUNTIME_FLAGS) {
  test(`deployment refuses live API runtime ${flag}`, () => {
    const f = fixture();
    f.environments[31][flag] = 'true';
    assert.throws(() => validateTopology(f), /API worker enabled/);
  });
}
test('live API may inherit dedicated-worker flags from the shared .env; probes may not', () => {
  for (const flag of DEDICATED_WORKER_FLAGS) {
    const live = fixture();
    live.environments[31][flag] = 'true';
    assert.equal(validateTopology(live).length, 6);
    for (const probeId of [40, 41]) {
      const probe = fixture();
      probe.environments[probeId][flag] = 'true';
      assert.throws(() => validateTopology(probe), /API worker enabled/);
    }
  }
});

function fakeIO(failure = null) {
  const calls = [];
  let serial = 50;
  const op = name => async (...args) => {
    calls.push([name, ...args]);
    if (name === failure) {
      failure = null;
      throw Error(`failed:${name}`);
    }
    if (name === 'start') return args[0] === 'rollback' ? 41 : serial++;
    if (name === 'currentHealthy') return false;
  };
  const io = Object.fromEntries(
    ['preflight', 'checkpoint', 'stop', 'start', 'verify', 'monitor', 'checkWorkers', 'remove', 'save', 'currentHealthy']
      .map(name => [name, op(name)]));
  return { io, calls };
}
const context = { currentId: 31, candidateId: 40, rollbackId: 41 };
test('successful cutover saves only after endpoint, stability and worker gates', async () => {
  const { io, calls } = fakeIO();
  const outcome = await cutover(io, context);
  assert.equal(outcome.productionId, 50);
  assert.deepEqual(calls.map(call => call[0]), [
    'preflight', 'checkpoint', 'stop', 'stop', 'stop', 'start', 'verify',
    'monitor', 'checkWorkers', 'remove', 'remove', 'remove', 'save'
  ]);
  assert.deepEqual(calls.filter(call => call[0] === 'stop').map(call => call[1]), [40, 41, 31]);
});
test('deferred finalization leaves PM2 unsaved after successful API verification', async () => {
  const { io, calls } = fakeIO();
  const result = await cutover(io, { ...context, deferSave: true });
  assert.equal(result.pm2Saved, false);
  assert.equal(result.productionId, 50);
  assert.ok(calls.some(call => call[0] === 'checkWorkers'));
  assert.ok(!calls.some(call => call[0] === 'save'));
});
test('deferred finalization still saves a verified emergency rollback', async () => {
  const { io, calls } = fakeIO('monitor');
  await assert.rejects(cutover(io, { ...context, deferSave: true }), /verified rollback restored/);
  assert.equal(calls.at(-1)[0], 'save');
});
for (const failure of ['preflight', 'checkpoint']) {
  test(`${failure} failure cannot stop production or save`, async () => {
    const { io, calls } = fakeIO(failure);
    await assert.rejects(cutover(io, context));
    assert.ok(!calls.some(call => ['stop', 'start', 'save'].includes(call[0])));
  });
}
for (const failure of ['start', 'verify', 'monitor', 'checkWorkers']) {
  test(`${failure} failure restores verified independent rollback before saving`, async () => {
    const { io, calls } = fakeIO(failure);
    await assert.rejects(cutover(io, context), /verified rollback restored/);
    const restore = calls.findIndex(call => call[0] === 'start' && call[1] === 'rollback');
    assert.ok(restore >= 0);
    const completed = calls.slice(restore).map(call => call[0]);
    assert.deepEqual(completed.slice(0, 3), ['start', 'verify', 'checkWorkers']);
    const restoredVerify = calls.slice(restore).find(call => call[0] === 'verify');
    assert.equal(restoredVerify[1], 41, 'must verify the exact rollback process id');
    assert.equal(restoredVerify[2], 'rollback', 'must verify the rollback role, not a fresh API');
    assert.equal(completed.at(-1), 'save');
    assert.ok(completed.slice(3, -1).every(name => name === 'remove'));
  });
}
for (const failure of ['remove', 'save']) {
  test(`${failure} error after successful verification leaves healthy new production running`, async () => {
    const { io, calls } = fakeIO(failure);
    await assert.rejects(cutover(io, context), /live API left running/);
    assert.ok(!calls.some(call => call[0] === 'start' && call[1] === 'rollback'));
    assert.ok(!calls.some(call => call[0] === 'stop' && call[1] === 50));
  });
}
test('failed rollback verification must never save', async () => {
  const { io, calls } = fakeIO('monitor');
  io.verify = async (id, role) => {
    calls.push(['verify', id, role]);
    if (role === 'rollback') throw Error('rollback failed');
  };
  await assert.rejects(cutover(io, context), /rollback failed/);
  assert.ok(!calls.some(call => call[0] === 'save'));
});
test('stop error leaves a healthy original API alone', async () => {
  const { io, calls } = fakeIO();
  io.stop = async id => { calls.push(['stop', id]); if (id === 31) throw Error('stop failed'); };
  io.currentHealthy = async () => true;
  await assert.rejects(cutover(io, context), /stop failed/);
  assert.ok(!calls.some(call => ['start', 'save'].includes(call[0])));
});
test('stop error after original API actually stops still attempts rollback', async () => {
  const { io, calls } = fakeIO();
  io.stop = async id => { calls.push(['stop', id]); if (id === 31) throw Error('stop response failed'); };
  await assert.rejects(cutover(io, context), /verified rollback restored/);
  assert.ok(calls.some(call => call[0] === 'start' && call[1] === 'rollback'));
});
test('release verification rejects modified content, wrong SHA, missing shared and path traversal', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drift-release-'));
  const source = {
    'server/server.js': 'startApiProcess();',
    'server/bootstrap/startApiProcess.js': 'module.exports = {};',
    'server/config/database.js': "mongoose.set('autoIndex', false); mongoose.set('autoCreate', false); ({autoIndex: false, autoCreate: false});",
    'shared/runtime.js': 'module.exports = true;'
  };
  const sha = 'a'.repeat(40);
  const files = [];
  try {
    for (const [filename, text] of Object.entries(source)) {
      fs.mkdirSync(path.dirname(path.join(dir, filename)), { recursive: true });
      fs.writeFileSync(path.join(dir, filename), text);
      files.push({ path: filename, hash: crypto.createHash('sha1').update(`blob ${Buffer.byteLength(text)}\0${text}`).digest('hex') });
    }
    assert.equal(verifyFiles(dir, { sha, files }, sha), true);
    assert.throws(() => verifyFiles(dir, { sha, files }, 'b'.repeat(40)), /SHA mismatch/);
    assert.throws(() => verifyFiles(dir, { sha, files: files.slice(0, -1) }, sha), /Incomplete/);
    assert.throws(() => verifyFiles(dir, { sha, files: [...files, { path: '../escape' }] }, sha), /Unsafe/);
    fs.appendFileSync(path.join(dir, 'shared/runtime.js'), 'changed');
    assert.throws(() => verifyFiles(dir, { sha, files }, sha), /differs/);
    fs.writeFileSync(path.join(dir, 'shared/runtime.js'), source['shared/runtime.js']);
    const ddl = 'Review.syncIndexes();';
    fs.writeFileSync(path.join(dir, 'server/server.js'), ddl);
    const ddlFiles = files.map(file => file.path !== 'server/server.js' ? file : {
      ...file, hash: crypto.createHash('sha1').update(`blob ${ddl.length}\0${ddl}`).digest('hex')
    });

    test('one-time current attestation verifies the original manifest and precisely three hotfix blobs', () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drift-composite-'));
      const repo = path.resolve(__dirname, '../..');
      const base = '2a47276c38486db90ae57782ab09f02d1135b452';
      const root = '/home/illoc/releases/arrival-automation-worker-2a47276c38486db90ae57782ab09f02d1135b452';
      const hotfix = 'b2fab550f0423e5a02f97b2cc595b36e84d100a8';
      const files = ['ecosystem.config.cjs', 'server/scripts/runArrivalAutomationWorker.js',
        'server/services/messaging/arrival/arrivalWorkerClaimPolicy.js'];
      const { packageRelease } = require('./package-api-release.cjs');
      try {
        const release = packageRelease(base, dir);
        const raw = fs.readFileSync(release.manifest);
        const item = { sha: base, attestation: '2a47276-pr43' };
        const manifest = compositeManifest(raw, 'current', root, item);
        assert.equal(manifest.files.length, 1002);
        assert.equal(manifest.sha, base);
        assert.throws(() => compositeManifest(raw, 'rollback', root, item), /scope mismatch/);
        assert.throws(() => compositeManifest(raw, 'candidate', root, item), /scope mismatch/);
        assert.throws(() => compositeManifest(raw, 'current', `${root}-copy`, item), /scope mismatch/);
        assert.throws(() => compositeManifest(raw, 'current', root, { ...item, sha: hotfix }), /scope mismatch/);
        assert.throws(() => compositeManifest(Buffer.concat([raw, Buffer.from(' ')]), 'current', root, item), /fingerprint mismatch/);
        execFileSync('tar', ['-xzf', release.archive, '-C', dir]);
        for (const file of files) {
          fs.writeFileSync(path.join(dir, file), execFileSync('git', ['show', `${hotfix}:${file}`], { cwd: repo }));
        }
        assert.equal(verifyFiles(dir, manifest, base), true);
        assert.throws(() => verifyFiles(dir, JSON.parse(raw), base), /differs/);
        for (const file of files) {
          const name = path.join(dir, file);
          const hotfixContent = fs.readFileSync(name);
          fs.writeFileSync(name, execFileSync('git', ['show', `${base}:${file}`], { cwd: repo }));
          assert.throws(() => verifyFiles(dir, manifest, base), /differs/);
          fs.writeFileSync(name, hotfixContent);
        }
        const other = manifest.files.find(file => file.path === 'server/server.js').path;
        fs.appendFileSync(path.join(dir, other), '\nchanged');
        assert.throws(() => verifyFiles(dir, manifest, base), /differs/);
        assert.throws(() => verifyRelease(dir, { ...item, manifest: release.manifest }, 'candidate'), /scope mismatch/);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
    assert.throws(() => verifyFiles(dir, { sha, files: ddlFiles }, sha), /Startup index/);
    for (const call of ['startSplitPaymentCollectionWorker();', 'startBookingConfirmationDeliveryWorkerIfEnabled();',
      'startCheckoutFinalizationWorker();', 'runAccommodationCheckoutHoldExpirySweep();']) {
      fs.writeFileSync(path.join(dir, 'server/server.js'), call);
      const workerFiles = files.map(file => file.path !== 'server/server.js' ? file : {
        ...file, hash: crypto.createHash('sha1').update(`blob ${call.length}\0${call}`).digest('hex')
      });
      assert.throws(() => verifyFiles(dir, { sha, files: workerFiles }, sha), /dedicated worker/);
    }
  } finally {
    for (const filename of Object.keys(source)) fs.unlinkSync(path.join(dir, filename));
    for (const filename of ['server/bootstrap', 'server/config', 'server', 'shared']) fs.rmdirSync(path.join(dir, filename));
    fs.rmdirSync(dir);
  }
});
test('composite attestations are explicitly scoped by role (current/rollback, never candidate)', () => {
  const arrivalRoot = '/home/illoc/releases/api-cb1b11e3-arrival';
  const arrivalBase = 'cb1b11e3ad7d35e4190c148217fa1f520041894d';
  const arrivalCrafted = JSON.stringify({ sha: arrivalBase, files: [] });
  const arrivalItem = { sha: arrivalBase, attestation: 'cb1b11e3-arrival-hotfix' };
  assert.throws(() => compositeManifest(arrivalCrafted, 'current', arrivalRoot, arrivalItem), /fingerprint mismatch/);
  assert.throws(() => compositeManifest(arrivalCrafted, 'rollback', arrivalRoot, arrivalItem), /fingerprint mismatch/);
  assert.throws(() => compositeManifest(arrivalCrafted, 'candidate', arrivalRoot, arrivalItem), /scope mismatch/);

  const legacyRoot = '/home/illoc/releases/arrival-automation-worker-2a47276c38486db90ae57782ab09f02d1135b452';
  const legacyBase = '2a47276c38486db90ae57782ab09f02d1135b452';
  const legacyCrafted = JSON.stringify({ sha: legacyBase, files: [] });
  const legacyItem = { sha: legacyBase, attestation: '2a47276-pr43' };
  assert.throws(() => compositeManifest(legacyCrafted, 'current', legacyRoot, legacyItem), /fingerprint mismatch/);
  assert.throws(() => compositeManifest(legacyCrafted, 'rollback', legacyRoot, legacyItem), /scope mismatch/);
});

test('cb1b11e3-arrival-hotfix composite verifies the actual manifest and hotfix blob (positive and negative)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drift-cb1b11e3-'));
  const repo = path.resolve(__dirname, '../..');
  const base = 'cb1b11e3ad7d35e4190c148217fa1f520041894d';
  const root = '/home/illoc/releases/api-cb1b11e3-arrival';
  const hotfixBlob = '2179480bf1079de3b9a17c902328acc590abb4f8';
  const file = 'server/scripts/retireLegacyArrivalJobs.cjs';
  const { packageRelease } = require('./package-api-release.cjs');
  try {
    const release = packageRelease(base, dir);
    const raw = fs.readFileSync(release.manifest);
    const item = { sha: base, attestation: 'cb1b11e3-arrival-hotfix' };

    // Positive: composite manifest carries the hotfix blob hash for current and rollback.
    const manifest = compositeManifest(raw, 'current', root, item);
    assert.equal(manifest.sha, base);
    assert.equal(manifest.files.length, 1095);
    assert.equal(manifest.files.find(f => f.path === file).hash, hotfixBlob);
    const rollbackManifest = compositeManifest(raw, 'rollback', root, item);
    assert.equal(rollbackManifest.files.find(f => f.path === file).hash, hotfixBlob);

    execFileSync('tar', ['-xzf', release.archive, '-C', dir]);

    // Positive: hotfixed file verifies against the composite manifest.
    fs.writeFileSync(path.join(dir, file), execFileSync('git', ['show', hotfixBlob], { cwd: repo }));
    assert.equal(verifyFiles(dir, manifest, base), true);

    // Negative: the raw (un-composited) manifest still lists the pre-hotfix blob → differs.
    assert.throws(() => verifyFiles(dir, JSON.parse(raw), base), /differs/);

    // Negative: tampering the hotfix content fails the composite verification.
    fs.appendFileSync(path.join(dir, file), '\n// tampered');
    assert.throws(() => verifyFiles(dir, manifest, base), /differs/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
test('probe startup runs index safety regression before launching any PM2 API', () => {
  const source = fs.readFileSync(path.join(__dirname, 'deploy-api-guarded.cjs'), 'utf8');
  const probe = source.slice(source.indexOf('async function startProbe'), source.indexOf('async function main'));
  assert.ok(probe.indexOf('await loadArrivalRuntimeEvidence(apps, currentRoot, currentEnv)') >= 0);
  assert.ok(probe.indexOf('await loadArrivalRuntimeEvidence(apps, currentRoot, currentEnv)') <
    probe.indexOf('assertWorkerTopology(apps)'));
  assert.ok(probe.indexOf("['--test', 'server/scripts/apiStartupNoIndexDdl.test.cjs']") <
    probe.indexOf("spawnSync('pm2'"));
  assert.ok(probe.includes("env.API_HOST = '127.0.0.1'"));
  assert.ok(probe.includes("for (const flag of DISABLED_API_FLAGS) env[flag] = '0'"));
  assert.doesNotMatch(source, /pm2\(\['(?:restart|reload)'/);
});
test('HTTP gates are GET-only, validate DB health and require existing Ops auth', async () => {
  const original = global.fetch;
  const seen = [];
  global.fetch = async (url, options) => {
    assert.equal(options.method, undefined);
    assert.equal(options.headers.connection, 'close');
    seen.push(url);
    let body = { success: true };
    if (url.includes('/api/health')) body = { status: 'OK', database: 'connected' };
    if (url.includes('checkout-capabilities')) {
      body = {
        success: true,
        contractVersion: 2,
        paymentContractVersion: 'checkout-payment-v2-recovery-2',
        checkoutSessionV2: true,
        finalizeIntentPersist: true,
        finalizeIntentRequiredForPi: true,
        applicationRelease: 'a'.repeat(40)
      };
    }
    if (url.includes('/api/availability')) body.data = { cabins: [] };
    if (url.includes('/api/ops/session')) body.data = { authenticated: true };
    if (url.includes('/api/ops/readiness/summary')) body.data = { readinessByModule: {} };
    return { ok: true, json: async () => body };
  };
  try {
    await assert.rejects(checkHttp(5001, null), /authorized Ops token/);
    await checkHttp(5001, 'test-token', 'a'.repeat(40));
    assert.equal(seen.length, 6);
    assert.ok(seen.every(url => !url.includes('/quote')));
    await assert.rejects(checkHttp(5001, 'test-token', 'b'.repeat(40)), /endpoint gate/);
  } finally {
    global.fetch = original;
  }
});

test('HTTP capabilities gate refuses missing finalize flags', async () => {
  const original = global.fetch;
  global.fetch = async (url) => {
    let body = { success: true };
    if (url.includes('/api/health')) body = { status: 'OK', database: 'connected' };
    if (url.includes('checkout-capabilities')) {
      body = {
        success: true,
        contractVersion: 2,
        paymentContractVersion: 'checkout-payment-v2-recovery-2',
        checkoutSessionV2: true,
        finalizeIntentPersist: false,
        finalizeIntentRequiredForPi: true,
        applicationRelease: 'a'.repeat(40)
      };
    }
    if (url.includes('/api/availability')) body.data = { cabins: [] };
    if (url.includes('/api/ops/session')) body.data = { authenticated: true };
    if (url.includes('/api/ops/readiness/summary')) body.data = { readinessByModule: {} };
    return { ok: true, json: async () => body };
  };
  try {
    await assert.rejects(checkHttp(5001, 'test-token', 'a'.repeat(40)), /endpoint gate/);
  } finally {
    global.fetch = original;
  }
});

test('release payment contract is read from the probed release, not hardcoded', async () => {
  const directories = [];
  const makeRoot = (source = null) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'release-contract-'));
    directories.push(root);
    if (source !== null) {
      fs.mkdirSync(path.join(root, 'shared/payments'), { recursive: true });
      fs.writeFileSync(path.join(root, 'shared/payments/productionPaymentContract.js'), source);
    }
    return root;
  };
  try {
    assert.equal(
      await releasePaymentContract(makeRoot("export const PRODUCTION_PAYMENT_CONTRACT_VERSION = 'checkout-payment-v2-finalize-1';\n")),
      'checkout-payment-v2-finalize-1'
    );
    assert.equal(
      await releasePaymentContract(makeRoot("export const PRODUCTION_PAYMENT_CONTRACT_VERSION = 'checkout-payment-v2-recovery-2';\n")),
      'checkout-payment-v2-recovery-2'
    );
    await assert.rejects(() => releasePaymentContract(makeRoot()), /payment contract module could not be loaded/);
    await assert.rejects(() => releasePaymentContract(makeRoot('export const other = true;\n')), /missing or malformed/);
  } finally {
    for (const directory of directories) fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('HTTP capabilities gate accepts the rollback release contract but rejects skew', async () => {
  const original = global.fetch;
  global.fetch = async (url) => {
    let body = { success: true };
    if (url.includes('/api/health')) body = { status: 'OK', database: 'connected' };
    if (url.includes('checkout-capabilities')) {
      body = {
        success: true,
        contractVersion: 2,
        paymentContractVersion: 'checkout-payment-v2-finalize-1',
        checkoutSessionV2: true,
        finalizeIntentPersist: true,
        finalizeIntentRequiredForPi: true,
        applicationRelease: 'a'.repeat(40)
      };
    }
    if (url.includes('/api/availability')) body.data = { cabins: [] };
    if (url.includes('/api/ops/session')) body.data = { authenticated: true };
    if (url.includes('/api/ops/readiness/summary')) body.data = { readinessByModule: {} };
    return { ok: true, json: async () => body };
  };
  try {
    await checkHttp(5002, 'test-token', 'a'.repeat(40), 'checkout-payment-v2-finalize-1');
    await assert.rejects(
      () => checkHttp(5002, 'test-token', 'a'.repeat(40), 'checkout-payment-v2-recovery-2'),
      /endpoint gate/
    );
    await assert.rejects(() => checkHttp(5002, 'test-token', 'a'.repeat(40)), /endpoint gate/);
  } finally {
    global.fetch = original;
  }
});

test('deploy links a fresh release and a rollback to the same uploads store', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-uploads-'));
  const shared = path.join(root, 'shared');
  fs.mkdirSync(shared);
  fs.writeFileSync(path.join(shared, 'existing.jpg'), 'KEEP');
  const fresh = path.join(root, 'fresh');
  const rollback = path.join(root, 'rollback');
  fs.mkdirSync(path.join(fresh, 'server'), { recursive: true });
  fs.mkdirSync(path.join(rollback, 'uploads'), { recursive: true });
  fs.writeFileSync(path.join(rollback, 'uploads', 'existing.jpg'), 'KEEP');
  fs.writeFileSync(path.join(rollback, 'uploads', 'rollback-only.jpg'), 'ROLLBACK');
  const reports = linkSharedUploads([rollback, fresh], shared);
  assert.equal(reports.length, 2);
  assert.equal(fs.realpathSync(path.join(fresh, 'uploads')), fs.realpathSync(shared));
  assert.equal(fs.realpathSync(path.join(rollback, 'uploads')), fs.realpathSync(shared));
  assert.equal(fs.readFileSync(path.join(fresh, 'uploads', 'existing.jpg'), 'utf8'), 'KEEP');
  assert.equal(fs.readFileSync(path.join(shared, 'rollback-only.jpg'), 'utf8'), 'ROLLBACK');
  fs.writeFileSync(path.join(fresh, 'uploads', 'later.jpg'), 'LATER');
  assert.equal(fs.readFileSync(path.join(rollback, 'uploads', 'later.jpg'), 'utf8'), 'LATER');
});

test('Valley winter Release A: arrival worker moved to a new release directory is accepted unchanged', () => {
  const NEW_ROOT = '/home/illoc/releases/api-dce456f0000000000000000000000000000000000';
  const OLD_ROOT = '/home/illoc/releases/api-cb1b11e3-arrival';
  const moved = fixture();
  const arrival = moved.apps.find(app => app.name === 'driftdwells-arrival-automation-worker');
  arrival.pm2_env.pm_exec_path = `${NEW_ROOT}/server/scripts/runArrivalAutomationWorker.js`;
  assert.equal(assertWorkerTopology(moved.apps).length, 6);
  assert.equal(validateTopology(moved).length, 6);

  // The checks are not weakened: old and new arrival workers together are refused,
  const both = fixture([{ name: 'driftdwells-arrival-automation-worker-old',
    exec: `${OLD_ROOT}/server/scripts/runArrivalAutomationWorker.js` }]);
  assert.throws(() => assertWorkerTopology(both.apps), /missing or duplicated: arrival/);
  // and so are wrong worker flags or missing runtime health on the new release.
  const flags = fixture();
  const flagged = flags.apps.find(app => app.name === 'driftdwells-arrival-automation-worker');
  flagged.pm2_env.pm_exec_path = `${NEW_ROOT}/server/scripts/runArrivalAutomationWorker.js`;
  flagged.pm2_env.ARRIVAL_EMAIL_V2 = '0';
  assert.throws(() => assertWorkerTopology(flags.apps));
  const unhealthy = fixture();
  const stale = unhealthy.apps.find(app => app.name === 'driftdwells-arrival-automation-worker');
  stale.pm2_env.pm_exec_path = `${NEW_ROOT}/server/scripts/runArrivalAutomationWorker.js`;
  delete stale.arrivalHealth;
  assert.throws(() => assertWorkerTopology(unhealthy.apps));
});

test('REBOOK keep-enabled mode carries the gate across deploys, including a restored rollback', () => {
  assert.equal(rebookGateForStart('candidate', { keepRebookEnabled: true }), 'true');
  assert.equal(rebookGateForStart('rollback', { keepRebookEnabled: true }), 'true');
  assert.equal(rebookGateForStart('rollback', { enableRebookOnCutover: true }), 'false');
  assert.equal(rebookGateForStart('rollback', { disableRebook: true }), 'false');
  assert.equal(rebookGateForStart('candidate', { disableRebook: true }), 'false');
  const root = path.resolve(__dirname, '../..');
  const prepared = (currentGate) => ({
    current: { sha: 'a'.repeat(40), root, app: { pm2_env: { REBOOK_ENABLED: currentGate } } },
    candidate: { sha: 'c'.repeat(40), root, env: { REBOOK_ENABLED: 'false' } },
    rollback: { sha: 'a'.repeat(40), root, env: { REBOOK_ENABLED: 'false' } }
  });
  // A different (newer) candidate release is allowed in keep mode.
  assert.doesNotThrow(() => assertRebookGatePlan({ keepRebookEnabled: true }, prepared('true')));
  // Keep only what is already enabled.
  assert.throws(() => assertRebookGatePlan({ keepRebookEnabled: true }, prepared('false')), /requires the current API/);
  assert.throws(() => assertRebookGatePlan({ keepRebookEnabled: true }, prepared(undefined)), /requires the current API/);
  // Probes must stay closed.
  const openProbe = prepared('true');
  openProbe.rollback.env.REBOOK_ENABLED = 'true';
  assert.throws(() => assertRebookGatePlan({ keepRebookEnabled: true }, openProbe), /gate-disabled/);
});

test('REBOOK keep-enabled mode requires the ownership protocol in the candidate release', () => {
  const fs = require('fs');
  const os = require('os');
  const fake = fs.mkdtempSync(path.join(os.tmpdir(), 'rebook-keep-'));
  fs.mkdirSync(path.join(fake, 'server/models'), { recursive: true });
  fs.mkdirSync(path.join(fake, 'server/services/stayChange'), { recursive: true });
  fs.writeFileSync(path.join(fake, 'server/models/Booking.js'), 'module.exports = {};');
  fs.writeFileSync(path.join(fake, 'server/services/stayChange/rebookStayChangeService.js'), 'module.exports = {};');
  try {
    const good = path.resolve(__dirname, '../..');
    assert.throws(() => assertRebookGatePlan({ keepRebookEnabled: true }, {
      current: { app: { pm2_env: { REBOOK_ENABLED: 'true' } } },
      candidate: { root: fake, env: { REBOOK_ENABLED: 'false' } },
      rollback: { root: good, env: { REBOOK_ENABLED: 'false' } }
    }), /ownership CAS protocol/);
    // A rollback release without the protocol must never be restored enabled.
    assert.throws(() => assertRebookGatePlan({ keepRebookEnabled: true }, {
      current: { app: { pm2_env: { REBOOK_ENABLED: 'true' } } },
      candidate: { root: good, env: { REBOOK_ENABLED: 'false' } },
      rollback: { root: fake, env: { REBOOK_ENABLED: 'false' } }
    }), /ownership CAS protocol/);
  } finally {
    fs.rmSync(fake, { recursive: true, force: true });
  }
});

test('an enabled REBOOK gate is never turned off silently; explicit disable is preserved', () => {
  const root = path.resolve(__dirname, '../..');
  const prepared = (currentGate) => ({
    current: { root, app: { pm2_env: { REBOOK_ENABLED: currentGate } } },
    candidate: { root, env: { REBOOK_ENABLED: 'false' } },
    rollback: { root, env: { REBOOK_ENABLED: 'false' } }
  });
  assert.throws(() => assertRebookGatePlan({}, prepared('true')), /must set keepRebookEnabled or disableRebook/);
  assert.doesNotThrow(() => assertRebookGatePlan({ disableRebook: true }, prepared('true')));
  assert.equal(rebookGateForStart('candidate', { disableRebook: true }), 'false');
  // Disabled stays disabled by default; explicit disable of a disabled gate is harmless.
  assert.doesNotThrow(() => assertRebookGatePlan({}, prepared('false')));
  assert.doesNotThrow(() => assertRebookGatePlan({ disableRebook: true }, prepared('false')));
});

test('REBOOK gate modes are booleans and mutually exclusive', () => {
  assert.doesNotThrow(() => validateRebookGatePlan({}));
  assert.doesNotThrow(() => validateRebookGatePlan({ keepRebookEnabled: false, disableRebook: true }));
  assert.throws(() => validateRebookGatePlan({ keepRebookEnabled: 'yes' }), /must be a boolean/);
  for (const plan of [
    { enableRebookOnCutover: true, keepRebookEnabled: true },
    { keepRebookEnabled: true, disableRebook: true },
    { enableRebookOnCutover: true, disableRebook: true }
  ]) {
    assert.throws(() => validateRebookGatePlan(plan), /Only one of/);
  }
});

test('keep-enabled cutover starts the candidate enabled and a failed cutover restores the enabled previous state', async () => {
  const plan = { keepRebookEnabled: true };
  const events = [];
  const io = {
    preflight: async () => {}, checkpoint: async () => {},
    stop: async (id) => events.push(['stop', id]),
    remove: async (id) => events.push(['remove', id]),
    start: async (role) => { events.push(['start', role, rebookGateForStart(role, plan)]); return role === 'candidate' ? 90 : 91; },
    verify: async (id) => { if (id === 90) throw new Error('candidate unhealthy'); },
    monitor: async () => {}, checkWorkers: async () => {}, currentHealthy: async () => false, save: async () => {}
  };
  await assert.rejects(() => cutover(io, { currentId: 1, candidateId: 2, rollbackId: 3 }), /verified rollback restored/);
  assert.deepEqual(events.filter(e => e[0] === 'start'), [['start', 'candidate', 'true'], ['start', 'rollback', 'true']]);
  const first = [];
  const firstPlan = { enableRebookOnCutover: true };
  await assert.rejects(() => cutover({ ...io,
    stop: async () => {}, remove: async () => {},
    start: async (role) => { first.push([role, rebookGateForStart(role, firstPlan)]); return role === 'candidate' ? 90 : 91; }
  }, { currentId: 1, candidateId: 2, rollbackId: 3 }), /verified rollback restored/);
  assert.deepEqual(first, [['candidate', 'true'], ['rollback', 'false']], 'first enablement still rolls back disabled');
});

test('keep mode refuses candidate or rollback releases without the cross-type settlement rules (review N1)', () => {
  const fs = require('fs');
  const os = require('os');
  const good = path.resolve(__dirname, '../..');
  const old = fs.mkdtempSync(path.join(os.tmpdir(), 'rebook-pre119-'));
  fs.mkdirSync(path.join(old, 'server/models'), { recursive: true });
  fs.mkdirSync(path.join(old, 'server/services/stayChange'), { recursive: true });
  fs.copyFileSync(path.join(good, 'server/models/Booking.js'), path.join(old, 'server/models/Booking.js'));
  // Ownership fence and write gate present, settlement rules absent (pre-#119 shape).
  const service = fs.readFileSync(path.join(good, 'server/services/stayChange/rebookStayChangeService.js'), 'utf8')
    .replace(/resolveRebookSettlement/g, 'legacySettlement')
    .replace(/REASSIGNMENT_DIFFERENCE_OUTSTANDING/g, 'LEGACY')
    .replace(/OPTIONAL_FINGERPRINT_KEYS/g, 'LEGACY_KEYS');
  fs.writeFileSync(path.join(old, 'server/services/stayChange/rebookStayChangeService.js'), service);
  try {
    assert.doesNotThrow(() => verifyOwnershipRelease(old), 'fixture keeps the ownership fence');
    const prepared = (candidateRoot, rollbackRoot) => ({
      current: { env: { REBOOK_ENABLED: 'true' }, app: { pm2_env: { REBOOK_ENABLED: 'true' } } },
      candidate: { root: candidateRoot, env: { REBOOK_ENABLED: 'false' } },
      rollback: { root: rollbackRoot, env: { REBOOK_ENABLED: 'false' } }
    });
    assert.throws(() => assertRebookGatePlan({ keepRebookEnabled: true }, prepared(good, old)), /settlement rules/);
    assert.throws(() => assertRebookGatePlan({ keepRebookEnabled: true }, prepared(old, good)), /settlement rules/);
    assert.doesNotThrow(() => assertRebookGatePlan({ keepRebookEnabled: true }, prepared(good, good)));
  } finally {
    fs.rmSync(old, { recursive: true, force: true });
  }
});

test('current gate state uses the effective environment, including .env (review N2)', () => {
  const root = path.resolve(__dirname, '../..');
  const prepared = {
    current: { root, env: { REBOOK_ENABLED: 'true' }, app: { pm2_env: {} } },
    candidate: { root, env: { REBOOK_ENABLED: 'false' } },
    rollback: { root, env: { REBOOK_ENABLED: 'false' } }
  };
  assert.throws(() => assertRebookGatePlan({}, prepared), /must set keepRebookEnabled or disableRebook/);
  assert.doesNotThrow(() => assertRebookGatePlan({ keepRebookEnabled: true }, prepared));
});

// ---------------------------------------------------------------------------
// Owner-reconciled REBOOK history (first enablement with existing records)
// ---------------------------------------------------------------------------

function reconciledHistory(overrides = {}) {
  const sc = { _id: 'aaaaaaaaaaaaaaaaaaaaaaaa', status: 'completed', bookingId: 'bbbbbbbbbbbbbbbbbbbbbbbb', targetBookingId: 'cccccccccccccccccccccccc' };
  return {
    stayChanges: [sc],
    fencedSources: [{ _id: sc.bookingId, status: 'cancelled', rebookSourceOwnerId: sc._id,
      cancellationSettlement: { outcome: 'rebooked_or_moved', replacementBookingId: sc.targetBookingId } }],
    replacements: [{ _id: sc.targetBookingId, status: 'confirmed', settledByStayChangeId: sc._id }],
    settledReplacementCount: 1,
    openReviewItems: 0,
    ...overrides
  };
}

test('reconciled REBOOK list is explicit, enable-only and well formed', () => {
  assert.doesNotThrow(() => validateReconciledRebookPlan({}));
  assert.doesNotThrow(() => validateReconciledRebookPlan({ enableRebookOnCutover: true, reconciledRebookStayChangeIds: ['aaaaaaaaaaaaaaaaaaaaaaaa'] }));
  assert.throws(() => validateReconciledRebookPlan({ keepRebookEnabled: true, reconciledRebookStayChangeIds: ['aaaaaaaaaaaaaaaaaaaaaaaa'] }), /only valid with enableRebookOnCutover/);
  for (const ids of [[], ['nope'], 'aaaaaaaaaaaaaaaaaaaaaaaa', ['aaaaaaaaaaaaaaaaaaaaaaaa', 'aaaaaaaaaaaaaaaaaaaaaaaa']]) {
    assert.throws(() => validateReconciledRebookPlan({ enableRebookOnCutover: true, reconciledRebookStayChangeIds: ids }), /non-empty list/);
  }
});

test('only the exact verified historical REBOOK records pass first enablement', () => {
  const plan = { enableRebookOnCutover: true, reconciledRebookStayChangeIds: ['aaaaaaaaaaaaaaaaaaaaaaaa'] };
  assert.doesNotThrow(() => assertRebookHistoryReconciled(plan, reconciledHistory()));
  // An extra, unlisted operation.
  const extra = reconciledHistory();
  extra.stayChanges.push({ _id: 'dddddddddddddddddddddddd', status: 'completed', bookingId: 'e'.repeat(24), targetBookingId: 'f'.repeat(24) });
  assert.throws(() => assertRebookHistoryReconciled(plan, extra), /does not match the reconciled list/);
  // A listed id that does not exist.
  assert.throws(() => assertRebookHistoryReconciled({ ...plan, reconciledRebookStayChangeIds: ['9'.repeat(24)] }, reconciledHistory()), /does not match/);
  // Not completed / broken links / extra fence / open review item.
  const cases = [
    h => { h.stayChanges[0].status = 'committed'; },
    h => { h.fencedSources[0].rebookSourceOwnerId = '1'.repeat(24); },
    h => { h.fencedSources[0].status = 'confirmed'; },
    h => { h.fencedSources[0].cancellationSettlement.outcome = 'payment_retained'; },
    h => { h.fencedSources[0].cancellationSettlement.replacementBookingId = '2'.repeat(24); },
    h => { h.replacements[0].settledByStayChangeId = '3'.repeat(24); },
    h => { h.replacements = []; },
    h => { h.fencedSources.push({ _id: '4'.repeat(24), rebookSourceOwnerId: '5'.repeat(24) }); },
    h => { h.openReviewItems = 1; },
    h => { h.settledReplacementCount = 2; } // duplicate replacement (review nit 1)
  ];
  for (const mutate of cases) {
    const h = reconciledHistory();
    mutate(h);
    assert.throws(() => assertRebookHistoryReconciled(plan, h));
  }
});

test('enablement with history still fails closed unless the history is reconciled', () => {
  const root = path.resolve(__dirname, '../..');
  const app = { pm2_env: { REBOOK_ENABLED: 'false' } };
  const prepared = {
    current: { sha: 'a'.repeat(40), root, app },
    candidate: { sha: 'a'.repeat(40), root, env: { REBOOK_ENABLED: 'false' } },
    rollback: { sha: 'a'.repeat(40), root, env: { REBOOK_ENABLED: 'false' } }
  };
  const counts = { rebookChanges: 1, sourceOwners: 1 };
  assert.throws(() => assertRebookEnablementReady({ enableRebookOnCutover: true }, prepared, counts), /manual reconciliation/);
  const plan = { enableRebookOnCutover: true, reconciledRebookStayChangeIds: ['aaaaaaaaaaaaaaaaaaaaaaaa'] };
  assert.throws(() => assertRebookEnablementReady(plan, prepared, counts, null), /manual reconciliation/);
  assert.doesNotThrow(() => assertRebookEnablementReady(plan, prepared, counts, reconciledHistory()));
  // Stale list with no history (review nit 3).
  assert.throws(() => assertRebookEnablementReady(plan, prepared, { rebookChanges: 0, sourceOwners: 0 }, null), /stale list/);
});

test('REBOOK history read is read-only (find/countDocuments only)', async () => {
  const calls = [];
  const connection = { collection(name) { return {
    find: (filter, opts) => { calls.push(['find', name, filter]); return { toArray: async () => (name === 'staychanges' ? [{ _id: 'x', targetBookingId: 't' }] : []) }; },
    countDocuments: async filter => { calls.push(['count', name, filter]); return 0; }
  }; } };
  const h = await readRebookHistory(connection);
  assert.equal(h.stayChanges.length, 1);
  assert.ok(calls.every(([op]) => ['find', 'count'].includes(op)));
});

