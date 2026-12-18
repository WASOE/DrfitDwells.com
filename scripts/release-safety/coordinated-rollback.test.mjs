import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { coordinatedRollback, recoverCoordinatedRollback } from './coordinated-rollback.mjs';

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
  const planPath = path.join(journalDir, 'forward.json');
  fs.writeFileSync(planPath, JSON.stringify({
    current: { sha: old, root: prior, manifest: 'prior.manifest.json' },
    candidate: { sha: target, root: next, manifest: 'next.manifest.json' },
    rollback: { sha: old, root: prior, manifest: 'prior.manifest.json' }
  }), { mode: 0o600 });
  const config = {
    api: {
      current: { sha: old, root: prior, manifest: 'prior.manifest.json' },
      target: { sha: target, root: next, manifest: 'next.manifest.json' },
      restoreCandidate: { sha: old, root: restored, manifest: 'restored.manifest.json' },
      restoreRollback: { sha: target, root: next, manifest: 'next.manifest.json' },
      forwardPlan: planPath
    },
    frontend: {
      current: { commit: old, runId: '1' }, target: { commit: target, runId: '2' },
      releases, pointer
    },
    workers: { currentRoot: prior, targetRoot: next, restoreRoot: restored }
  };
  const live = { api: { sha: old, root: prior, contract: contractOld }, workers: prior };
  const calls = [];
  const io = {
    observeApi: async () => ({ ...live.api }),
    stageTarget: async () => path.join(releases, target),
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
    JSON.stringify({ version: 1, phase: 'workers', currentApi: old, targetApi: target }), { mode: 0o600 });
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
