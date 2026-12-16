'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  evaluateWorkerProvenance
} = require('./verify-worker-provenance.cjs');

const API_SHA = '1f62b132f9a9701b837e8911b21e56292ac0b920';
const ARRIVAL_SHA = '2a47276c38486db90ae57782ab09f02d1135b452';
const FINALIZE_SHA = '2778b8bbc64e8d8e8b9cb83df683b4845da08992';
const RECONCILE_SHA = '9731d3ed0e8708145cde31da9e467894aa5f2f9d';
const OPS_PUSH_SHA = '5ebc51aaeaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const BUILD_SHA = '7d2445823a333cf1cb1f3462f644c5b98c10e570';

function app({ id, name, exec, status = 'online', flags = {} }) {
  const cwd = exec.includes('/server/scripts/')
    ? exec.slice(0, exec.indexOf('/server/scripts/') + '/server'.length)
    : exec.slice(0, exec.lastIndexOf('/server.js'));
  return {
    name,
    pid: 1000 + id,
    pm2_env: {
      pm_id: id,
      name,
      status,
      pm_exec_path: exec,
      pm_cwd: cwd,
      ...flags
    }
  };
}

function release(root, sha) {
  return `/home/illoc/releases/${root}-${sha}`;
}

function readSha(root) {
  if (root.includes(ARRIVAL_SHA)) return { source: 'release.manifest.json', sha: ARRIVAL_SHA };
  if (root.includes(FINALIZE_SHA)) return { source: 'DEPLOYED_GIT_SHA', sha: FINALIZE_SHA };
  if (root.includes(RECONCILE_SHA)) return { source: 'RELEASE_SHA', sha: RECONCILE_SHA };
  if (root.includes(OPS_PUSH_SHA.slice(0, 12)))
    return { source: 'release.manifest.json', sha: OPS_PUSH_SHA };
  if (root.includes(BUILD_SHA)) return { source: 'release.manifest.json', sha: BUILD_SHA };
  if (root.includes(API_SHA)) return { source: 'APP_RELEASE', sha: API_SHA };
  return { source: 'git', sha: 'd219d708403521da7e789c2ea669a54b4a85c5d2' };
}

function cleanApps() {
  return [
    app({
      id: 151,
      name: `driftdwells-production-${API_SHA.slice(0, 12)}`,
      exec: `${release('api', API_SHA)}/server/server.js`,
      flags: { APP_RELEASE: API_SHA, PORT: '5000' }
    }),
    app({
      id: 93,
      name: 'driftdwells-confirmation-worker',
      exec: `${release('arrival-automation-worker', ARRIVAL_SHA)}/server/scripts/runBookingConfirmationDeliveryWorker.js`,
      flags: {
        ARRIVAL_EMAIL_V2: '0',
        ARRIVAL_AUTOMATION_V2: '0',
        BOOKING_CONFIRMATION_DELIVERY_WORKER_ENABLED: '1'
      }
    }),
    app({
      id: 100,
      name: 'driftdwells-arrival-automation-worker',
      exec: `${release('arrival-automation-worker', ARRIVAL_SHA)}/server/scripts/runArrivalAutomationWorker.js`,
      flags: {
        ARRIVAL_EMAIL_V2: '1',
        ARRIVAL_AUTOMATION_V2: '1',
        ARRIVAL_AUTOMATION_WORKER_MODE: '1',
        MESSAGE_SCHEDULER_WORKER_ENABLED: '1',
        MESSAGE_DISPATCHER_ENABLED: '0',
        MESSAGE_ORCHESTRATOR_ENABLED: '0',
        ARRIVAL_AUTOMATION_WORKER_ALLOW_ALL_GUESTS: '1'
      }
    }),
    app({
      id: 24,
      name: 'driftdwells-finalize-worker',
      exec: `${release('paid-checkout-race', API_SHA)}/server/scripts/runCheckoutFinalizationWorker.js`,
      flags: { FINALIZE_JOB_EXECUTE: '1' }
    }),
    app({
      id: 32,
      name: 'driftdwells-paid-checkout-reconciler',
      exec: `${release('payment-recovery', RECONCILE_SHA)}/server/scripts/runPaidCheckoutReconciler.js`
    }),
    app({
      id: 5,
      name: 'driftdwells-split-payment-collection-worker',
      exec: `${release('split-payment', ARRIVAL_SHA)}/server/scripts/runSplitPaymentCollectionWorker.js`,
      flags: { SPLIT_PAYMENT_COLLECTION_WORKER_ENABLED: 'true' }
    }),
    app({
      id: 4,
      name: 'driftdwells-accommodation-hold-expiry-worker',
      exec: `${release('hold-expiry', ARRIVAL_SHA)}/server/scripts/runAccommodationCheckoutHoldExpiryWorker.js`,
      flags: { ACCOMMODATION_CHECKOUT_HOLD_EXPIRY_EXECUTE: '0' }
    })
  ];
}

test('clean versioned topology passes', () => {
  const report = evaluateWorkerProvenance({ apps: cleanApps(), readSha });
  assert.equal(report.ok, true, JSON.stringify(report.issues));
  assert.equal(report.roles.find((role) => role.id === 'arrival').matches, 1);
});

test('source-repo worker pin is flagged', () => {
  const apps = cleanApps();
  const split = apps.find((item) => item.name.includes('split-payment'));
  split.pm2_env.pm_exec_path =
    '/home/illoc/apps/driftdwells-booking-portal/server/scripts/runSplitPaymentCollectionWorker.js';
  split.pm2_env.pm_cwd = '/home/illoc/apps/driftdwells-booking-portal';
  const report = evaluateWorkerProvenance({ apps, readSha });
  assert.equal(report.ok, false);
  assert.ok(
    report.issues.some(
      (issue) =>
        issue.code === 'WORKER_OUTSIDE_VERSIONED_RELEASE' &&
        issue.role === 'split-payment-collection'
    )
  );
});

test('legacy GMA flags on non-arrival workers are flagged', () => {
  const apps = cleanApps();
  apps.push(
    app({
      id: 72,
      name: 'driftdwells-build-enquiry-email-worker',
      exec: `${release('build-enquiry', BUILD_SHA)}/server/scripts/runBuildEnquiryEmailWorker.js`,
      flags: { MESSAGE_DISPATCHER_ENABLED: '1', MESSAGE_ORCHESTRATOR_ENABLED: '1' }
    })
  );
  const report = evaluateWorkerProvenance({ apps, readSha });
  assert.equal(report.ok, false);
  assert.ok(
    report.issues.some(
      (issue) =>
        issue.code === 'LEGACY_GMA_FLAG_ON_WORKER' && issue.role === 'build-enquiry'
    )
  );
});

test('parked arrival worker flags are flagged', () => {
  const apps = cleanApps();
  const arrival = apps.find((item) => item.name.includes('arrival-automation-worker'));
  arrival.pm2_env.ARRIVAL_AUTOMATION_V2 = '0';
  arrival.pm2_env.MESSAGE_SCHEDULER_WORKER_ENABLED = '0';
  const report = evaluateWorkerProvenance({ apps, readSha });
  assert.equal(report.ok, false);
  assert.ok(
    report.issues.some(
      (issue) =>
        issue.code === 'WORKER_FLAG_MISMATCH' &&
        issue.role === 'arrival' &&
        issue.key === 'ARRIVAL_AUTOMATION_V2'
    )
  );
});

test('finalize worker release that differs from the API is flagged', () => {
  const apps = cleanApps();
  const finalize = apps.find((item) => item.name.includes('finalize-worker'));
  finalize.pm2_env.pm_exec_path = `${release(
    'paid-checkout-race',
    FINALIZE_SHA
  )}/server/scripts/runCheckoutFinalizationWorker.js`;
  finalize.pm2_env.pm_cwd = `${release('paid-checkout-race', FINALIZE_SHA)}/server`;
  const report = evaluateWorkerProvenance({ apps, readSha });
  assert.equal(report.ok, false);
  assert.ok(
    report.issues.some(
      (issue) =>
        issue.code === 'WORKER_RELEASE_DIFFERS_FROM_API' &&
        issue.role === 'finalize' &&
        issue.workerSha === FINALIZE_SHA &&
        issue.apiSha === API_SHA
    )
  );
});

test('hold-expiry worker with execute flag enabled is flagged', () => {
  const apps = cleanApps();
  const holdExpiry = apps.find((item) => item.name.includes('accommodation-hold-expiry'));
  holdExpiry.pm2_env.ACCOMMODATION_CHECKOUT_HOLD_EXPIRY_EXECUTE = '1';
  const report = evaluateWorkerProvenance({ apps, readSha });
  assert.equal(report.ok, false);
  assert.ok(
    report.issues.some(
      (issue) =>
        issue.code === 'WORKER_FLAG_MISMATCH' &&
        issue.role === 'hold-expiry' &&
        issue.key === 'ACCOMMODATION_CHECKOUT_HOLD_EXPIRY_EXECUTE' &&
        issue.expected === '0' &&
        issue.actual === '1'
    )
  );
});
