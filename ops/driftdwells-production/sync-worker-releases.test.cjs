'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  planWorkerReleaseSync
} = require('./sync-worker-releases.cjs');

const SHA = '1234567890abcdef1234567890abcdef12345678';
const OLD_SHA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const ROOT = `/home/illoc/releases/api-${SHA.slice(0, 7)}-arrival`;

function app({ id, name, exec, status = 'online', flags = {} }) {
  return {
    name,
    pm2_env: {
      pm_id: id,
      name,
      status,
      pm_exec_path: exec,
      pm_cwd: exec.slice(0, exec.lastIndexOf('/server/')),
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
    readSha
  });
  assert.equal(plan.ok, true, JSON.stringify(plan.issues));
  assert.equal(plan.actions.filter((action) => action.action === 'repoint').length, 0);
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
