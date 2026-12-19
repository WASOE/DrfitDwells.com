import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createInventory } from './frontend-inventory.mjs';
import { prepareRelease } from './atomic-frontend.mjs';
import { deployAtomicProduction, contractFromVerifiedRelease, recoverAtomicProduction, stageAtomicProduction } from './atomic-production.mjs';
import { scriptFromRelease, smokeProduction } from './production-smoke.mjs';

function thaw(dir) {
  try { fs.chmodSync(dir, 0o755); } catch {}
  try { for (const entry of fs.readdirSync(dir, { withFileTypes: true })) if (entry.isDirectory() && !entry.isSymbolicLink()) thaw(path.join(dir, entry.name)); } catch {}
}

function artifact(root, commit, label, contract = null) {
  const dir = path.join(root, label); fs.mkdirSync(path.join(dir, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'index.html'), `<script type="module" src="/assets/${label}.js"></script>`);
  fs.writeFileSync(path.join(dir, 'assets', `${label}.js`), contract ? `
    const markers = ["guestInfo", "legalAcceptance", "acceptedTermsAndCancellation"];
    function contract(){return {paymentContractVersion:"${contract}",
      checkoutSessionV2:true,finalizeIntentPersist:true,finalizeIntentRequiredForPi:true,
      frontendRelease:"${commit}"}}
  ` : label);
  return { dir, inventory: createInventory(dir, commit, 'production') };
}

/**
 * Run the real production smoke (not a stubbed {ok:true}) against a controlled
 * fetch that serves exactly the requested release asset and contract.
 */
function realSmoke(args, servedContract = args.expectedContractVersion) {
  return smokeProduction({
    origin: 'https://driftdwells.com',
    token: 'token',
    ...args,
    fetchImpl: async (url) => {
      const route = new URL(url).pathname;
      if (route === '/api/health') {
        return Response.json({ status: 'OK', database: 'connected', applicationRelease: args.expectedApiRelease });
      }
      if (route === '/api/bookings/config') return Response.json({ success: true });
      if (route === '/api/bookings/checkout-capabilities') {
        return Response.json({
          success: true,
          contractVersion: 2,
          paymentContractVersion: servedContract,
          checkoutSessionV2: true,
          finalizeIntentPersist: true,
          finalizeIntentRequiredForPi: true
        });
      }
      if (route === '/api/ops/session') return Response.json({ success: true, data: { authenticated: true } });
      if (route === '/api/ops/readiness/summary') return Response.json({ success: true, data: { readinessByModule: {} } });
      return new Response(
        `<html><script type="module" src="${args.releaseAsset}"></script></html>`,
        { headers: { 'content-type': 'text/html' } }
      );
    }
  });
}

test('coordinated staging requires the artifact contract from verified release evidence', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-atomic-stage-evidence-'));
  t.after(() => { thaw(root); fs.rmSync(root, { recursive: true, force: true }); });
  const commit = 'b'.repeat(40);
  const source = artifact(root, commit, 'candidate', 'checkout-payment-v2-finalize-1');
  for (const dir of ['releases', 'state', 'shared-assets', 'stable-test']) {
    fs.mkdirSync(path.join(root, dir), { mode: 0o755 });
    fs.chmodSync(path.join(root, dir), 0o755);
  }
  let observed;
  const options = {
    runId: '2', commit, key: 'pk_test_fixture', contractFromVerifiedEvidence: true,
    releases: path.join(root, 'releases'), state: path.join(root, 'state'),
    sharedAssets: path.join(root, 'shared-assets'), stableTest: path.join(root, 'stable-test'),
    download: options => {
      observed = options;
      fs.cpSync(source.dir, options.destination, { recursive: true });
      return { ok: true, inventory: source.inventory, workflowRunId: '2', artifactDigest: 'digest' };
    }
  };
  const staged = stageAtomicProduction(options);
  assert.equal(observed.contractFromVerifiedEvidence, true);
  assert.equal(contractFromVerifiedRelease(staged.release), 'checkout-payment-v2-finalize-1');
  const repeated = stageAtomicProduction({ ...options, allowVerifiedExisting: true });
  assert.equal(repeated.release, staged.release);
  fs.chmodSync(path.join(staged.release, 'index.html'), 0o644);
  fs.writeFileSync(path.join(staged.release, 'index.html'), 'tampered');
  assert.throws(() => stageAtomicProduction({ ...options, allowVerifiedExisting: true }), /Prepared release mismatch/);
});

test('candidate-only assets are checked at the origin only after the pointer switch', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-atomic-production-'));
  t.after(() => { thaw(root); fs.rmSync(root, { recursive: true, force: true }); });
  const releases = path.join(root, 'releases'); const state = path.join(root, 'state');
  const sharedAssets = path.join(root, 'shared-assets'); const stableTest = path.join(root, 'stable-test');
  for (const dir of [releases, state, sharedAssets, stableTest]) { fs.mkdirSync(dir, { mode: 0o755 }); fs.chmodSync(dir, 0o755); }
  const previousCommit = 'a'.repeat(40); const commit = 'b'.repeat(40); const previousArtifact = artifact(root, previousCommit, 'previous'); const candidateArtifact = artifact(root, commit, 'candidate');
  const previous = prepareRelease({ source: previousArtifact.dir, inventory: previousArtifact.inventory, releases, sharedAssets, stableTest });
  const pointer = path.join(root, 'current'); fs.symlinkSync(previous, pointer);
  const byCommit = new Map([[previousCommit, previousArtifact], [commit, candidateArtifact]]);
  const download = ({ commit: requested, destination }) => {
    const selected = byCommit.get(requested); fs.cpSync(selected.dir, destination, { recursive: true });
    return { ok: true, inventory: selected.inventory };
  };
  let originChecks = 0;
  const result = await deployAtomicProduction({ runId: '2', commit, previousRunId: '1', previousCommit,
    apiCommit: 'c'.repeat(40), releases, state, pointer, sharedAssets, stableTest,
    token: 'token', originIp: '127.0.0.1', key: 'pk_live_mock', download,
    smoke: async () => ({ ok: true }), observeTest: async () => [{ protocol: 'http:' }, { protocol: 'https:' }],
    verifyTest: async () => ({ ok: true }), verifyAssets: async ({ assets }) => {
      originChecks += 1;
      assert.equal(fs.realpathSync(pointer), path.join(fs.realpathSync(releases), commit));
      assert.ok(assets.some(asset => asset.path === 'assets/candidate.js'));
      return { ok: true };
    } });
  assert.equal(result.active, path.join(fs.realpathSync(releases), commit));
  assert.equal(originChecks, 1);
});


test('rollback verifies and smokes the rollback release contract, not the current one', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-atomic-production-rollback-'));
  t.after(() => { thaw(root); fs.rmSync(root, { recursive: true, force: true }); });
  const releases = path.join(root, 'releases'); const state = path.join(root, 'state');
  const sharedAssets = path.join(root, 'shared-assets'); const stableTest = path.join(root, 'stable-test');
  for (const dir of [releases, state, sharedAssets, stableTest]) { fs.mkdirSync(dir, { mode: 0o755 }); fs.chmodSync(dir, 0o755); }
  const previousCommit = 'a'.repeat(40); const commit = 'b'.repeat(40);
  const previousArtifact = artifact(root, previousCommit, 'previous', 'checkout-payment-v2-recovery-2');
  const candidateArtifact = artifact(root, commit, 'candidate', 'checkout-payment-v2-finalize-1');
  const previous = prepareRelease({ source: previousArtifact.dir, inventory: previousArtifact.inventory, releases, sharedAssets, stableTest });
  const pointer = path.join(root, 'current'); fs.symlinkSync(previous, pointer);
  const byCommit = new Map([[previousCommit, previousArtifact], [commit, candidateArtifact]]);
  const downloads = [];
  const download = (options) => {
    const { commit: requested, destination, contractFromVerifiedEvidence, expectedContractVersion } = options;
    downloads.push({
      requested,
      ...('contractFromVerifiedEvidence' in options ? { contractFromVerifiedEvidence } : {}),
      ...('expectedContractVersion' in options ? { expectedContractVersion } : {})
    });
    const selected = byCommit.get(requested); fs.cpSync(selected.dir, destination, { recursive: true });
    return {
      ok: true,
      inventory: selected.inventory,
      ...(contractFromVerifiedEvidence ? { paymentContractVersion: requested === previousCommit
        ? 'checkout-payment-v2-recovery-2' : 'checkout-payment-v2-finalize-1' } : {})
    };
  };
  const smokeCalls = [];
  const result = await deployAtomicProduction({ runId: '2', commit, previousRunId: '1', previousCommit,
    apiCommit: 'c'.repeat(40), releases, state, pointer, sharedAssets, stableTest, rollback: true,
    token: 'token', originIp: '127.0.0.1', key: 'pk_live_mock', download,
    smoke: async args => { smokeCalls.push(args); return realSmoke(args); },
    observeTest: async () => [{ protocol: 'http:' }, { protocol: 'https:' }],
    verifyTest: async () => ({ ok: true }), verifyAssets: async () => ({ ok: true }) });
  const candidateDownload = downloads.find(item => item.requested === commit);
  const previousDownload = downloads.find(item => item.requested === previousCommit);
  assert.equal(candidateDownload.contractFromVerifiedEvidence, true);
  assert.equal('expectedContractVersion' in candidateDownload, false);
  assert.equal(previousDownload.contractFromVerifiedEvidence, true);
  assert.equal('expectedContractVersion' in previousDownload, false);
  const target = path.join(fs.realpathSync(releases), commit);
  assert.equal(result.active, target);
  assert.deepEqual(smokeCalls.map(call => call.expectedContractVersion), [
    'checkout-payment-v2-finalize-1',
    'checkout-payment-v2-finalize-1'
  ]);
  assert.deepEqual(smokeCalls.map(call => call.releaseAsset), [
    scriptFromRelease(fs.realpathSync(previous)),
    scriptFromRelease(target)
  ]);
});

test('recovery contract requires one agreed compiled contract', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-atomic-contract-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'assets'));
  fs.writeFileSync(path.join(root, 'index.html'), '<script src="/assets/app.js"></script>');
  fs.writeFileSync(path.join(root, 'assets/app.js'), 'const markers = ["guestInfo"];');
  assert.throws(() => contractFromVerifiedRelease(root), /no agreed compiled payment contract/);
});

test('failed rollback activation restores the current frontend and smokes the compatible pair', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-atomic-production-failed-rollback-'));
  t.after(() => { thaw(root); fs.rmSync(root, { recursive: true, force: true }); });
  const releases = path.join(root, 'releases'); const state = path.join(root, 'state');
  const sharedAssets = path.join(root, 'shared-assets'); const stableTest = path.join(root, 'stable-test');
  for (const dir of [releases, state, sharedAssets, stableTest]) { fs.mkdirSync(dir, { mode: 0o755 }); fs.chmodSync(dir, 0o755); }
  const previousCommit = 'a'.repeat(40); const commit = 'b'.repeat(40);
  const previousArtifact = artifact(root, previousCommit, 'previous', 'checkout-payment-v2-recovery-2');
  const candidateArtifact = artifact(root, commit, 'candidate', 'checkout-payment-v2-finalize-1');
  const previous = prepareRelease({ source: previousArtifact.dir, inventory: previousArtifact.inventory, releases, sharedAssets, stableTest });
  const pointer = path.join(root, 'current'); fs.symlinkSync(previous, pointer);
  const byCommit = new Map([[previousCommit, previousArtifact], [commit, candidateArtifact]]);
  const download = (options) => {
    const { commit: requested, destination, contractFromVerifiedEvidence } = options;
    const selected = byCommit.get(requested); fs.cpSync(selected.dir, destination, { recursive: true });
    return {
      ok: true,
      inventory: selected.inventory,
      ...(contractFromVerifiedEvidence ? { paymentContractVersion: requested === previousCommit
        ? 'checkout-payment-v2-recovery-2' : 'checkout-payment-v2-finalize-1' } : {})
    };
  };
  const smokeCalls = [];
  await assert.rejects(deployAtomicProduction({
    runId: '2', commit, previousRunId: '1', previousCommit,
    apiCommit: 'c'.repeat(40), releases, state, pointer, sharedAssets, stableTest, rollback: true,
    token: 'token', originIp: '127.0.0.1', key: 'pk_live_mock', download,
    smoke: async args => {
      smokeCalls.push(args);
      try {
        // Real smoke failure on the target: the API still reports the current
        // contract while the rollback target expects its own contract.
        return smokeCalls.length === 2
          ? await realSmoke(args, 'checkout-payment-v2-recovery-2')
          : await realSmoke(args);
      } catch (err) {
        return { ok: false, error: err.message };
      }
    },
    observeTest: async () => [{ protocol: 'http:' }, { protocol: 'https:' }],
    verifyTest: async () => ({ ok: true }), verifyAssets: async () => ({ ok: true })
  }), /Smoke failed/);
  assert.equal(smokeCalls.length, 3);
  assert.deepEqual(smokeCalls.map(call => call.expectedContractVersion), [
    'checkout-payment-v2-finalize-1',
    'checkout-payment-v2-finalize-1',
    'checkout-payment-v2-recovery-2'
  ]);
  assert.deepEqual(smokeCalls.map(call => call.releaseAsset), [
    scriptFromRelease(fs.realpathSync(previous)),
    scriptFromRelease(path.join(fs.realpathSync(releases), commit)),
    scriptFromRelease(fs.realpathSync(previous))
  ]);
  assert.equal(fs.realpathSync(pointer), fs.realpathSync(previous));
});

test('interrupted activation recovery smokes the restored release contract', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-atomic-production-recovery-'));
  t.after(() => { thaw(root); fs.rmSync(root, { recursive: true, force: true }); });
  const releases = path.join(root, 'releases'); const state = path.join(root, 'state');
  const sharedAssets = path.join(root, 'shared-assets'); const stableTest = path.join(root, 'stable-test');
  for (const dir of [releases, state, sharedAssets, stableTest]) { fs.mkdirSync(dir, { mode: 0o755 }); fs.chmodSync(dir, 0o755); }
  const previousCommit = 'a'.repeat(40); const candidateCommit = 'b'.repeat(40);
  const previousArtifact = artifact(root, previousCommit, 'previous', 'checkout-payment-v2-recovery-2');
  const candidateArtifact = artifact(root, candidateCommit, 'candidate', 'checkout-payment-v2-finalize-1');
  const previous = prepareRelease({ source: previousArtifact.dir, inventory: previousArtifact.inventory, releases, sharedAssets, stableTest });
  const candidate = prepareRelease({ source: candidateArtifact.dir, inventory: candidateArtifact.inventory, releases, sharedAssets, stableTest });
  const pointer = path.join(root, 'current'); fs.symlinkSync(candidate, pointer);
  fs.writeFileSync(path.join(state, 'activation.json'), JSON.stringify({
    version: 1, previous, candidate, pointer, phase: 'switched'
  }));
  const calls = [];
  const recovered = await recoverAtomicProduction({
    previousCommit,
    apiCommit: 'c'.repeat(40),
    releases,
    state,
    pointer,
    token: 'token',
    smoke: async args => {
      calls.push(args);
      return realSmoke(args);
    }
  });
  assert.equal(recovered.active, fs.realpathSync(previous));
  assert.equal(fs.realpathSync(pointer), fs.realpathSync(previous));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].releaseAsset, scriptFromRelease(fs.realpathSync(previous)));
  assert.equal(calls[0].expectedContractVersion, 'checkout-payment-v2-recovery-2');
  assert.equal(calls[0].expectedApiRelease, 'c'.repeat(40));
});
