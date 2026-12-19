import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import test from 'node:test';
import { createInventory } from './frontend-inventory.mjs';
import { activatePreparedRelease, prepareRelease } from './atomic-frontend.mjs';
import { contractFromVerifiedRelease } from './atomic-production.mjs';
import { coordinatedRollback, recoverCoordinatedRollback, workerPlanningTopology, protectedPlanDigest } from './coordinated-rollback.mjs';

const require = createRequire(import.meta.url);
const { cutover, verifyPlannedRelease, validateTopology } = require('../../ops/driftdwells-production/deploy-api-guarded.cjs');
const { ROLES, planWorkerReleaseSync, applyPlan, verifyAppliedTopology } =
  require('../../ops/driftdwells-production/sync-worker-releases.cjs');
const { API_PRODUCTION_FLAGS, WORKER_PRODUCTION_FLAGS, CRITICAL_RELEASE_FILES } =
  require('../../ops/driftdwells-production/arrivalEmailGuard.cjs');

const old = 'a'.repeat(40);
const target = 'b'.repeat(40);
const oldContract = 'checkout-payment-v2-recovery-2';
const targetContract = 'checkout-payment-v2-finalize-1';

function packageApi(root, sha, contract) {
  const contents = {
    'server/server.js': 'startApiProcess();',
    'server/bootstrap/startApiProcess.js': 'module.exports = {};',
    'server/config/database.js': "mongoose.set('autoIndex', false); mongoose.set('autoCreate', false); ({autoIndex: false, autoCreate: false});",
    'shared/payments/productionPaymentContract.js': `export const PRODUCTION_PAYMENT_CONTRACT_VERSION = "${contract}";`,
    'ecosystem.config.cjs': `module.exports = { apps: [{
      name: 'driftdwells-arrival-automation-worker',
      env_production: ${JSON.stringify(WORKER_PRODUCTION_FLAGS)}
    }] };`,
    'server/scripts/apiStartupNoIndexDdl.test.cjs': "require('node:test')('isolated startup index gate', () => {});"
  };
  for (const relative of CRITICAL_RELEASE_FILES) {
    if (!contents[relative]) contents[relative] = 'module.exports = {};';
  }
  const files = Object.entries(contents).map(([relative, text]) => {
    const filename = path.join(root, relative);
    fs.mkdirSync(path.dirname(filename), { recursive: true });
    fs.writeFileSync(filename, text);
    return { path: relative, hash: crypto.createHash('sha1')
      .update(`blob ${Buffer.byteLength(text)}\0${text}`).digest('hex') };
  });
  fs.writeFileSync(path.join(root, 'DEPLOYED_GIT_SHA'), sha);
  fs.writeFileSync(path.join(root, 'server/.env'),
    Object.entries(API_PRODUCTION_FLAGS).map(([key, value]) => `${key}=${value}`).join('\n'));
  const dotenvDir = path.join(root, 'server/node_modules/dotenv');
  fs.mkdirSync(dotenvDir, { recursive: true });
  fs.writeFileSync(path.join(dotenvDir, 'index.js'),
    "exports.parse = raw => Object.fromEntries(String(raw).trim().split(/\\n/).map(line => line.split('=')));");
  const manifest = path.join(root, 'release.manifest.json');
  fs.writeFileSync(manifest, JSON.stringify({ sha, files }));
  return { root, sha, manifest };
}

function packageFrontend(source, commit, contract) {
  fs.mkdirSync(path.join(source, 'assets'), { recursive: true });
  const asset = `app-${commit[0]}.js`;
  fs.writeFileSync(path.join(source, 'index.html'), `<script type="module" src="/assets/${asset}"></script>`);
  fs.writeFileSync(path.join(source, 'assets', asset), `
    const markers = ["guestInfo", "legalAcceptance", "acceptedTermsAndCancellation"];
    function contract() { return {paymentContractVersion:"${contract}",
      checkoutSessionV2:true,finalizeIntentPersist:true,finalizeIntentRequiredForPi:true,
      frontendRelease:"${commit}"}; }`);
  return createInventory(source, commit, 'production');
}

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-guard-rehearsal-'));
  t.after(() => {
    for (const dir of ['frontend-releases', 'shared-assets']) {
      for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
        if (entry.isDirectory()) fs.chmodSync(path.join(root, dir, entry.name), 0o755);
      }
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  const releases = path.join(root, 'frontend-releases');
  const sharedAssets = path.join(root, 'shared-assets');
  const stableTest = path.join(root, 'stable-test');
  const state = path.join(root, 'frontend-state');
  const journalDir = path.join(root, 'coordinator-state');
  for (const dir of [releases, sharedAssets, stableTest, state, journalDir]) {
    fs.mkdirSync(dir, { mode: 0o755 });
    fs.chmodSync(dir, dir === journalDir ? 0o700 : 0o755);
  }
  const front = new Map();
  for (const [sha, contract] of [[old, oldContract], [target, targetContract]]) {
    const source = path.join(root, `source-${sha[0]}`);
    const inventory = packageFrontend(source, sha, contract);
    const release = prepareRelease({ source, inventory, releases, sharedAssets, stableTest });
    front.set(sha, { release, inventory });
  }
  const pointer = path.join(root, 'current');
  fs.symlinkSync(front.get(old).release, pointer);
  const prior = packageApi(path.join(root, `api-prior-${old.slice(0, 7)}`), old, oldContract);
  const next = packageApi(path.join(root, `api-next-${target.slice(0, 7)}`), target, targetContract);
  const restored = packageApi(path.join(root, `api-restored-prior-${old.slice(0, 7)}`), old, oldContract);
  const forwardPath = path.join(journalDir, 'forward.json');
  fs.writeFileSync(forwardPath, JSON.stringify({
    current: { ...prior, id: 31 }, candidate: { ...next, id: 40 },
    rollback: { ...prior, id: 41 }
  }), { mode: 0o600 });
  const config = {
    api: { current: prior, target: next, restoreCandidate: restored,
      restoreRollback: next, forwardPlan: forwardPath },
    frontend: { current: { commit: old, runId: '1' }, target: { commit: target, runId: '2' },
      releases, state, pointer, sharedAssets, stableTest },
    workers: { currentRoot: prior.root, targetRoot: next.root, restoreRoot: restored.root }
  };
  let nextId = 100;
  const processes = [];
  function apiProcess(id, release, port) {
    return { name: `driftdwells-production-${release.sha.slice(0, 12)}${id.toString(16)}`, pid: id + 1000,
      pm2_env: { pm_id: id, pm_exec_path: path.join(release.root, 'server/server.js'),
        pm_cwd: path.join(release.root, 'server'), APP_RELEASE: release.sha,
        PORT: String(port), status: 'online', restart_time: 0 } };
  }
  processes.push(apiProcess(31, prior, 5000));
  const roleNames = {
    finalize: 'finalize-worker', arrival: 'arrival-automation-worker',
    confirmation: 'confirmation-worker', 'paid-checkout-reconciler': 'paid-checkout-reconciler',
    'hold-expiry': 'accommodation-hold-expiry-worker',
    'split-payment-collection': 'split-payment-collection-worker'
  };
  for (const role of ROLES.filter(item => item.required)) {
    const app = {
      name: `driftdwells-${roleNames[role.id]}`, pid: ++nextId + 1000,
      pm2_env: { pm_id: nextId, pm_exec_path: path.join(prior.root, role.script),
        pm_cwd: path.join(prior.root, 'server'), status: 'online', restart_time: 0,
        ...role.expectedFlags,
        ...(role.id === 'arrival' ? WORKER_PRODUCTION_FLAGS : {}) }
    };
    if (role.id === 'arrival') app.arrivalHealth = {
      running: true, dueCount: 0, overdueCount: 0, failedCount: 0,
      lastTickAt: new Date().toISOString(), lastTickError: null, now: Date.now()
    };
    processes.push(app);
  }
  const audit = [];
  const processObserver = app => ({ pid: app.pid, cwd: app.pm2_env.pm_cwd,
    script: app.pm2_env.pm_exec_path, pmId: app.pm2_env.pm_id, name: app.name });
  function runningApi() {
    const active = processes.filter(app => app.pm2_env.PORT === '5000' && app.pm2_env.status === 'online');
    assert.equal(active.length, 1);
    return active[0];
  }
  function observedApi() {
    const app = runningApi();
    const sha = app.pm2_env.APP_RELEASE;
    const release = [prior, next, restored].find(item => item.root === path.dirname(app.pm2_env.pm_cwd));
    const contract = fs.readFileSync(path.join(release.root, 'shared/payments/productionPaymentContract.js'), 'utf8')
      .match(/PRODUCTION_PAYMENT_CONTRACT_VERSION = "([^"]+)"/)[1];
    return { id: app.pm2_env.pm_id, sha, root: release.root, contract };
  }
  function readWorkers(sha, releaseRoot, guarded) {
    const selected = workerPlanningTopology(processes, guarded);
    const plan = planWorkerReleaseSync({
      apps: selected, targetSha: sha, releaseRoot,
      releasesRoot: root, processObserver, readSha: directory => ({ sha: fs.readFileSync(path.join(directory, 'DEPLOYED_GIT_SHA'), 'utf8') })
    });
    assert.equal(plan.ok, true, JSON.stringify(plan.issues));
    assert.ok(plan.actions.every(action => action.action === 'up_to_date'));
    assert.deepEqual(verifyAppliedTopology({ apps: processes, releaseRoot, processObserver }), []);
  }
  function sync(sha, releaseRoot) {
    const plan = planWorkerReleaseSync({
      apps: processes, targetSha: sha, releaseRoot, releasesRoot: root,
      processObserver, readSha: directory => ({ sha: fs.readFileSync(path.join(directory, 'DEPLOYED_GIT_SHA'), 'utf8') })
    });
    assert.equal(plan.ok, true, JSON.stringify(plan.issues));
    const removed = new Map();
    const pm2Exec = (_command, args, options) => {
      if (args[0] === 'save') return '';
      if (args[0] === 'delete') {
        const index = processes.findIndex(app => app.name === args[1]);
        assert.ok(index >= 0);
        removed.set(args[1], processes.splice(index, 1)[0]);
      } else if (args[0] === 'start') {
        const name = args[args.indexOf('--name') + 1];
        const cwd = args[args.indexOf('--cwd') + 1];
        processes.push({ name, pid: ++nextId + 1000, pm2_env: {
          pm_id: nextId, status: 'online', pm_exec_path: args[1], pm_cwd: cwd,
          restart_time: 0, ...options.env
        }, ...(removed.get(name)?.arrivalHealth
          ? { arrivalHealth: { ...removed.get(name).arrivalHealth, now: Date.now(),
              lastTickAt: new Date().toISOString() } } : {}) });
      } else throw new Error(`unexpected PM2 ${args[0]}`);
      return '';
    };
    applyPlan(plan, { apps: [...processes], releaseRoot, pm2Exec,
      listWorkers: () => processes, saveTopology: true, processObserver });
    readWorkers(sha, releaseRoot);
    audit.push(['workers', sha, releaseRoot]);
  }
  async function guardedCutover(candidate, fallback, { fail = false } = {}) {
    const current = runningApi();
    const candidateId = ++nextId;
    const rollbackId = ++nextId;
    processes.push(apiProcess(candidateId, candidate, 5001), apiProcess(rollbackId, fallback, 5002));
    let baseline;
    const context = { currentId: current.pm2_env.pm_id, candidateId, rollbackId };
    const io = {
      preflight: async () => {
        const apis = processes.filter(app => /\/server\.js$/.test(app.pm2_env.pm_exec_path));
        assert.equal(apis.length, 3);
        const environments = Object.fromEntries(apis.map(app => [
          app.pm2_env.pm_id,
          { PORT: app.pm2_env.PORT, NODE_ENV: 'production',
            API_HOST: app.pm2_env.PORT === '5000' ? '0.0.0.0' : '127.0.0.1',
            ...(app.pm2_env.PORT === '5000' ? API_PRODUCTION_FLAGS : {}) }
        ]));
        const listeners = Object.fromEntries(apis.map(app => [
          Number(app.pm2_env.PORT),
          [{ pid: app.pid, host: app.pm2_env.PORT === '5000' ? '0.0.0.0' : '127.0.0.1' }]
        ]));
        validateTopology({ ...context, apps: processes, environments, listeners, currentAttestation: null });
        baseline = processes.filter(app => !/\/server\.js$/.test(app.pm2_env.pm_exec_path))
          .map(app => [app.name, app.pid]);
        audit.push(['guard-preflight', candidate.sha]);
      },
      checkpoint: async () => audit.push(['checkpoint']),
      stop: async id => { processes.find(app => app.pm2_env.pm_id === id).pm2_env.status = 'stopped'; },
      remove: async id => {
        const i = processes.findIndex(app => app.pm2_env.pm_id === id);
        if (i >= 0) processes.splice(i, 1);
      },
      start: async role => {
        const release = role === 'candidate' ? candidate : fallback;
        const id = ++nextId;
        processes.push(apiProcess(id, release, 5000));
        return id;
      },
      verify: async (id, role) => {
        const expected = role === 'candidate' ? candidate : fallback;
        assert.equal(observedApi().sha, expected.sha);
        assert.equal(runningApi().pm2_env.pm_id, id);
      },
      monitor: async () => { if (fail) throw new Error('injected guarded monitor failure'); },
      checkWorkers: async () => assert.deepEqual(
        processes.filter(app => !/\/server\.js$/.test(app.pm2_env.pm_exec_path))
          .map(app => [app.name, app.pid]), baseline),
      currentHealthy: async () => false,
      save: async () => audit.push(['guard-save'])
    };
    const result = await cutover(io, context);
    audit.push(['guard-cutover', observedApi().sha]);
    return result;
  }
  const actions = {
    observeApi: async () => observedApi(),
    observeWorkers: readWorkers,
    stageTarget: async () => front.get(target).release,
    forwardPreflight: async () => {
      const current = runningApi();
      const candidateId = 40, rollbackId = 41;
      processes.push(apiProcess(candidateId, next, 5001), apiProcess(rollbackId, prior, 5002));
      audit.push(['guard-preflight', 'forward']);
      return { status: 'preflight_passed', currentId: current.pm2_env.pm_id, candidateId, rollbackId };
    },
    verifyReverse: async () => {
      const release = async (item, role) => ({
        status: 'release_verified',
        ...await verifyPlannedRelease(item, role, { releasesRoot: root })
      });
      return { candidate: await release(restored, 'candidate'),
        rollback: await release(next, 'rollback') };
    },
    forward: async () => {
      // The probes from the read-only forward preflight already exist.
      processes.splice(processes.findIndex(app => app.pm2_env.pm_id === 40), 1);
      processes.splice(processes.findIndex(app => app.pm2_env.pm_id === 41), 1);
      return guardedCutover(next, prior);
    },
    restore: async () => guardedCutover(restored, next),
    sync,
    activateFrontend: async () => {
      const release = front.get(target);
      return activatePreparedRelease({
        releases, state, pointer, candidate: release.release, inventory: release.inventory,
        sharedAssets, stableTest, preflight: async () => ({ ok: true }),
        smoke: async () => {
          if (actions.failActivation) return { ok: false };
          return { ok: observedApi().sha === target &&
            contractFromVerifiedRelease(fs.realpathSync(pointer)) === observedApi().contract };
        },
        rollbackSmoke: async () => ({ ok: true })
      });
    },
    restoreFrontend: async () => {
      if (fs.realpathSync(pointer) === front.get(old).release) return;
      const release = front.get(old);
      return activatePreparedRelease({
        releases, state, pointer, candidate: release.release, inventory: release.inventory,
        sharedAssets, stableTest, preflight: async () => ({ ok: true }),
        smoke: async () => ({ ok: observedApi().sha === old }),
        rollbackSmoke: async () => ({ ok: true })
      });
    }
  };
  return { config, actions, audit, processes, journalDir, pointer, front, prior, next, restored,
    observedApi, guardedCutover, sync };
}

test('isolated guarded core rehearsal: successful cutover then exact release observations', async t => {
  const f = setup(t);
  const result = await coordinatedRollback(f.config, { io: f.actions, journalDir: f.journalDir });
  assert.equal(result.ok, true);
  assert.equal(f.observedApi().sha, target);
  assert.equal(fs.realpathSync(f.pointer), f.front.get(target).release);
  assert.ok(f.audit.some(row => row[0] === 'guard-cutover' && row[1] === target));
  assert.ok(f.audit.some(row => row[0] === 'workers' && row[1] === target));
});

test('isolated guarded core rehearsal: failed frontend activation restores API, workers and pointer', async t => {
  const f = setup(t);
  f.actions.failActivation = true;
  await assert.rejects(coordinatedRollback(f.config, { io: f.actions, journalDir: f.journalDir }), /Smoke failed/);
  assert.equal(f.observedApi().root, f.restored.root);
  assert.equal(fs.realpathSync(f.pointer), f.front.get(old).release);
  assert.ok(f.audit.some(row => row[0] === 'guard-cutover' && row[1] === old));
  assert.ok(f.audit.some(row => row[0] === 'workers' && row[1] === old));
});

test('isolated guarded core rehearsal: interrupted restoration resumes from promoted candidate and repeats safely', async t => {
  const f = setup(t);
  // Model an interruption immediately after the reverse guarded cutover.
  await f.guardedCutover(f.next, f.prior);
  f.sync(target, f.next.root);
  await f.guardedCutover(f.restored, f.next);
  fs.writeFileSync(path.join(f.journalDir, 'coordinated-rollback.json'),
    JSON.stringify({ version: 2, phase: 'workers', currentApi: old, targetApi: target,
      planDigest: protectedPlanDigest(f.config) }), { mode: 0o600 });
  const result = await recoverCoordinatedRollback(f.config, { io: f.actions, journalDir: f.journalDir });
  assert.equal(result.restored, true);
  assert.equal(f.observedApi().root, f.restored.root);
  assert.equal((await recoverCoordinatedRollback(f.config, { io: f.actions, journalDir: f.journalDir })).alreadyRestored, true);
});

test('isolated guard refuses a tampered reverse candidate before forward cutover', async t => {
  const f = setup(t);
  fs.appendFileSync(path.join(f.restored.root, 'server/server.js'), '\n// drift');
  await assert.rejects(coordinatedRollback(f.config, { io: f.actions, journalDir: f.journalDir }), /Release file differs/);
  assert.equal(f.audit.some(row => row[0] === 'guard-cutover'), false);
  assert.equal(fs.existsSync(path.join(f.journalDir, 'coordinated-rollback.json')), false);
});

test('isolated guard enforces candidate attestation role before forward cutover', async t => {
  const f = setup(t);
  f.config.api.restoreCandidate.attestation = 'cb1b11e3-arrival-hotfix';
  await assert.rejects(coordinatedRollback(f.config, { io: f.actions, journalDir: f.journalDir }), /scope mismatch/);
  assert.equal(f.audit.some(row => row[0] === 'guard-cutover'), false);
});
