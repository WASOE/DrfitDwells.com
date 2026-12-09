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

/**
 * Pure planner. `readSha(root)` is injectable for tests.
 */
function planWorkerReleaseSync({
  apps = [],
  targetSha,
  releaseRoot,
  releasesRoot = RELEASES_ROOT,
  readSha = defaultReadSha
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
  } else if (rootSha.sha !== targetSha) {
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
    } else if (apiRelease !== targetSha) {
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
      targetCwd: path.dirname(path.dirname(targetExec)),
      status: env.status || null
    };

    if (String(currentExec).startsWith(SOURCE_REPO_PREFIX)) {
      action.action = 'repoint';
      action.reason = 'source_repo_pin';
    } else if (
      path.dirname(path.dirname(currentExec)) === path.dirname(path.dirname(targetExec))
    ) {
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

function waitForOnline(name, timeoutMs = 30_000) {
  const started = Date.now();
  for (;;) {
    const app = listApps().find((row) => row.name === name);
    if (app?.pm2_env?.status === 'online') return app;
    if (Date.now() - started > timeoutMs) {
      throw new Error(`worker ${name} did not reach online within ${timeoutMs}ms`);
    }
    // Small synchronous busy wait is acceptable here: this is a one-shot
    // deployment gate, not a request path.
    execFileSync('sleep', ['1']);
  }
}

function applyPlan(plan) {
  const results = [];
  for (const action of plan.actions) {
    if (action.action === 'up_to_date') {
      results.push({ role: action.role, outcome: 'up_to_date' });
      continue;
    }
    // Delete + start from the release ecosystem so the executable, cwd and
    // role flags all come from the versioned release, not a stale PM2 entry.
    pm2(['delete', action.name]);
    pm2([
      'start',
      path.join(plan.releaseRoot, 'ecosystem.config.cjs'),
      '--only',
      action.name,
      '--env',
      'production'
    ]);
    const app = waitForOnline(action.name);
    const exec = app.pm2_env?.pm_exec_path || '';
    if (exec !== action.targetExec) {
      throw new Error(
        `worker ${action.name} still runs ${exec}; expected ${action.targetExec}`
      );
    }
    results.push({ role: action.role, outcome: 'restarted', exec });
  }
  return results;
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
  const plan = planWorkerReleaseSync({
    apps: listApps(),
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
  const results = applyPlan(plan);
  console.log(
    JSON.stringify({ source: 'worker-release-sync', dryRun: false, ...plan, results }, null, 2)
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
  defaultReadSha,
  discoverReleaseRoot
};
