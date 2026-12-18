import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createInventory } from './frontend-inventory.mjs';
import { prepareRelease } from './atomic-frontend.mjs';
import { deployAtomicProduction, contractFromVerifiedRelease, recoverAtomicProduction } from './atomic-production.mjs';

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
      ...(contractFromVerifiedEvidence ? { paymentContractVersion: 'checkout-payment-v2-finalize-1' } : {})
    };
  };
  const smokeContracts = [];
  await deployAtomicProduction({ runId: '2', commit, previousRunId: '1', previousCommit,
    apiCommit: 'c'.repeat(40), releases, state, pointer, sharedAssets, stableTest, rollback: true,
    token: 'token', originIp: '127.0.0.1', key: 'pk_live_mock', download,
    smoke: async ({ expectedContractVersion }) => { smokeContracts.push(expectedContractVersion); return { ok: true }; },
    observeTest: async () => [{ protocol: 'http:' }, { protocol: 'https:' }],
    verifyTest: async () => ({ ok: true }), verifyAssets: async () => ({ ok: true }) });
  const candidateDownload = downloads.find(item => item.requested === commit);
  const previousDownload = downloads.find(item => item.requested === previousCommit);
  assert.equal(candidateDownload.contractFromVerifiedEvidence, true);
  assert.equal('expectedContractVersion' in candidateDownload, false);
  assert.equal('contractFromVerifiedEvidence' in previousDownload, false);
  assert.equal('expectedContractVersion' in previousDownload, false);
  assert.ok(smokeContracts.length > 0);
  assert.ok(smokeContracts.every(value => value === 'checkout-payment-v2-finalize-1'));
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
      ...(contractFromVerifiedEvidence ? { paymentContractVersion: 'checkout-payment-v2-finalize-1' } : {})
    };
  };
  let smokeCalls = 0;
  const smokeContracts = [];
  await assert.rejects(deployAtomicProduction({
    runId: '2', commit, previousRunId: '1', previousCommit,
    apiCommit: 'c'.repeat(40), releases, state, pointer, sharedAssets, stableTest, rollback: true,
    token: 'token', originIp: '127.0.0.1', key: 'pk_live_mock', download,
    smoke: async ({ expectedContractVersion }) => {
      smokeCalls += 1;
      smokeContracts.push(expectedContractVersion);
      return { ok: smokeCalls !== 2 };
    },
    observeTest: async () => [{ protocol: 'http:' }, { protocol: 'https:' }],
    verifyTest: async () => ({ ok: true }), verifyAssets: async () => ({ ok: true })
  }), /Smoke failed/);
  assert.equal(smokeCalls, 3);
  assert.deepEqual(smokeContracts, [
    'checkout-payment-v2-finalize-1',
    'checkout-payment-v2-finalize-1',
    'checkout-payment-v2-recovery-2'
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
  const contracts = [];
  const recovered = await recoverAtomicProduction({
    previousCommit,
    apiCommit: 'c'.repeat(40),
    releases,
    state,
    pointer,
    token: 'token',
    smoke: async ({ expectedContractVersion }) => {
      contracts.push(expectedContractVersion);
      return { ok: true };
    }
  });
  assert.equal(recovered.active, fs.realpathSync(previous));
  assert.equal(fs.realpathSync(pointer), fs.realpathSync(previous));
  assert.deepEqual(contracts, ['checkout-payment-v2-recovery-2']);
});
