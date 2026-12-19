'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawn } = require('node:child_process');
const {
  planWorkerReleaseSync,
  applyPlan,
  sanitizeEnv,
  verifyAppliedTopology,
  observeProcess
} = require('./sync-worker-releases.cjs');

const SHA = '1234567890abcdef1234567890abcdef12345678';
const observed = row => ({ pid: row.pid, cwd: row.pm2_env.pm_cwd,
  script: row.pm2_env.pm_exec_path, pmId: row.pm2_env.pm_id, name: row.name });
const OLD_SHA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const ROOT = `/home/illoc/releases/api-${SHA.slice(0, 7)}-arrival`;

function app({ id, name, exec, status = 'online', flags = {} }) {
  return {
    name,
    pid: id + 1000,
    pm2_env: {
      pm_id: id,
      name,
      status,
      pm_exec_path: exec,
      pm_cwd: exec.slice(0, exec.lastIndexOf('/server/')) + '/server',
      ...flags
    }
  };
}

function cleanApps() {
  return [
    app({
      id: 1,
      name: 'driftdwells-production',
      exec: `${ROOT}/server/server.js`,
      flags: { APP_RELEASE: SHA }
    }),
    app({
      id: 24,
      name: 'driftdwells-finalize-worker',
      exec: `${ROOT}/server/scripts/runCheckoutFinalizationWorker.js`,
      flags: { FINALIZE_JOB_EXECUTE: '1' }
    }),
    app({
      id: 100,
      name: 'driftdwells-arrival-automation-worker',
      exec: `${ROOT}/server/scripts/runArrivalAutomationWorker.js`,
      flags: {
        ARRIVAL_EMAIL_V2: '1',
        ARRIVAL_AUTOMATION_V2: '1',
        ARRIVAL_ACCESS_EMAIL_V2: '1',
        MESSAGE_SCHEDULER_WORKER_ENABLED: '1',
        MESSAGE_DISPATCHER_ENABLED: '0',
        MESSAGE_ORCHESTRATOR_ENABLED: '0'
      }
    }),
    app({
      id: 93,
      name: 'driftdwells-confirmation-worker',
      exec: `${ROOT}/server/scripts/runBookingConfirmationDeliveryWorker.js`,
      flags: {
        BOOKING_CONFIRMATION_DELIVERY_WORKER_ENABLED: '1',
        ARRIVAL_EMAIL_V2: '0',
        ARRIVAL_AUTOMATION_V2: '0'
      }
    }),
    app({
      id: 32,
      name: 'driftdwells-paid-checkout-reconciler',
      exec: `${ROOT}/server/scripts/runPaidCheckoutReconciler.js`
    }),
    app({
      id: 4,
      name: 'driftdwells-accommodation-hold-expiry-worker',
      exec: `${ROOT}/server/scripts/runAccommodationCheckoutHoldExpiryWorker.js`
    }),
    app({
      id: 5,
      name: 'driftdwells-split-payment-collection-worker',
      exec: `${ROOT}/server/scripts/runSplitPaymentCollectionWorker.js`,
      flags: { SPLIT_PAYMENT_COLLECTION_WORKER_ENABLED: 'true' }
    })
  ];
}

const readSha = (root) =>
  root === ROOT ? { source: 'release.manifest.json', sha: SHA } : null;

test('synchronized release passes with no actions', () => {
  const plan = planWorkerReleaseSync({
    apps: cleanApps(),
    targetSha: SHA,
    releaseRoot: ROOT,
    readSha, processObserver: observed
  });
  assert.equal(plan.ok, true, JSON.stringify(plan.issues));
  assert.equal(plan.actions.filter((action) => action.action === 'repoint').length, 0);
});

test('up-to-date requires the exact role executable, cwd and independently observed PID identity', () => {
  for (const mutate of [
    row => { row.pm2_env.pm_exec_path = `${ROOT}/server/scripts/unrelated.js`; },
    row => { row.pm2_env.pm_cwd = '/wrong/server'; },
    row => { row.pid = 0; },
    row => { row.pm2_env.pm_id = null; }
  ]) {
    const apps = cleanApps();
    mutate(apps[1]);
    const plan = planWorkerReleaseSync({ apps, targetSha: SHA, releaseRoot: ROOT,
      readSha, processObserver: observed });
    assert.equal(plan.actions[0].action, 'repoint');
    assert.ok(verifyAppliedTopology({ apps, releaseRoot: ROOT, processObserver: observed })
      .some(issue => issue.role === 'finalize'));
  }
  const apps = cleanApps();
  assert.equal(planWorkerReleaseSync({ apps, targetSha: SHA, releaseRoot: ROOT,
    readSha, processObserver: () => null }).actions[0].action, 'repoint');
  assert.ok(verifyAppliedTopology({ apps, releaseRoot: ROOT, processObserver: () => null })
    .some(issue => issue.code === 'WORKER_PROCESS_IDENTITY_MISMATCH'));
  for (const mismatch of [{ pmId: 999 }, { name: 'unrelated-worker' }, { script: `${ROOT}/server/scripts/other.js` }]) {
    const processObserver = row => ({ ...observed(row), ...mismatch });
    assert.equal(planWorkerReleaseSync({ apps, targetSha: SHA, releaseRoot: ROOT,
      readSha, processObserver }).actions[0].action, 'repoint');
    assert.ok(verifyAppliedTopology({ apps, releaseRoot: ROOT, processObserver })
      .some(issue => issue.code === 'WORKER_PROCESS_IDENTITY_MISMATCH'));
  }
});

test('real /proc identity survives a PM2-style truncated process title', async () => {
  const exec = path.join(ROOT, 'server/scripts/runCheckoutFinalizationWorker.js');
  const cwd = process.cwd();
  const app = { name: 'driftdwells-finalize-worker',
    pm2_env: { pm_id: 73, pm_exec_path: exec, pm_cwd: cwd } };
  const child = spawn(process.execPath, ['-e',
    "process.title='node /home/illoc/releases/api-prior-aaaaaaa/server/scripts/runCh';setInterval(()=>{},1000)"],
  { cwd, env: { ...process.env, pm_id: '73', name: app.name, pm_exec_path: exec, pm_cwd: cwd } });
  app.pid = child.pid;
  try {
    let identity;
    for (let attempt = 0; attempt < 30; attempt += 1) {
      identity = observeProcess(app);
      if (identity?.script === exec) break;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.deepEqual(identity, { pid: child.pid, cwd, script: exec, pmId: 73, name: app.name });
  } finally {
    child.kill();
    await new Promise(resolve => child.once('exit', resolve));
  }
});

test('a source-repo worker pin is repointed, finalize role first', () => {
  const apps = cleanApps();
  const split = apps.find((row) => row.name.includes('split-payment'));
  split.pm2_env.pm_exec_path =
    '/home/illoc/apps/driftdwells-booking-portal/server/scripts/runSplitPaymentCollectionWorker.js';
  const plan = planWorkerReleaseSync({
    apps,
    targetSha: SHA,
    releaseRoot: ROOT,
    readSha
  });
  assert.equal(plan.ok, true, JSON.stringify(plan.issues));
  const repoint = plan.actions.find((action) => action.role === 'split-payment-collection');
  assert.equal(repoint.action, 'repoint');
  assert.equal(repoint.reason, 'source_repo_pin');
  assert.equal(plan.actions[0].role, 'finalize');
});

test('API not on the target release blocks worker sync', () => {
  const apps = cleanApps();
  apps[0].pm2_env.APP_RELEASE = OLD_SHA;
  const plan = planWorkerReleaseSync({
    apps,
    targetSha: SHA,
    releaseRoot: ROOT,
    readSha
  });
  assert.equal(plan.ok, false);
  assert.ok(plan.issues.some((issue) => issue.code === 'API_RELEASE_NOT_TARGET'));
});

test('release marker mismatch blocks sync', () => {
  const plan = planWorkerReleaseSync({
    apps: cleanApps(),
    targetSha: SHA,
    releaseRoot: ROOT,
    readSha: () => ({ source: 'DEPLOYED_GIT_SHA', sha: OLD_SHA })
  });
  assert.equal(plan.ok, false);
  assert.ok(plan.issues.some((issue) => issue.code === 'RELEASE_SHA_MARKER_MISMATCH'));
});

test('parked arrival flags block sync', () => {
  const apps = cleanApps();
  const arrival = apps.find((row) => row.name.includes('arrival-automation'));
  arrival.pm2_env.ARRIVAL_AUTOMATION_V2 = '0';
  const plan = planWorkerReleaseSync({
    apps,
    targetSha: SHA,
    releaseRoot: ROOT,
    readSha
  });
  assert.equal(plan.ok, false);
  assert.ok(
    plan.issues.some(
      (issue) => issue.code === 'WORKER_FLAG_MISMATCH' && issue.role === 'arrival'
    )
  );
});

function repointAction(role, name, currentExec, targetExec) {
  return {
    role,
    name,
    pmId: 1,
    currentExec,
    targetExec,
    currentCwd: '/old/server',
    targetCwd: '/new/server',
    status: 'online',
    action: 'repoint',
    reason: 'different_release'
  };
}

function fakePm2Runtime({ workers, failOnStart = new Set(), failOnDelete = new Set(), startAs = new Map(), failOnExecOnce = new Set() } = {}) {
  const state = new Map();
  for (const w of workers) {
    state.set(w.name, { name: w.name, pm2_env: { pm_exec_path: w.exec, pm_cwd: w.cwd || '/old/server', status: 'online' } });
  }
  const calls = [];
  const pm2Exec = (file, args) => {
    calls.push([...args]);
    const [cmd, ...rest] = args;
    if (cmd === 'delete') {
      const name = rest[0];
      if (failOnDelete.has(name)) {
        failOnDelete.delete(name);
        throw new Error(`simulated pm2 delete failure: ${name}`);
      }
      state.delete(name);
      return '';
    }
    if (cmd === 'start') {
      const exec = rest[0];
      const nameIdx = rest.indexOf('--name');
      const name = rest[nameIdx + 1];
      const cwdIdx = rest.indexOf('--cwd');
      const cwd = rest[cwdIdx + 1];
      if (failOnStart.has(name)) {
        // Fail exactly once (the repoint) so the subsequent restore can succeed.
        failOnStart.delete(name);
        throw new Error(`simulated pm2 start failure: ${name}`);
      }
      if (failOnExecOnce.has(exec)) {
        failOnExecOnce.delete(exec);
        throw new Error(`simulated pm2 start failure for executable: ${exec}`);
      }
      let actualExec = exec;
      if (startAs.has(name)) {
        // Apply once: the repoint lands on the wrong path (partial startup);
        // a subsequent restore for the same name uses the real executable.
        actualExec = startAs.get(name);
        startAs.delete(name);
      }
      state.set(name, { name, pm2_env: { pm_exec_path: actualExec, pm_cwd: cwd, status: 'online' } });
      return '';
    }
    return '';
  };
  const listWorkers = () => Array.from(state.values());
  return { pm2Exec, listWorkers, state, calls };
}

test('applyPlan repoints each worker to its target executable and returns results', () => {
  const oldRoot = '/old/release/server/scripts';
  const newRoot = '/new/release/server/scripts';
  const plan = {
    actions: [
      repointAction('finalize', 'driftdwells-finalize-worker', `${oldRoot}/runCheckoutFinalizationWorker.js`, `${newRoot}/runCheckoutFinalizationWorker.js`),
      repointAction('paid-checkout-reconciler', 'driftdwells-paid-checkout-reconciler', `${oldRoot}/runPaidCheckoutReconciler.js`, `${newRoot}/runPaidCheckoutReconciler.js`)
    ]
  };
  const { pm2Exec, listWorkers, state } = fakePm2Runtime({
    workers: plan.actions.map((a) => ({ name: a.name, exec: a.currentExec }))
  });

  const results = applyPlan(plan, { apps: [], pm2Exec, listWorkers });

  assert.equal(results.filter((r) => r.outcome === 'restarted').length, 2);
  assert.equal(state.get('driftdwells-finalize-worker').pm2_env.pm_exec_path, plan.actions[0].targetExec);
  assert.equal(state.get('driftdwells-paid-checkout-reconciler').pm2_env.pm_exec_path, plan.actions[1].targetExec);
});

test('applyPlan restores the failed role and unwinds prior repoints on partial failure', () => {
  const oldRoot = '/old/release/server/scripts';
  const newRoot = '/new/release/server/scripts';
  const finalize = repointAction('finalize', 'driftdwells-finalize-worker', `${oldRoot}/runCheckoutFinalizationWorker.js`, `${newRoot}/runCheckoutFinalizationWorker.js`);
  const reconciler = repointAction('paid-checkout-reconciler', 'driftdwells-paid-checkout-reconciler', `${oldRoot}/runPaidCheckoutReconciler.js`, `${newRoot}/runPaidCheckoutReconciler.js`);
  const arrival = repointAction('arrival', 'driftdwells-arrival-automation-worker', `${oldRoot}/runArrivalAutomationWorker.js`, `${newRoot}/runArrivalAutomationWorker.js`);
  const plan = { actions: [finalize, reconciler, arrival] };

  const { pm2Exec, listWorkers, state } = fakePm2Runtime({
    workers: plan.actions.map((a) => ({ name: a.name, exec: a.currentExec })),
    failOnStart: new Set(['driftdwells-paid-checkout-reconciler'])
  });

  assert.throws(() => applyPlan(plan, { apps: [], pm2Exec, listWorkers }), /simulated pm2 start failure/);

  // Full rollback: every touched role is back on its original executable.
  assert.equal(state.get('driftdwells-finalize-worker').pm2_env.pm_exec_path, finalize.currentExec);
  assert.equal(state.get('driftdwells-paid-checkout-reconciler').pm2_env.pm_exec_path, reconciler.currentExec);
  assert.equal(state.get('driftdwells-arrival-automation-worker').pm2_env.pm_exec_path, arrival.currentExec);
});

test('applyPlan leaves unrelated workers untouched', () => {
  const oldRoot = '/old/release/server/scripts';
  const newRoot = '/new/release/server/scripts';
  const reconciler = repointAction('paid-checkout-reconciler', 'driftdwells-paid-checkout-reconciler', `${oldRoot}/runPaidCheckoutReconciler.js`, `${newRoot}/runPaidCheckoutReconciler.js`);
  const plan = { actions: [reconciler] };
  const unrelated = { name: 'driftdwells-arrival-coverage-monitor', exec: '/old/release/server/scripts/runArrivalCoverageMonitor.cjs' };

  const { pm2Exec, listWorkers, state, calls } = fakePm2Runtime({
    workers: [unrelated, { name: reconciler.name, exec: reconciler.currentExec }]
  });

  applyPlan(plan, { apps: [], pm2Exec, listWorkers });

  assert.equal(state.get(unrelated.name).pm2_env.pm_exec_path, unrelated.exec);
  assert.equal(calls.some((args) => args[0] === 'start' && args.includes(unrelated.name)), false);
  assert.equal(calls.some((args) => args[0] === 'delete' && args[0] === 'delete' && args[1] === unrelated.name), false);
});

test('applyPlan rolls back every repointed role when pm2 save fails (persistence within recovery boundary)', () => {
  const oldRoot = '/old/release/server/scripts';
  const newRoot = '/new/release/server/scripts';
  const reconciler = repointAction('paid-checkout-reconciler', 'driftdwells-paid-checkout-reconciler', `${oldRoot}/runPaidCheckoutReconciler.js`, `${newRoot}/runPaidCheckoutReconciler.js`);
  const plan = { actions: [reconciler] };

  const runtime = fakePm2Runtime({
    workers: [{ name: reconciler.name, exec: reconciler.currentExec }]
  });
  const failingSave = (file, args, opts) => {
    if (args[0] === 'save') throw new Error('simulated pm2 save failure');
    return runtime.pm2Exec(file, args, opts);
  };

  assert.throws(
    () => applyPlan(plan, { apps: [], pm2Exec: failingSave, listWorkers: runtime.listWorkers, saveTopology: true }),
    /simulated pm2 save failure/
  );
  // The repointed worker is rolled back to its original executable.
  assert.equal(runtime.state.get(reconciler.name).pm2_env.pm_exec_path, reconciler.currentExec);
});

test('sanitizeEnv preserves role flags and drops legacy GMA + non-env keys', () => {
  const env = sanitizeEnv({
    FINALIZE_JOB_EXECUTE: '1',
    BOOKING_CONFIRMATION_DELIVERY_WORKER_ENABLED: '1',
    SPLIT_PAYMENT_COLLECTION_WORKER_ENABLED: 'true',
    MESSAGE_DISPATCHER_ENABLED: '1',
    MESSAGE_ORCHESTRATOR_ENABLED: '0',
    NODE_APP_INSTANCE: '0',
    camelCaseKey: 'x'
  });
  assert.equal(env.FINALIZE_JOB_EXECUTE, '1');
  assert.equal(env.BOOKING_CONFIRMATION_DELIVERY_WORKER_ENABLED, '1');
  assert.equal(env.SPLIT_PAYMENT_COLLECTION_WORKER_ENABLED, 'true');
  assert.equal('MESSAGE_DISPATCHER_ENABLED' in env, false);
  assert.equal('MESSAGE_ORCHESTRATOR_ENABLED' in env, false);
  assert.equal('NODE_APP_INSTANCE' in env, false);
  assert.equal('camelCaseKey' in env, false);
});

test('verifyAppliedTopology flags offline, wrong-release and flag-mismatch workers', () => {
  const releaseRoot = ROOT;
  // cleanApps() uses ROOT for all exec paths and correct flags.
  const healthy = cleanApps();
  assert.deepEqual(verifyAppliedTopology({ apps: healthy, releaseRoot, processObserver: observed }), []);

  // Offline worker is flagged.
  const offline = cleanApps();
  offline.find((a) => a.name.includes('finalize-worker')).pm2_env.status = 'stopped';
  assert.ok(
    verifyAppliedTopology({ apps: offline, releaseRoot }).some((i) => i.code === 'WORKER_NOT_ONLINE' && i.role === 'finalize')
  );

  // Wrong release executable is flagged.
  const wrongExec = cleanApps();
  wrongExec.find((a) => a.name.includes('finalize-worker')).pm2_env.pm_exec_path = '/other/release/server/scripts/runCheckoutFinalizationWorker.js';
  assert.ok(
    verifyAppliedTopology({ apps: wrongExec, releaseRoot }).some((i) => i.code === 'WORKER_EXEC_OUTSIDE_RELEASE' && i.role === 'finalize')
  );

  // Flag mismatch is flagged.
  const wrongFlag = cleanApps();
  wrongFlag.find((a) => a.name.includes('finalize-worker')).pm2_env.FINALIZE_JOB_EXECUTE = '0';
  assert.ok(
    verifyAppliedTopology({ apps: wrongFlag, releaseRoot }).some((i) => i.code === 'WORKER_FLAG_MISMATCH' && i.role === 'finalize')
  );

  // Missing required role is flagged.
  const missing = cleanApps().filter((a) => !a.name.includes('finalize-worker'));
  assert.ok(
    verifyAppliedTopology({ apps: missing, releaseRoot }).some((i) => i.code === 'WORKER_ROLE_MISSING' && i.role === 'finalize')
  );
});

test('applyPlan handles deletion failure within the rollback boundary', () => {
  const oldRoot = '/old/release/server/scripts';
  const newRoot = '/new/release/server/scripts';
  const reconciler = repointAction('paid-checkout-reconciler', 'driftdwells-paid-checkout-reconciler', `${oldRoot}/runPaidCheckoutReconciler.js`, `${newRoot}/runPaidCheckoutReconciler.js`);
  const plan = { actions: [reconciler] };

  const { pm2Exec, listWorkers, state } = fakePm2Runtime({
    workers: [{ name: reconciler.name, exec: reconciler.currentExec }],
    failOnDelete: new Set(['driftdwells-paid-checkout-reconciler'])
  });

  assert.throws(() => applyPlan(plan, { apps: [], pm2Exec, listWorkers }), /simulated pm2 delete failure/);
  // The original worker is restored (delete failed, then restore re-deleted and restarted it).
  assert.equal(state.get(reconciler.name).pm2_env.pm_exec_path, reconciler.currentExec);
});

test('applyPlan removes a partially started replacement before restoring the original', () => {
  const oldRoot = '/old/release/server/scripts';
  const newRoot = '/new/release/server/scripts';
  const reconciler = repointAction('paid-checkout-reconciler', 'driftdwells-paid-checkout-reconciler', `${oldRoot}/runPaidCheckoutReconciler.js`, `${newRoot}/runPaidCheckoutReconciler.js`);
  const plan = { actions: [reconciler] };

  // The replacement "starts" but lands on a wrong executable path (partial startup).
  const { pm2Exec, listWorkers, state } = fakePm2Runtime({
    workers: [{ name: reconciler.name, exec: reconciler.currentExec }],
    startAs: new Map([['driftdwells-paid-checkout-reconciler', '/wrong/path/runPaidCheckoutReconciler.js']])
  });

  assert.throws(() => applyPlan(plan, { apps: [], pm2Exec, listWorkers }), /still runs/);
  // The partial replacement is gone and the original executable is restored.
  assert.equal(state.get(reconciler.name).pm2_env.pm_exec_path, reconciler.currentExec);
});

test('applyPlan reports every restoration failure explicitly', () => {
  const oldRoot = '/old/release/server/scripts';
  const newRoot = '/new/release/server/scripts';
  const finalize = repointAction('finalize', 'driftdwells-finalize-worker', `${oldRoot}/runCheckoutFinalizationWorker.js`, `${newRoot}/runCheckoutFinalizationWorker.js`);
  const reconciler = repointAction('paid-checkout-reconciler', 'driftdwells-paid-checkout-reconciler', `${oldRoot}/runPaidCheckoutReconciler.js`, `${newRoot}/runPaidCheckoutReconciler.js`);
  const plan = { actions: [finalize, reconciler] };

  const { pm2Exec, listWorkers } = fakePm2Runtime({
    workers: plan.actions.map((a) => ({ name: a.name, exec: a.currentExec })),
    failOnStart: new Set(['driftdwells-paid-checkout-reconciler']),
    // The finalize worker's original executable is now broken, so its restore fails.
    failOnExecOnce: new Set([`${oldRoot}/runCheckoutFinalizationWorker.js`])
  });

  assert.throws(
    () => applyPlan(plan, { apps: [], pm2Exec, listWorkers }),
    /restoration failures: .*driftdwells-finalize-worker/
  );
});
