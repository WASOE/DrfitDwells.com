#!/usr/bin/env node
/* eslint-disable no-console */
'use strict';

/**
 * Read-only worker release provenance and configuration drift check.
 *
 * Verifies, per required PM2 role:
 *   - exactly one online process,
 *   - the executable lives in a versioned release under /home/illoc/releases,
 *   - the release SHA marker matches the release directory,
 *   - effective non-secret flags match the role contract.
 *
 * It also rejects legacy GMA dispatcher/orchestrator flags on non-arrival
 * workers. Exit 2 on drift; 0 when clean. Never restarts or mutates.
 */

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const DEFAULT_RELEASES_ROOT = '/home/illoc/releases';

const ROLES = Object.freeze([
  {
    id: 'confirmation',
    required: true,
    match: /confirmation-worker|runBookingConfirmationDeliveryWorker/i,
    expectedFlags: {
      ARRIVAL_EMAIL_V2: '0',
      ARRIVAL_AUTOMATION_V2: '0',
      BOOKING_CONFIRMATION_DELIVERY_WORKER_ENABLED: '1'
    }
  },
  {
    id: 'arrival',
    required: true,
    match: /arrival-automation-worker|runArrivalAutomationWorker/i,
    expectedFlags: {
      ARRIVAL_EMAIL_V2: '1',
      ARRIVAL_AUTOMATION_V2: '1',
      ARRIVAL_AUTOMATION_WORKER_MODE: '1',
      MESSAGE_SCHEDULER_WORKER_ENABLED: '1',
      MESSAGE_DISPATCHER_ENABLED: '0',
      MESSAGE_ORCHESTRATOR_ENABLED: '0',
      ARRIVAL_AUTOMATION_WORKER_ALLOW_ALL_GUESTS: '1'
    }
  },
  {
    id: 'finalize',
    required: true,
    match: /finalize-worker|runCheckoutFinalizationWorker/i,
    requireApiMatch: true,
    expectedFlags: { FINALIZE_JOB_EXECUTE: '1' }
  },
  {
    id: 'paid-checkout-reconciler',
    required: true,
    match: /paid-checkout-reconciler|runPaidCheckoutReconciler/i,
    expectedFlags: {}
  },
  {
    id: 'split-payment-collection',
    required: true,
    match: /split-payment-collection|runSplitPaymentCollectionWorker/i,
    expectedFlags: { SPLIT_PAYMENT_COLLECTION_WORKER_ENABLED: 'true' }
  },
  {
    id: 'hold-expiry',
    required: true,
    match: /accommodation-hold-expiry|runAccommodationCheckoutHoldExpiryWorker/i,
    expectedFlags: { ACCOMMODATION_CHECKOUT_HOLD_EXPIRY_EXECUTE: '0' }
  },
  {
    id: 'ops-push',
    required: false,
    match: /ops-push-worker|runOpsPushWorker/i,
    expectedFlags: {}
  },
  {
    id: 'build-enquiry',
    required: false,
    match: /build-enquiry-email-worker|runBuildEnquiryEmailWorker/i,
    expectedFlags: {}
  },
  {
    id: 'corporate-gift',
    required: false,
    match: /corporate-gift-lead-worker|runCorporateGiftLeadWorker/i,
    expectedFlags: {}
  },
  {
    id: 'cabin-priority',
    required: false,
    match: /cabin-priority-email-worker|runCabinPriorityEmailWorker/i,
    expectedFlags: {}
  }
]);

const LEGACY_GMA_FLAGS = ['MESSAGE_DISPATCHER_ENABLED', 'MESSAGE_ORCHESTRATOR_ENABLED'];

function flag(value) {
  return value == null ? '' : String(value).trim();
}

function readReleaseSha(root) {
  for (const file of ['DEPLOYED_GIT_SHA', 'RELEASE_SHA']) {
    const full = path.join(root, file);
    if (fs.existsSync(full)) {
      const value = fs.readFileSync(full, 'utf8').trim();
      if (value) return { source: file, sha: value };
    }
  }
  const manifest = path.join(root, 'release.manifest.json');
  if (fs.existsSync(manifest)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(manifest, 'utf8'));
      if (parsed?.sha) return { source: 'release.manifest.json', sha: String(parsed.sha) };
    } catch {
      /* fall through */
    }
  }
  return null;
}

function workerIdentity(app) {
  const env = app?.pm2_env || {};
  // Match the executable basename and PM2 name, not the release directory:
  // the confirmation worker legitimately lives inside an
  // "arrival-automation-worker-<sha>" release directory.
  return `${app?.name || ''}\0${path.basename(env.pm_exec_path || '')}`;
}

function effectiveEnv(app) {
  const env = app?.pm2_env || {};
  return env;
}

function evaluateWorkerProvenance({
  apps = [],
  releasesRoot = DEFAULT_RELEASES_ROOT,
  readSha = readReleaseSha
} = {}) {
  const issues = [];
  const roles = [];
  const workers = apps.filter(
    (app) =>
      (app?.name || '').startsWith('driftdwells') &&
      !/\/server\.js$/.test(app?.pm2_env?.pm_exec_path || '')
  );

  for (const role of ROLES) {
    const matches = workers.filter((app) => role.match.test(workerIdentity(app)));
    const summary = { id: role.id, required: role.required, matches: matches.length, apps: [] };
    if (matches.length !== 1) {
      if (role.required || matches.length > 0) {
        issues.push({
          code: matches.length === 0 ? 'WORKER_ROLE_MISSING' : 'WORKER_ROLE_DUPLICATE',
          role: role.id,
          matches: matches.length
        });
      }
      roles.push(summary);
      continue;
    }

    const app = matches[0];
    const env = effectiveEnv(app);
    const execPath = env.pm_exec_path || '';
    const workdir = env.pm_cwd || path.dirname(execPath);
    const root = path.resolve(workdir, '..');
    const shaInfo = readSha(root);

    summary.apps.push({
      id: env.pm_id,
      name: app.name,
      status: env.status,
      execPath,
      cwd: workdir,
      releaseSha: shaInfo?.sha || null,
      releaseShaSource: shaInfo?.source || null
    });

    if (env.status !== 'online') {
      issues.push({ code: 'WORKER_NOT_ONLINE', role: role.id, status: env.status });
    }
    if (!root.startsWith(releasesRoot)) {
      issues.push({
        code: 'WORKER_OUTSIDE_VERSIONED_RELEASE',
        role: role.id,
        root
      });
    }
    if (!shaInfo) {
      issues.push({ code: 'WORKER_RELEASE_SHA_MISSING', role: role.id, root });
    } else {
      const short = shaInfo.sha.slice(0, 7);
      if (!path.basename(root).includes(short)) {
        issues.push({
          code: 'WORKER_RELEASE_SHA_DIR_MISMATCH',
          role: role.id,
          root,
          sha: shaInfo.sha,
          source: shaInfo.source
        });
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
    if (role.id !== 'arrival') {
      for (const key of LEGACY_GMA_FLAGS) {
        if (flag(env[key]) === '1') {
          issues.push({
            code: 'LEGACY_GMA_FLAG_ON_WORKER',
            role: role.id,
            key
          });
        }
      }
    }
    roles.push(summary);
  }

  const apis = apps.filter((app) => /\/server\.js$/.test(app?.pm2_env?.pm_exec_path || ''));
  if (apis.length !== 1) {
    issues.push({ code: 'API_PROCESS_COUNT', count: apis.length });
  } else {
    const api = apis[0];
    const env = api.pm2_env || {};
    if (env.status !== 'online') issues.push({ code: 'API_NOT_ONLINE', status: env.status });
    if (!String(env.APP_RELEASE || '').trim()) {
      issues.push({ code: 'API_RELEASE_MISSING' });
    }
    if (!String(env.pm_exec_path || '').startsWith(releasesRoot)) {
      issues.push({ code: 'API_OUTSIDE_VERSIONED_RELEASE', execPath: env.pm_exec_path });
    }
    const apiSha = String(env.APP_RELEASE || '').trim();
    if (apiSha) {
      for (const role of ROLES) {
        if (!role.requireApiMatch) continue;
        const summary = roles.find((item) => item.id === role.id);
        for (const worker of summary?.apps || []) {
          if (worker.releaseSha && worker.releaseSha !== apiSha) {
            issues.push({
              code: 'WORKER_RELEASE_DIFFERS_FROM_API',
              role: role.id,
              workerSha: worker.releaseSha,
              apiSha
            });
          }
        }
      }
    }
  }

  return { checkedAt: new Date().toISOString(), roles, issues, ok: issues.length === 0 };
}

function main() {
  const apps = JSON.parse(
    execFileSync('pm2', ['jlist'], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
  );
  const report = evaluateWorkerProvenance({ apps });
  console.log(JSON.stringify({ source: 'worker-provenance-check', ...report }, null, 2));
  if (!report.ok) process.exitCode = 2;
}

if (require.main === module) {
  try {
    main();
  } catch (err) {
    console.error(
      JSON.stringify({
        source: 'worker-provenance-check',
        ok: false,
        error: err?.message || String(err)
      })
    );
    process.exitCode = 1;
  }
}

module.exports = {
  ROLES,
  DEFAULT_RELEASES_ROOT,
  evaluateWorkerProvenance,
  readReleaseSha
};
