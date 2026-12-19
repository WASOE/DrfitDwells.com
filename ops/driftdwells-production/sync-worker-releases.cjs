#!/usr/bin/env node
/* eslint-disable no-console */
'use strict';

/**
 * Synchronize every affected PM2 worker to the same versioned release as the
 * live API. Dry-run by default; apply requires explicit confirmation.
 *
 * The API cutover itself is handled by deploy-api-guarded.cjs. This tool runs
 * afterward and repins workers whose executable still lives outside the target
 * release (for example a source-tree pin), so the API and all communication /
 * finalization workers run one reproducible commit.
 *
 * Order is deliberate: the checkout finalization worker ships immediately
 * after the API (it is the path that creates paid bookings), then the arrival
 * worker, confirmation, reconciler and the remaining dedicated roles.
 *
 * Usage:
 *   node sync-worker-releases.cjs --sha <full-40-hex> [--release-root <dir>]
 *   node sync-worker-releases.cjs --sha <sha> --apply --confirm-worker-sync
 */

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const RELEASES_ROOT = '/home/illoc/releases';
const SOURCE_REPO_PREFIX = '/home/illoc/apps/';

const ROLES = Object.freeze([
  {
    id: 'finalize',
    required: true,
    match: /finalize-worker|runCheckoutFinalizationWorker/i,
    script: 'server/scripts/runCheckoutFinalizationWorker.js',
    expectedFlags: { FINALIZE_JOB_EXECUTE: '1' }
  },
  {
    id: 'arrival',
    required: true,
    match: /arrival-automation-worker|runArrivalAutomationWorker/i,
    script: 'server/scripts/runArrivalAutomationWorker.js',
    expectedFlags: {
      ARRIVAL_EMAIL_V2: '1',
      ARRIVAL_AUTOMATION_V2: '1',
      MESSAGE_SCHEDULER_WORKER_ENABLED: '1',
      MESSAGE_DISPATCHER_ENABLED: '0',
      MESSAGE_ORCHESTRATOR_ENABLED: '0'
    }
  },
  {
    id: 'confirmation',
    required: true,
    match: /confirmation-worker|runBookingConfirmationDeliveryWorker/i,
    script: 'server/scripts/runBookingConfirmationDeliveryWorker.js',
    expectedFlags: { BOOKING_CONFIRMATION_DELIVERY_WORKER_ENABLED: '1' }
  },
  {
    id: 'paid-checkout-reconciler',
    required: true,
    match: /paid-checkout-reconciler|runPaidCheckoutReconciler/i,
    script: 'server/scripts/runPaidCheckoutReconciler.js',
    expectedFlags: {}
  },
  {
    id: 'hold-expiry',
    required: true,
    match: /accommodation-hold-expiry|runAccommodationCheckoutHoldExpiryWorker/i,
    script: 'server/scripts/runAccommodationCheckoutHoldExpiryWorker.js',
    expectedFlags: {}
  },
  {
    id: 'split-payment-collection',
    required: true,
    match: /split-payment-collection|runSplitPaymentCollectionWorker/i,
    script: 'server/scripts/runSplitPaymentCollectionWorker.js',
    expectedFlags: { SPLIT_PAYMENT_COLLECTION_WORKER_ENABLED: 'true' }
  },
  {
    id: 'build-enquiry',
    required: false,
    match: /build-enquiry-email-worker|runBuildEnquiryEmailWorker/i,
    script: 'server/scripts/runBuildEnquiryEmailWorker.js',
    expectedFlags: {}
  },
  {
    id: 'cabin-priority',
    required: false,
    match: /cabin-priority-email-worker|runCabinPriorityEmailWorker/i,
    script: 'server/scripts/runCabinPriorityEmailWorker.js',
    expectedFlags: {}
  },
  {
    id: 'corporate-gift',
    required: false,
    match: /corporate-gift-lead-worker|runCorporateGiftLeadWorker/i,
    script: 'server/scripts/runCorporateGiftLeadWorker.js',
    expectedFlags: {}
  },
  {
    id: 'ops-push',
    required: false,
    match: /ops-push-worker|runOpsPushWorker/i,
    script: 'server/scripts/runOpsPushWorker.js',
    expectedFlags: {}
  }
]);

const LEGACY_GMA_FLAGS = ['MESSAGE_DISPATCHER_ENABLED', 'MESSAGE_ORCHESTRATOR_ENABLED'];

function flag(value) {
  return value == null ? '' : String(value).trim();
}

function workerIdentity(app) {
  const env = app?.pm2_env || {};
  return `${app?.name || ''}\0${path.basename(env.pm_exec_path || '')}`;
}

function isApi(app) {
  return /\/server\.js$/.test(app?.pm2_env?.pm_exec_path || '');
}

function isWorker(app) {
  return String(app?.name || '').startsWith('driftdwells') && !isApi(app);
}

function observeProcess(app) {
  const pid = app?.pid;
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  try {
    const cwd = fs.realpathSync(`/proc/${pid}/cwd`);
    // PM2 overwrites argv with a truncated process title. The kernel's
    // startup environment retains the full executable and PM2 identity.
    const entries = fs.readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0')
      .filter(Boolean).map(entry => [entry.slice(0, entry.indexOf('=')), entry.slice(entry.indexOf('=') + 1)]);
    const env = Object.fromEntries(entries);
    return { pid, cwd, script: env.pm_exec_path, pmId: Number(env.pm_id), name: env.name };
  } catch {
    return null;
  }
}

function exactWorker(app, role, root, observer) {
  const env = app.pm2_env || {};
  const exec = path.join(root, role.script);
  const cwd = path.join(root, 'server');
  const observed = observer(app);
  return env.status === 'online' && Number.isSafeInteger(env.pm_id) &&
    Number.isSafeInteger(app.pid) && app.pid > 0 &&
    env.pm_exec_path === exec && env.pm_cwd === cwd &&
    observed?.pid === app.pid && observed?.cwd === cwd && observed?.script === exec &&
    observed?.pmId === env.pm_id && observed?.name === app.name;
}

/**
 * Pure planner. `readSha(root)` is injectable for tests.
 */
function planWorkerReleaseSync({
  apps = [],
  targetSha,
  releaseRoot,
  releasesRoot = RELEASES_ROOT,
  readSha = defaultReadSha,
  processObserver = observeProcess
} = {}) {
  const issues = [];
  const actions = [];
  if (!/^[a-f0-9]{40}$/.test(String(targetSha || ''))) {
    issues.push({ code: 'TARGET_SHA_INVALID', targetSha: targetSha || null });
    return { ok: false, targetSha, releaseRoot, actions, issues };
  }
  if (!releaseRoot) {
    issues.push({ code: 'RELEASE_ROOT_REQUIRED' });
    return { ok: false, targetSha, releaseRoot, actions, issues };
  }
  if (!String(releaseRoot).startsWith(releasesRoot)) {
    issues.push({ code: 'RELEASE_ROOT_OUTSIDE_RELEASES', releaseRoot });
  }
  if (!path.basename(releaseRoot).includes(String(targetSha).slice(0, 7))) {
    issues.push({
      code: 'RELEASE_ROOT_SHA_MISMATCH',
      releaseRoot,
      targetSha
    });
  }
  const rootSha = readSha(releaseRoot);
  if (!rootSha) {
    issues.push({ code: 'RELEASE_SHA_MARKER_MISSING', releaseRoot });
  } else if (
    rootSha.sha !== targetSha &&
    !(String(rootSha.sha).length >= 7 && String(targetSha).startsWith(String(rootSha.sha)))
  ) {
    issues.push({
      code: 'RELEASE_SHA_MARKER_MISMATCH',
      releaseRoot,
      marker: rootSha.sha,
      targetSha
    });
  }

  const apis = apps.filter(isApi);
  if (apis.length !== 1) {
    issues.push({ code: 'API_PROCESS_COUNT', count: apis.length });
  } else {
    const api = apis[0];
    const apiRelease = flag(api.pm2_env?.APP_RELEASE);
    if (!apiRelease) {
      issues.push({ code: 'API_RELEASE_UNKNOWN' });
    } else if (
      apiRelease !== targetSha &&
      !(String(apiRelease).length >= 7 && String(targetSha).startsWith(String(apiRelease)))
    ) {
      issues.push({
        code: 'API_RELEASE_NOT_TARGET',
        apiRelease,
        targetSha,
        hint: 'Cut the API over to this release before syncing workers.'
      });
    }
  }

  const workers = apps.filter(isWorker);
  for (const role of ROLES) {
    const matches = workers.filter((app) => role.match.test(workerIdentity(app)));
    if (matches.length === 0) {
      if (role.required) issues.push({ code: 'WORKER_ROLE_MISSING', role: role.id });
      continue;
    }
    if (matches.length > 1) {
      issues.push({ code: 'WORKER_ROLE_DUPLICATE', role: role.id, matches: matches.length });
      continue;
    }
    const app = matches[0];
    const env = app.pm2_env || {};
    const currentExec = env.pm_exec_path || '';
    const targetExec = path.join(releaseRoot, role.script);
    const action = {
      role: role.id,
      name: app.name,
      pmId: env.pm_id,
      currentExec,
      targetExec,
      currentCwd: env.pm_cwd || null,
      targetCwd: path.join(releaseRoot, 'server'),
      status: env.status || null
    };

    if (String(currentExec).startsWith(SOURCE_REPO_PREFIX)) {
      action.action = 'repoint';
      action.reason = 'source_repo_pin';
    } else if (exactWorker(app, role, releaseRoot, processObserver)) {
      action.action = 'up_to_date';
    } else {
      action.action = 'repoint';
      action.reason = 'different_release';
    }

    if (role.id !== 'arrival') {
      for (const key of LEGACY_GMA_FLAGS) {
        if (flag(env[key]) === '1') {
          action.legacyFlagsToRemove = [...(action.legacyFlagsToRemove || []), key];
        }
      }
    }
    for (const [key, expected] of Object.entries(role.expectedFlags)) {
      if (flag(env[key]) !== expected) {
        issues.push({
          code: 'WORKER_FLAG_MISMATCH',
          role: role.id,
          key,
          expected,
          actual: flag(env[key]) || null
        });
      }
    }
    actions.push(action);
  }

  return {
    ok: issues.length === 0,
    targetSha,
    releaseRoot,
    checkedAt: new Date().toISOString(),
    actions,
    issues
  };
}

function defaultReadSha(root) {
  for (const file of ['DEPLOYED_GIT_SHA', 'RELEASE_SHA']) {
    const full = path.join(root, file);
    if (fs.existsSync(full)) {
      const sha = fs.readFileSync(full, 'utf8').trim();
      if (sha) return { source: file, sha };
    }
  }
  const manifest = path.join(root, 'release.manifest.json');
  if (fs.existsSync(manifest)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(manifest, 'utf8'));
      if (parsed?.sha) return { source: 'release.manifest.json', sha: String(parsed.sha) };
    } catch {
      /* ignore */
    }
  }
  return null;
}

function pm2(args) {
  return execFileSync('pm2', args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
}

function listApps() {
  return JSON.parse(pm2(['jlist']));
}

function waitForOnline(name, listWorkers = listApps, timeoutMs = 30_000) {
  const started = Date.now();
  for (;;) {
    const app = listWorkers().find((row) => row.name === name);
    if (app?.pm2_env?.status === 'online') return app;
    if (Date.now() - started > timeoutMs) {
      throw new Error(`worker ${name} did not reach online within ${timeoutMs}ms`);
    }
    // Small synchronous busy wait is acceptable here: this is a one-shot
    // deployment gate, not a request path.
    execFileSync('sleep', ['1']);
  }
}

/**
 * Keep only environment-style keys from the live PM2 entry. This preserves
 * secrets and role flags without inheriting PM2 internals.
 */
function sanitizeEnv(env = {}) {
  const out = {};
  for (const [key, value] of Object.entries(env)) {
    if (!/^[A-Z][A-Z0-9_]*$/.test(key)) continue;
    if (key === 'NODE_APP_INSTANCE') continue;
    out[key] = value;
  }
  // Legacy GMA flags are inert but must not survive a repin.
  delete out.MESSAGE_DISPATCHER_ENABLED;
  delete out.MESSAGE_ORCHESTRATOR_ENABLED;
  return out;
}

/**
 * Apply a worker-release-sync plan. `pm2Exec` and `listWorkers` are injectable
 * for tests (defaults are the real pm2 CLI + jlist). Repoint actions run in
 * plan order; on any failure the failed role AND every previously repointed
 * role are restored to their original executable so a partial sync never
 * strands the worker set in a mixed-release state. The final topology
 * verification + `pm2 save` also run inside this recovery boundary: if the
 * verified topology is unhealthy or persistence fails, every repointed role is
 * rolled back.
 */
function applyPlan(plan, { apps = [], pm2Exec = execFileSync, listWorkers = listApps, releaseRoot = null, saveTopology = false, processObserver = observeProcess } = {}) {
  const results = [];
  const repointed = [];

  const envFor = (action) => {
    const current = apps.find((app) => app.name === action.name);
    const env = sanitizeEnv(current?.pm2_env || {});
    if (action.role === 'arrival') {
      // The dedicated arrival worker must explicitly report GMA dispatcher and
      // orchestrator as off; other roles must not carry them at all.
      env.MESSAGE_DISPATCHER_ENABLED = '0';
      env.MESSAGE_ORCHESTRATOR_ENABLED = '0';
      env.ARRIVAL_ACCESS_EMAIL_V2 = '1';
    }
    return env;
  };

  // Exact original worker configuration, for restore: every uppercase env key of
  // the live PM2 entry is preserved verbatim (only NODE_APP_INSTANCE and PM2
  // internals are dropped), so a restored worker carries its original config.
  const rawEnvFor = (action) => {
    const current = apps.find((app) => app.name === action.name);
    const out = {};
    for (const [key, value] of Object.entries(current?.pm2_env || {})) {
      if (!/^[A-Z][A-Z0-9_]*$/.test(key)) continue;
      if (key === 'NODE_APP_INSTANCE') continue;
      out[key] = value;
    }
    return out;
  };

  // Start the target executable and verify it reaches online on the exact path.
  const startWorker = (name, exec, cwd, env) => {
    pm2Exec(
      'pm2',
      ['start', exec, '--name', name, '--cwd', cwd, '--interpreter', 'node'],
      { encoding: 'utf8', env: { ...process.env, ...env } }
    );
    const app = waitForOnline(name, listWorkers);
    const liveExec = app?.pm2_env?.pm_exec_path || '';
    if (liveExec !== exec) {
      throw new Error(`worker ${name} still runs ${liveExec}; expected ${exec}`);
    }
    return app;
  };

  // Restore a role to its original executable. Removes any partially started
  // replacement first (delete), then starts the original and verifies its
  // executable path, working directory and online health. Returns a list of
  // explicit failure strings (never throws) so every restoration failure is
  // reported and unwinding of the remaining roles is not interrupted.
  const restoreWorker = (name, exec, cwd, env) => {
    const failures = [];
    if (!exec) {
      failures.push(`${name}: no original executable to restore`);
      return failures;
    }
    try {
      pm2Exec('pm2', ['delete', name], { encoding: 'utf8' });
    } catch (err) {
      failures.push(`${name}: delete-before-restore failed (${err.message})`);
    }
    try {
      pm2Exec(
        'pm2',
        ['start', exec, '--name', name, '--cwd', cwd || path.dirname(exec), '--interpreter', 'node'],
        { encoding: 'utf8', env: { ...process.env, ...env } }
      );
      const app = waitForOnline(name, listWorkers);
      const liveExec = app?.pm2_env?.pm_exec_path || '';
      if (liveExec !== exec) {
        failures.push(`${name}: restored executable mismatch (${liveExec})`);
      }
      const liveCwd = app?.pm2_env?.pm_cwd || '';
      if (cwd && liveCwd && liveCwd !== cwd) {
        failures.push(`${name}: restored cwd mismatch (${liveCwd})`);
      }
    } catch (err) {
      failures.push(`${name}: restore start/online failed (${err.message})`);
    }
    return failures;
  };

  for (const action of plan.actions) {
    if (action.action === 'up_to_date') {
      results.push({ role: action.role, outcome: 'up_to_date' });
      continue;
    }
    const env = envFor(action);
    // Deletion is inside the rollback boundary: if delete or the subsequent
    // start fails, the catch below restores this role and unwinds prior ones.
    try {
      pm2Exec('pm2', ['delete', action.name], { encoding: 'utf8' });
      startWorker(action.name, action.targetExec, action.targetCwd, env);
      results.push({ role: action.role, outcome: 'restarted', exec: action.targetExec });
      repointed.push(action);
    } catch (err) {
      const restorationFailures = [];
      restorationFailures.push(
        ...restoreWorker(action.name, action.currentExec, action.currentCwd, rawEnvFor(action))
      );
      for (const done of repointed.reverse()) {
        restorationFailures.push(
          ...restoreWorker(done.name, done.currentExec, done.currentCwd, rawEnvFor(done))
        );
      }
      if (restorationFailures.length) {
        err.message = `${err.message} [restoration failures: ${restorationFailures.join('; ')}]`;
      }
      throw err;
    }
  }

  // Final topology verification + persistence, inside the recovery boundary:
  // if the verified topology is unhealthy or pm2 save fails, unwind every
  // repointed role.
  try {
    if (releaseRoot) {
      const appsAfter = listWorkers();
      const healthIssues = verifyAppliedTopology({ apps: appsAfter, releaseRoot, processObserver });
      if (healthIssues.length) {
        throw new Error(`Worker topology verification failed after sync: ${JSON.stringify(healthIssues)}`);
      }
    }
    if (saveTopology) {
      pm2Exec('pm2', ['save'], { encoding: 'utf8' });
    }
  } catch (err) {
    const restorationFailures = [];
    for (const done of repointed.reverse()) {
      restorationFailures.push(
        ...restoreWorker(done.name, done.currentExec, done.currentCwd, rawEnvFor(done))
      );
    }
    if (restorationFailures.length) {
      err.message = `${err.message} [restoration failures: ${restorationFailures.join('; ')}]`;
    }
    throw err;
  }

  return results;
}

/**
 * Verify every authorized role is online, on the target release executable, and
 * carrying the expected flags, before the topology is persisted. Returns a list
 * of issues (empty = healthy).
 */
function verifyAppliedTopology({ apps, releaseRoot, processObserver = observeProcess }) {
  const issues = [];
  for (const role of ROLES) {
    const matches = apps.filter((app) => role.match.test(workerIdentity(app)));
    if (matches.length === 0) {
      if (role.required) issues.push({ code: 'WORKER_ROLE_MISSING', role: role.id });
      continue;
    }
    if (matches.length > 1) {
      issues.push({ code: 'WORKER_ROLE_DUPLICATE', role: role.id, count: matches.length });
      continue;
    }
    const app = matches[0];
    if (app?.pm2_env?.status !== 'online') {
      issues.push({ code: 'WORKER_NOT_ONLINE', role: role.id, status: app?.pm2_env?.status || null });
    }
    const exec = app?.pm2_env?.pm_exec_path || '';
    if (exec !== path.join(releaseRoot, role.script)) {
      issues.push({ code: 'WORKER_EXEC_OUTSIDE_RELEASE', role: role.id, exec });
    }
    if (app?.pm2_env?.pm_cwd !== path.join(releaseRoot, 'server')) {
      issues.push({ code: 'WORKER_CWD_MISMATCH', role: role.id });
    }
    if (!exactWorker(app, role, releaseRoot, processObserver)) {
      issues.push({ code: 'WORKER_PROCESS_IDENTITY_MISMATCH', role: role.id });
    }
    for (const [key, expected] of Object.entries(role.expectedFlags)) {
      if (flag(app?.pm2_env?.[key]) !== expected) {
        issues.push({ code: 'WORKER_FLAG_MISMATCH', role: role.id, key, expected, actual: flag(app?.pm2_env?.[key]) });
      }
    }
  }
  return issues;
}

function parseArgs(argv) {
  const out = { sha: null, releaseRoot: null, apply: false, confirmed: false };
  for (let i = 2; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--sha') out.sha = argv[++i];
    else if (arg === '--release-root') out.releaseRoot = argv[++i];
    else if (arg === '--apply') out.apply = true;
    else if (arg === '--confirm-worker-sync') out.confirmed = true;
  }
  return out;
}

function discoverReleaseRoot(sha) {
  if (!fs.existsSync(RELEASES_ROOT)) return null;
  const short = String(sha).slice(0, 7);
  const candidates = fs
    .readdirSync(RELEASES_ROOT)
    .filter((name) => name.includes(short))
    .map((name) => path.join(RELEASES_ROOT, name))
    .filter((dir) => fs.existsSync(path.join(dir, 'server', 'server.js')));
  return candidates.length === 1 ? candidates[0] : null;
}

function main() {
  const args = parseArgs(process.argv);
  if (!args.sha) {
    throw new Error('Usage: sync-worker-releases.cjs --sha <40-hex> [--release-root <dir>] [--apply --confirm-worker-sync]');
  }
  if (args.apply && !args.confirmed) {
    throw new Error('Refusing --apply without --confirm-worker-sync');
  }
  const releaseRoot = args.releaseRoot || discoverReleaseRoot(args.sha);
  if (!releaseRoot) {
    throw new Error(`Could not uniquely resolve a release directory for ${args.sha}`);
  }
  const apps = listApps();
  const plan = planWorkerReleaseSync({
    apps,
    targetSha: args.sha,
    releaseRoot
  });
  if (!plan.ok) {
    console.log(JSON.stringify({ source: 'worker-release-sync', dryRun: !args.apply, ...plan }, null, 2));
    process.exitCode = 2;
    return;
  }
  if (!args.apply) {
    console.log(JSON.stringify({ source: 'worker-release-sync', dryRun: true, ...plan }, null, 2));
    return;
  }
  const results = applyPlan(plan, { apps, releaseRoot, saveTopology: true });
  console.log(
    JSON.stringify({ source: 'worker-release-sync', dryRun: false, pm2Saved: true, ...plan, results }, null, 2)
  );
}

if (require.main === module) {
  try {
    main();
  } catch (err) {
    console.error(
      JSON.stringify({
        source: 'worker-release-sync',
        ok: false,
        error: err?.message || String(err)
      })
    );
    process.exitCode = 1;
  }
}

module.exports = {
  ROLES,
  RELEASES_ROOT,
  planWorkerReleaseSync,
  applyPlan,
  sanitizeEnv,
  verifyAppliedTopology,
  observeProcess,
  defaultReadSha,
  discoverReleaseRoot
};
