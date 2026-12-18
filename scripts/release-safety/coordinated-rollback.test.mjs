import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { coordinatedRollback, recoverCoordinatedRollback, workerPlanningTopology, protectedPlanDigest, assertReversePlan } from './coordinated-rollback.mjs';

const old = 'a'.repeat(40);
const target = 'b'.repeat(40);
const contractOld = 'checkout-payment-v2-recovery-2';
const contractTarget = 'checkout-payment-v2-finalize-1';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-coordinated-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const journalDir = path.join(root, 'state');
  fs.mkdirSync(journalDir, { mode: 0o700 });
  const releases = path.join(root, 'frontend');
  fs.mkdirSync(releases);
  for (const [sha, contract] of [[old, contractOld], [target, contractTarget]]) {
    const release = path.join(releases, sha);
    fs.mkdirSync(path.join(release, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(release, 'index.html'), '<script src="/assets/app.js"></script>');
    fs.writeFileSync(path.join(release, 'assets/app.js'), `
      const markers = ["guestInfo", "legalAcceptance", "acceptedTermsAndCancellation"];
      function contract() { return {paymentContractVersion:"${contract}",
        checkoutSessionV2:true,finalizeIntentPersist:true,finalizeIntentRequiredForPi:true,
        frontendRelease:"${sha}"}; }
    `);
  }
  const pointer = path.join(root, 'current');
  fs.symlinkSync(path.join(releases, old), pointer);
  const apiRoot = path.join(root, 'api');
  const prior = path.join(apiRoot, 'prior');
  const next = path.join(apiRoot, 'next');
  const restored = path.join(apiRoot, 'restored-prior');
  for (const dir of [prior, next, restored]) fs.mkdirSync(dir, { recursive: true });
  const manifests = ['prior', 'next', 'restored'].map(name => {
    const file = path.join(root, `${name}.manifest.json`);
    fs.writeFileSync(file, JSON.stringify({ name }));
    return file;
  });
  const [priorManifest, nextManifest, restoredManifest] = manifests;
  const planPath = path.join(journalDir, 'forward.json');
  fs.writeFileSync(planPath, JSON.stringify({
    current: { id: 31, sha: old, root: prior, manifest: priorManifest },
    candidate: { id: 40, sha: target, root: next, manifest: nextManifest },
    rollback: { id: 41, sha: old, root: prior, manifest: priorManifest }
  }), { mode: 0o600 });
  const config = {
    api: {
      current: { sha: old, root: prior, manifest: priorManifest },
      target: { sha: target, root: next, manifest: nextManifest },
      restoreCandidate: { sha: old, root: restored, manifest: restoredManifest },
      restoreRollback: { sha: target, root: next, manifest: nextManifest },
      forwardPlan: planPath
    },
    frontend: {
      current: { commit: old, runId: '1' }, target: { commit: target, runId: '2' },
      releases, pointer
    },
    workers: { currentRoot: prior, targetRoot: next, restoreRoot: restored }
  };
  const live = { api: { id: 31, sha: old, root: prior, contract: contractOld }, workers: prior };
  const calls = [];
  const io = {
    observeApi: async () => ({ ...live.api }),
    stageTarget: async () => path.join(releases, target),
    forwardPreflight: async () => ({
      status: 'preflight_passed', currentId: 31, candidateId: 40, rollbackId: 41
    }),
    verifyReverse: async () => ({
      candidate: { status: 'release_verified', role: 'candidate', sha: old, root: restored,
        paymentContractVersion: contractOld },
      rollback: { status: 'release_verified', role: 'rollback', sha: target, root: next,
        paymentContractVersion: contractTarget }
    }),
    observeWorkers: (sha, releaseRoot) => {
      calls.push(['observeWorkers', sha, releaseRoot]);
      assert.equal(live.api.sha, sha);
      assert.equal(live.workers, releaseRoot);
    },
    forward: async () => {
      calls.push(['forward']);
      live.api = { sha: target, root: next, contract: contractTarget };
    },
    restore: async () => {
      calls.push(['restore']);
      live.api = { sha: old, root: restored, contract: contractOld };
    },
    sync: async (sha, releaseRoot) => {
      calls.push(['sync', sha, releaseRoot]);
      assert.equal(live.api.sha, sha);
      live.workers = releaseRoot;
    },
    activateFrontend: async () => {
      calls.push(['activateFrontend']);
      fs.unlinkSync(pointer);
      fs.symlinkSync(path.join(releases, target), pointer);
    },
    restoreFrontend: async () => {
      calls.push(['restoreFrontend']);
      fs.unlinkSync(pointer);
      fs.symlinkSync(path.join(releases, old), pointer);
    }
  };
  return { config, io, live, calls, journalDir, pointer, prior, next, restored };
}

function pending(f, phase) {
  return JSON.stringify({ version: 2, phase, currentApi: old, targetApi: target,
    planDigest: protectedPlanDigest(f.config) });
}

test('cutover observes actual API, worker and frontend releases in order', async t => {
  const f = fixture(t);
  const result = await coordinatedRollback(f.config, f);
  assert.equal(result.ok, true);
  assert.deepEqual(f.calls.filter(call => ['forward', 'sync', 'activateFrontend'].includes(call[0])), [
    ['forward'], ['sync', target, f.next], ['activateFrontend']
  ]);
  assert.equal(fs.realpathSync(f.pointer), path.join(f.config.frontend.releases, target));
  assert.equal(fs.existsSync(path.join(f.journalDir, 'coordinated-rollback.json')), false);
});

test('failed frontend activation restores API, workers and pointer to independently observed identities', async t => {
  const f = fixture(t);
  f.io.activateFrontend = async () => {
    fs.unlinkSync(f.pointer);
    fs.symlinkSync(path.join(f.config.frontend.releases, target), f.pointer);
    throw new Error('frontend activation interrupted');
  };
  await assert.rejects(coordinatedRollback(f.config, f), /frontend activation interrupted/);
  assert.equal(f.live.api.root, f.restored);
  assert.equal(f.live.workers, f.restored);
  assert.equal(fs.realpathSync(f.pointer), path.join(f.config.frontend.releases, old));
  assert.equal(fs.existsSync(path.join(f.journalDir, 'coordinated-rollback.json')), false);
});

test('mismatched observed API after cutover never activates frontend; journal remains if restoration cannot be observed', async t => {
  const f = fixture(t);
  f.io.forward = async () => { f.live.api = { sha: target, root: f.next, contract: contractOld }; };
  f.io.restore = async () => { throw new Error('reverse API guard unavailable'); };
  await assert.rejects(coordinatedRollback(f.config, f), AggregateError);
  assert.equal(f.calls.some(call => call[0] === 'activateFrontend'), false);
  assert.equal(fs.existsSync(path.join(f.journalDir, 'coordinated-rollback.json')), true);
  f.io.restore = async () => { f.live.api = { sha: old, root: f.restored, contract: contractOld }; };
  const recovered = await recoverCoordinatedRollback(f.config, f);
  assert.equal(recovered.restored, true);
  assert.equal(fs.existsSync(path.join(f.journalDir, 'coordinated-rollback.json')), false);
});

test('worker sync failure rolls API back and never switches frontend', async t => {
  const f = fixture(t);
  const sync = f.io.sync;
  f.io.sync = async (sha, root) => {
    if (sha === target) throw new Error('worker restart failed');
    return sync(sha, root);
  };
  await assert.rejects(coordinatedRollback(f.config, f), /worker restart failed/);
  assert.equal(f.calls.some(call => call[0] === 'activateFrontend'), false);
  assert.equal(f.live.api.root, f.restored);
  assert.equal(f.live.workers, f.restored);
  assert.equal(fs.realpathSync(f.pointer), path.join(f.config.frontend.releases, old));
});

test('does not start a cutover when the observed original API identity differs from the plan', async t => {
  const f = fixture(t);
  f.live.api.sha = target;
  await assert.rejects(coordinatedRollback(f.config, f), /Observed API is not the expected release/);
  assert.equal(f.calls.some(call => call[0] === 'forward'), false);
});

test('interrupted rollback restores independently observed target API and workers before frontend', async t => {
  const f = fixture(t);
  f.live.api = { sha: target, root: f.next, contract: contractTarget };
  f.live.workers = f.next;
  fs.unlinkSync(f.pointer);
  fs.symlinkSync(path.join(f.config.frontend.releases, target), f.pointer);
  fs.writeFileSync(path.join(f.journalDir, 'coordinated-rollback.json'),
    pending(f, 'workers'), { mode: 0o600 });
  const result = await recoverCoordinatedRollback(f.config, f);
  assert.equal(result.restored, true);
  assert.deepEqual(f.calls.filter(call => ['restore', 'sync', 'restoreFrontend'].includes(call[0])), [
    ['restore'], ['sync', old, f.restored], ['restoreFrontend']
  ]);
  assert.equal(fs.realpathSync(f.pointer), path.join(f.config.frontend.releases, old));
});

test('refuses frontend/API mismatch before starting any cutover', async t => {
  const f = fixture(t);
  fs.unlinkSync(f.pointer);
  fs.symlinkSync(path.join(f.config.frontend.releases, target), f.pointer);
  await assert.rejects(coordinatedRollback(f.config, f), /Observed frontend pointer/);
  assert.equal(f.calls.some(call => call[0] === 'forward'), false);
});

test('a concurrent recovery cannot race the coordinated cutover', async t => {
  const f = fixture(t);
  let releaseForward;
  f.io.forward = async () => {
    await new Promise(resolve => { releaseForward = resolve; });
    f.live.api = { sha: target, root: f.next, contract: contractTarget };
  };
  const operation = coordinatedRollback(f.config, f);
  while (!releaseForward) await new Promise(resolve => setImmediate(resolve));
  await assert.rejects(recoverCoordinatedRollback(f.config, f), { code: 'EEXIST' });
  releaseForward();
  await operation;
  assert.equal(fs.existsSync(path.join(f.journalDir, 'coordinator.lock')), false);
});

test('reverse candidate attestation and contract must pass before any API cutover', async t => {
  const f = fixture(t);
  f.io.verifyReverse = async () => ({
    candidate: { status: 'release_verified', role: 'rollback', sha: old,
      root: f.restored, paymentContractVersion: contractOld },
    rollback: { status: 'release_verified', role: 'rollback', sha: target,
      root: f.next, paymentContractVersion: contractTarget }
  });
  await assert.rejects(coordinatedRollback(f.config, f), /Reverse candidate\/rollback guard compatibility/);
  assert.equal(f.calls.some(call => call[0] === 'forward'), false);
  assert.equal(fs.existsSync(path.join(f.journalDir, 'coordinated-rollback.json')), false);
});

test('recovery resumes when the separate restored candidate API is already live', async t => {
  const f = fixture(t);
  f.live.api = { id: 55, sha: old, root: f.restored, contract: contractOld };
  f.live.workers = f.next;
  fs.unlinkSync(f.pointer);
  fs.symlinkSync(path.join(f.config.frontend.releases, target), f.pointer);
  fs.writeFileSync(path.join(f.journalDir, 'coordinated-rollback.json'),
    pending(f, 'workers'), { mode: 0o600 });
  const recovered = await recoverCoordinatedRollback(f.config, f);
  assert.equal(recovered.restored, true);
  assert.equal(f.calls.some(call => call[0] === 'restore'), false);
  assert.equal(f.live.workers, f.restored);
  const repeat = await recoverCoordinatedRollback(f.config, f);
  assert.equal(repeat.alreadyRestored, true);
  assert.equal(f.calls.some(call => call[0] === 'restore'), false);
});

test('a same-contract but wrong API SHA never clears the restoration journal', async t => {
  const f = fixture(t);
  f.live.api = { id: 55, sha: 'c'.repeat(40), root: f.restored, contract: contractOld };
  fs.writeFileSync(path.join(f.journalDir, 'coordinated-rollback.json'),
    pending(f, 'api'), { mode: 0o600 });
  await assert.rejects(recoverCoordinatedRollback(f.config, f), /Observed API is not the expected release/);
  assert.equal(fs.existsSync(path.join(f.journalDir, 'coordinated-rollback.json')), true);
});

test('a wrong worker release or frontend SHA retains the journal despite the correct API', async t => {
  const f = fixture(t);
  f.live.api = { id: 55, sha: old, root: f.restored, contract: contractOld };
  f.live.workers = f.next;
  fs.writeFileSync(path.join(f.journalDir, 'coordinated-rollback.json'),
    pending(f, 'workers'), { mode: 0o600 });
  f.io.sync = async () => {};
  await assert.rejects(recoverCoordinatedRollback(f.config, f), /Expected values to be strictly equal/);
  assert.equal(fs.existsSync(path.join(f.journalDir, 'coordinated-rollback.json')), true);
  f.io.sync = async (_sha, root) => { f.live.workers = root; };
  fs.unlinkSync(f.pointer);
  fs.symlinkSync(path.join(f.config.frontend.releases, target), f.pointer);
  f.io.restoreFrontend = async () => {};
  await assert.rejects(recoverCoordinatedRollback(f.config, f), /Observed frontend pointer/);
  assert.equal(fs.existsSync(path.join(f.journalDir, 'coordinated-rollback.json')), true);
});

test('recovery rejects protected frontend, worker, manifest and forward-plan drift before restoration', async t => {
  for (const mutate of [
    f => { f.config.frontend.target.commit = 'c'.repeat(40); },
    f => { f.config.frontend.target.runId = 'changed'; },
    f => { f.config.workers.targetRoot = f.prior; },
    f => { fs.appendFileSync(f.config.api.restoreCandidate.manifest, ' '); },
    f => { fs.appendFileSync(f.config.api.forwardPlan, ' '); }
  ]) {
    const f = fixture(t);
    fs.writeFileSync(path.join(f.journalDir, 'coordinated-rollback.json'),
      pending(f, 'api'), { mode: 0o600 });
    mutate(f);
    await assert.rejects(recoverCoordinatedRollback(f.config, f),
      /journal does not match|Forward guarded API plan/);
    assert.equal(f.calls.some(call => call[0] === 'restore'), false);
  }
});

test('reverse plan rejects added guard options and substituted release identities', t => {
  const f = fixture(t);
  const base = {
    current: { ...f.config.api.target, id: 45 },
    candidate: { ...f.config.api.restoreCandidate, id: null },
    rollback: { ...f.config.api.restoreRollback, id: null },
    deferSave: false
  };
  assert.doesNotThrow(() => assertReversePlan(base, f.config));
  assert.throws(() => assertReversePlan({ ...base, enableRebookOnCutover: true }, f.config), /Reverse API plan changed/);
  assert.throws(() => assertReversePlan({ ...base, candidate: { ...base.candidate, root: f.prior } }, f.config),
    /Reverse API plan changed/);
});

test('only guard-preflight-identified loopback probes are excluded for the one-API worker planner', t => {
  const f = fixture(t);
  const plan = JSON.parse(fs.readFileSync(f.config.api.forwardPlan));
  const api = (role, port) => ({
    name: `driftdwells-${role.id}`, pid: role.id + 100,
    pm2_env: { pm_id: role.id, pm_exec_path: path.join(role.root, 'server/server.js'),
      pm_cwd: path.join(role.root, 'server'), APP_RELEASE: role.sha,
      PORT: String(port), status: 'online' }
  });
  const worker = { name: 'driftdwells-finalize-worker',
    pm2_env: { pm_id: 7, pm_exec_path: path.join(f.prior, 'server/scripts/runCheckoutFinalizationWorker.js') } };
  const three = [api(plan.current, 5000), api(plan.candidate, 5001), api(plan.rollback, 5002), worker];
  assert.deepEqual(workerPlanningTopology(three, { activeId: 31, guardPlan: plan }), [three[0], worker]);
  assert.throws(() => workerPlanningTopology([...three, api({ ...plan.candidate, id: 99 }, 5003)],
    { activeId: 31, guardPlan: plan }), /probe topology changed/);
  assert.throws(() => workerPlanningTopology(three, { activeId: 99, guardPlan: plan }), /probe topology changed/);
  three[1].pm2_env.PORT = '5000';
  assert.throws(() => workerPlanningTopology(three, { activeId: 31, guardPlan: plan }), /probe topology changed/);
});
