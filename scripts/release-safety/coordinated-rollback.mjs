#!/usr/bin/env node
// Operator-invoked B1 rollback. The guarded API cutover, worker re-pin and
// frontend activation are separate operations; this journal keeps them in one
// recoverable transaction. Nothing here changes payment configuration.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { deployAtomicProduction, recoverAtomicProduction, stageAtomicProduction } from './atomic-production.mjs';
import { contractFromVerifiedRelease } from './atomic-production.mjs';

const require = createRequire(import.meta.url);
const { planWorkerReleaseSync, verifyAppliedTopology } = require('../../ops/driftdwells-production/sync-worker-releases.cjs');
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const GUARD = path.join(REPO, 'ops/driftdwells-production/deploy-api-guarded.cjs');
const SYNC = path.join(REPO, 'ops/driftdwells-production/sync-worker-releases.cjs');
const SHA = /^[a-f0-9]{40}$/;

function assertSha(value) {
  if (!SHA.test(value || '')) throw new Error('Full API and frontend release SHAs are required');
}

function save(file, value) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value), { flag: 'wx', mode: 0o600 });
  fs.renameSync(tmp, file);
}

function lockState(journalDir) {
  if (!journalDir || !fs.lstatSync(journalDir).isDirectory() || (fs.statSync(journalDir).mode & 0o077)) {
    throw new Error('A private (0700) coordinator state directory is required');
  }
  const lock = path.join(journalDir, 'coordinator.lock');
  fs.mkdirSync(lock, { mode: 0o700 }); // exclusive; an interrupted lock needs operator inspection
  return () => fs.rmdirSync(lock);
}

function run(script, args) {
  return JSON.parse(execFileSync(process.execPath, [script, ...args], {
    encoding: 'utf8', maxBuffer: 16 * 1024 * 1024
  }));
}

function apps() {
  return JSON.parse(execFileSync('pm2', ['jlist'], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }));
}

async function observeApi() {
  const listener = execFileSync('ss', ['-H', '-ltnp', 'sport = :5000'], { encoding: 'utf8' }).trim().split('\n');
  if (listener.length !== 1 || !/:(?:5000)\s/.test(listener[0])) {
    throw new Error('Production API listener is not unique');
  }
  const pid = Number(listener[0].match(/pid=(\d+)/)?.[1]);
  if (!Number.isSafeInteger(pid)) throw new Error('Production API listener has no observable process owner');
  const processes = apps().filter(app => app?.pm2_env?.status === 'online' && app.pid === pid &&
    /\/server\/server\.js$/.test(app.pm2_env.pm_exec_path || ''));
  if (processes.length !== 1) throw new Error('Production API identity is not unique');
  const app = processes[0];
  const [health, capabilities] = await Promise.all([
    fetch('http://127.0.0.1:5000/api/health', { headers: { connection: 'close' },
      signal: AbortSignal.timeout(10000) }).then(r => r.json()),
    fetch('http://127.0.0.1:5000/api/bookings/checkout-capabilities', { headers: { connection: 'close' },
      signal: AbortSignal.timeout(10000) }).then(r => r.json())
  ]);
  if (health.status !== 'OK' || health.database !== 'connected' ||
      health.applicationRelease !== capabilities.applicationRelease ||
      health.paymentContractVersion !== capabilities.paymentContractVersion ||
      app.pm2_env.APP_RELEASE !== health.applicationRelease ||
      fs.realpathSync(`/proc/${app.pid}/cwd`) !== app.pm2_env.pm_cwd) {
    throw new Error('Observed API process and HTTP release identities disagree');
  }
  return { id: app.pm2_env.pm_id, sha: health.applicationRelease,
    root: path.dirname(app.pm2_env.pm_cwd), contract: capabilities.paymentContractVersion };
}

export function workerPlanningTopology(currentApps, { activeId, guardPlan } = {}) {
  if (!guardPlan) return currentApps;
  const expected = [
    [guardPlan.current, 5000], [guardPlan.candidate, 5001], [guardPlan.rollback, 5002]
  ];
  const apis = currentApps.filter(app => /\/server\.js$/.test(app.pm2_env?.pm_exec_path || ''));
  if (apis.length !== 3 || activeId !== guardPlan.current.id ||
      expected.some(([role, port]) => {
        const app = apis.find(item => item.pm2_env.pm_id === role.id);
        return !app || app.pm2_env.status !== 'online' || Number(app.pm2_env.PORT) !== port ||
          app.pm2_env.APP_RELEASE !== role.sha ||
          app.pm2_env.pm_cwd !== path.join(fs.realpathSync(role.root), 'server');
      })) throw new Error('Guarded API probe topology changed after read-only preflight');
  // The worker planner requires exactly one API. The deployment guard has
  // already checked all three live processes, listeners and worker roles;
  // only the two exact, identified loopback probes are excluded here.
  return currentApps.filter(app => ![guardPlan.candidate.id, guardPlan.rollback.id].includes(app.pm2_env?.pm_id));
}

function observeWorkers(sha, root, guarded = undefined) {
  const currentApps = apps();
  const plan = planWorkerReleaseSync({
    apps: workerPlanningTopology(currentApps, guarded), targetSha: sha, releaseRoot: root
  });
  const issues = verifyAppliedTopology({ apps: currentApps, releaseRoot: fs.realpathSync(root) });
  if (!plan.ok || plan.actions.some(action => action.action !== 'up_to_date') || issues.length) {
    throw new Error('Observed worker release/roles/flags do not match the requested API release');
  }
  return { sha, root: fs.realpathSync(root) };
}

function assertApi(actual, expected) {
  if (actual.sha !== expected.sha || fs.realpathSync(actual.root) !== fs.realpathSync(expected.root)) {
    throw new Error(`Observed API is not the expected release (${expected.sha})`);
  }
}

function pointerRelease(config) {
  return fs.realpathSync(config.frontend.pointer || '/home/illoc/releases/frontend/current');
}

function assertFrontend(config, commit) {
  const releases = fs.realpathSync(config.frontend.releases || '/home/illoc/releases/frontend/releases');
  if (pointerRelease(config) !== path.join(releases, commit)) {
    throw new Error(`Observed frontend pointer is not ${commit}`);
  }
}

function assertPair(config, api, expectedApi, frontendCommit, workerRoot, observe = observeWorkers, guarded = undefined) {
  assertApi(api, expectedApi);
  assertFrontend(config, frontendCommit);
  const contract = contractFromVerifiedRelease(pointerRelease(config));
  if (api.contract !== contract) throw new Error('Independently observed frontend/API contracts disagree');
  observe(expectedApi.sha, workerRoot, guarded);
}

function validate(config) {
  for (const role of ['current', 'target', 'restoreCandidate', 'restoreRollback']) {
    const release = config.api?.[role];
    assertSha(release?.sha);
    if (!release.root || !release.manifest) throw new Error(`Missing guarded API ${role} release/manifest`);
  }
  if (config.api.restoreCandidate.sha !== config.api.current.sha ||
      config.api.restoreRollback.sha !== config.api.target.sha ||
      fs.realpathSync(config.api.restoreCandidate.root) === fs.realpathSync(config.api.current.root) ||
      fs.realpathSync(config.api.restoreCandidate.root) === fs.realpathSync(config.api.target.root)) {
    throw new Error('Reverse cutover must promote a separate candidate-attested prior release');
  }
  for (const role of ['current', 'target']) assertSha(config.frontend?.[role]?.commit);
  if (!config.api.forwardPlan || !config.frontend.current.runId || !config.frontend.target.runId ||
      !config.workers.currentRoot || !config.workers.targetRoot || !config.workers.restoreRoot ||
      fs.realpathSync(config.workers.restoreRoot) !== fs.realpathSync(config.api.restoreCandidate.root)) {
    throw new Error('Incomplete protected rollback configuration');
  }
  const forward = JSON.parse(fs.readFileSync(config.api.forwardPlan, 'utf8'));
  if (fs.statSync(config.api.forwardPlan).mode & 0o077 ||
      forward.current?.sha !== config.api.current.sha ||
      forward.candidate?.sha !== config.api.target.sha ||
      forward.rollback?.sha !== config.api.current.sha ||
      fs.realpathSync(forward.current.root) !== fs.realpathSync(config.api.current.root) ||
      fs.realpathSync(forward.candidate.root) !== fs.realpathSync(config.api.target.root) ||
      fs.realpathSync(forward.rollback.root) !== fs.realpathSync(config.api.current.root) ||
      forward.current.manifest !== config.api.current.manifest ||
      forward.candidate.manifest !== config.api.target.manifest ||
      forward.rollback.manifest !== config.api.current.manifest) {
    throw new Error('Forward guarded API plan does not match the independently specified releases');
  }
}

export function protectedPlanDigest(config) {
  const file = name => ({
    path: path.resolve(name),
    digest: crypto.createHash('sha256').update(fs.readFileSync(name)).digest('hex')
  });
  const roles = Object.fromEntries(['current', 'target', 'restoreCandidate', 'restoreRollback'].map(role => [
    role, { sha: config.api[role].sha, root: fs.realpathSync(config.api[role].root),
      manifest: file(config.api[role].manifest) }
  ]));
  const protectedPlan = {
    config, api: roles, forwardPlan: file(config.api.forwardPlan),
    frontend: {
      current: config.frontend.current, target: config.frontend.target,
      releases: config.frontend.releases, state: config.frontend.state,
      pointer: config.frontend.pointer, sharedAssets: config.frontend.sharedAssets,
      stableTest: config.frontend.stableTest
    },
    workers: Object.fromEntries(['currentRoot', 'targetRoot', 'restoreRoot']
      .map(key => [key, fs.realpathSync(config.workers[key])]))
  };
  return crypto.createHash('sha256').update(JSON.stringify(protectedPlan)).digest('hex');
}

function reversePlan(config, currentId) {
  return {
    current: { ...config.api.target, id: currentId },
    candidate: { ...config.api.restoreCandidate, id: null },
    rollback: { ...config.api.restoreRollback, id: null },
    deferSave: false
  };
}

export function assertReversePlan(plan, config) {
  const expected = reversePlan(config, plan.current?.id);
  const ids = ['candidate', 'rollback'].map(role => plan[role]?.id);
  for (const [index, role] of ['candidate', 'rollback'].entries()) expected[role].id = ids[index];
  if (!Number.isSafeInteger(plan.current?.id) ||
      ids.some(id => id != null && !Number.isSafeInteger(id)) ||
      JSON.stringify(plan) !== JSON.stringify(expected)) {
    throw new Error('Reverse API plan changed');
  }
}

function verifiedProbe(app, role, release) {
  const pid = app?.pid;
  let observed;
  try {
    if (Number.isSafeInteger(pid) && pid > 0) {
      observed = Object.fromEntries(fs.readFileSync(`/proc/${pid}/environ`, 'utf8')
        .split('\0').filter(Boolean).map(entry => [
          entry.slice(0, entry.indexOf('=')), entry.slice(entry.indexOf('=') + 1)
        ]));
    }
  } catch { return false; }
  if (!app || app.pm2_env?.status !== 'online' ||
      app.pm2_env?.pm_exec_path !== path.join(fs.realpathSync(release.root), 'server/server.js') ||
      app.pm2_env?.pm_cwd !== path.join(fs.realpathSync(release.root), 'server') ||
      app.pm2_env?.APP_RELEASE !== release.sha || Number(app.pm2_env?.PORT) !== (role === 'candidate' ? 5001 : 5002) ||
      !Number.isSafeInteger(app.pm2_env?.pm_id) || !Number.isSafeInteger(app.pid) || app.pid <= 0 ||
      fs.realpathSync(`/proc/${app.pid}/cwd`) !== app.pm2_env.pm_cwd ||
      observed?.pm_exec_path !== app.pm2_env.pm_exec_path ||
      Number(observed?.pm_id) !== app.pm2_env.pm_id || observed?.name !== app.name) return false;
  return true;
}

function makeDefaultIO(config, journalDir) {
  const planPath = path.join(journalDir, 'reverse-api-plan.json');
  const validationPath = path.join(journalDir, 'reverse-release-validation.json');
  const frontend = config.frontend;
  const deploy = (target, current, apiSha) => deployAtomicProduction({
    runId: target.runId, commit: target.commit,
    previousRunId: current.runId, previousCommit: current.commit,
    apiCommit: apiSha, rollback: true,
    token: process.env.OPS_VERIFY_TOKEN,
    originIp: process.env.DRIFT_ORIGIN_IP,
    key: process.env.VITE_STRIPE_PUBLISHABLE_KEY,
    releases: frontend.releases, state: frontend.state, pointer: frontend.pointer,
    sharedAssets: frontend.sharedAssets, stableTest: frontend.stableTest
  });
  return {
    observeApi, observeWorkers, pointerRelease: () => pointerRelease(config),
    stageTarget: () => stageAtomicProduction({
      runId: frontend.target.runId, commit: frontend.target.commit,
      key: process.env.VITE_STRIPE_PUBLISHABLE_KEY,
      contractFromVerifiedEvidence: true,
      allowVerifiedExisting: true,
      releases: frontend.releases, state: frontend.state,
      sharedAssets: frontend.sharedAssets, stableTest: frontend.stableTest
    }).release,
    forwardPreflight: () => run(GUARD, [config.api.forwardPlan]),
    verifyReverse: initialId => {
      if (fs.existsSync(validationPath)) {
        if (fs.statSync(validationPath).mode & 0o077) throw new Error('Reverse release validation is not private');
        const existing = JSON.parse(fs.readFileSync(validationPath, 'utf8'));
        assertReversePlan(existing, config);
        if (existing.current.id !== initialId || existing.candidate.id != null || existing.rollback.id != null) {
          throw new Error('Reverse release validation identity drifted');
        }
      } else save(validationPath, reversePlan(config, initialId));
      const candidate = run(GUARD, [validationPath, '--verify-candidate']);
      const rollback = run(GUARD, [validationPath, '--verify-rollback']);
      return { candidate, rollback };
    },
    forward: () => {
      run(GUARD, [config.api.forwardPlan]); // fresh read-only preflight
      return run(GUARD, [config.api.forwardPlan, '--cutover']);
    },
    restore: async () => {
      const active = await observeApi();
      assertApi(active, config.api.target);
      if (!fs.existsSync(planPath)) save(planPath, reversePlan(config, active.id));
      const plan = JSON.parse(fs.readFileSync(planPath));
      if (fs.statSync(planPath).mode & 0o077) throw new Error('Reverse API plan is not private');
      assertReversePlan(plan, config);
      // The listener and HTTP attestation above establish the new active PM2
      // identity even if a failed guarded cutover recreated the target API.
      if (plan.current.id !== active.id) {
        plan.current.id = active.id;
        // Guard rollback can delete the old probes. Re-observe rather than
        // trusting persisted IDs; the guard will revalidate the whole topology.
        plan.candidate.id = null;
        plan.rollback.id = null;
        save(planPath, plan);
      }
      for (const role of ['candidate', 'rollback']) {
        const matches = apps().filter(app => {
          try { return verifiedProbe(app, role, config.api[role === 'candidate' ? 'restoreCandidate' : 'restoreRollback']); }
          catch { return false; }
        });
        if (matches.length > 1) throw new Error(`Reverse ${role} probe identity is ambiguous`);
        if (plan[role].id == null && matches.length === 1) {
          plan[role].id = matches[0].pm2_env.pm_id;
          save(planPath, plan);
        } else if (plan[role].id == null) {
          const probe = run(GUARD, [planPath, `--${role}`]);
          plan[role].id = probe.id;
          save(planPath, plan);
        } else if (matches.length !== 1 || matches[0].pm2_env.pm_id !== plan[role].id) {
          throw new Error(`Reverse ${role} probe identity drifted`);
        }
      }
      run(GUARD, [planPath]); // read-only guarded preflight
      return run(GUARD, [planPath, '--cutover']);
    },
    sync: (sha, root) => run(SYNC, ['--sha', sha, '--release-root', root, '--apply', '--confirm-worker-sync']),
    activateFrontend: () => deploy(frontend.target, frontend.current, config.api.target.sha),
    restoreFrontend: async () => {
      if (fs.existsSync(path.join(frontend.state || '/home/illoc/releases/frontend/state', 'activation.json'))) {
        return recoverAtomicProduction({
          previousCommit: frontend.current.commit, apiCommit: config.api.current.sha,
          token: process.env.OPS_VERIFY_TOKEN,
          releases: frontend.releases, state: frontend.state, pointer: frontend.pointer
        });
      }
      if (pointerRelease(config) !== path.join(fs.realpathSync(frontend.releases || '/home/illoc/releases/frontend/releases'), frontend.current.commit)) {
        return deploy(frontend.current, frontend.target, config.api.current.sha);
      }
    }
  };
}

async function rollbackCore(config, { io, journalDir } = {}) {
  validate(config);
  if (!journalDir || !fs.lstatSync(journalDir).isDirectory() || (fs.statSync(journalDir).mode & 0o077)) {
    throw new Error('A private (0700) coordinator state directory is required');
  }
  const journal = path.join(journalDir, 'coordinated-rollback.json');
  if (fs.existsSync(journal)) throw new Error('Interrupted coordinated rollback requires recovery');
  const actions = io || makeDefaultIO(config, journalDir);
  const initial = await actions.observeApi();
  assertApi(initial, config.api.current);
  const preflight = await actions.forwardPreflight();
  const forwardPlan = JSON.parse(fs.readFileSync(config.api.forwardPlan, 'utf8'));
  if (preflight.status !== 'preflight_passed' || preflight.currentId !== initial.id ||
      preflight.candidateId !== forwardPlan.candidate.id ||
      preflight.rollbackId !== forwardPlan.rollback.id) {
    throw new Error('Forward API guard preflight did not establish the specified live topology');
  }
  assertPair(config, initial, config.api.current, config.frontend.current.commit,
    config.workers.currentRoot, actions.observeWorkers, { activeId: initial.id, guardPlan: forwardPlan });
  // The target contract is compiled from an independently verified, staged
  // production artifact before any API or worker mutation.
  const staged = await actions.stageTarget();
  const targetContract = contractFromVerifiedRelease(staged);
  const reverse = await actions.verifyReverse(initial.id);
  if (reverse.candidate?.status !== 'release_verified' || reverse.candidate.role !== 'candidate' ||
      reverse.candidate.sha !== config.api.restoreCandidate.sha ||
      reverse.candidate.root !== fs.realpathSync(config.api.restoreCandidate.root) ||
      reverse.candidate.paymentContractVersion !== initial.contract ||
      reverse.rollback?.status !== 'release_verified' || reverse.rollback.role !== 'rollback' ||
      reverse.rollback.sha !== config.api.restoreRollback.sha ||
      reverse.rollback.root !== fs.realpathSync(config.api.restoreRollback.root) ||
      reverse.rollback.paymentContractVersion !== targetContract) {
    throw new Error('Reverse candidate/rollback guard compatibility is not established');
  }
  const planDigest = protectedPlanDigest(config);
  save(journal, { version: 2, phase: 'prepared', currentApi: initial.sha, targetApi: config.api.target.sha, planDigest });
  try {
    await actions.forward();
    const target = await actions.observeApi();
    assertApi(target, config.api.target);
    if (target.contract !== targetContract) {
      throw new Error('Observed target API contract differs from the verified target frontend contract');
    }
    save(journal, { version: 2, phase: 'api', currentApi: initial.sha, targetApi: target.sha, planDigest });
    await actions.sync(target.sha, config.workers.targetRoot);
    actions.observeWorkers(target.sha, config.workers.targetRoot);
    save(journal, { version: 2, phase: 'workers', currentApi: initial.sha, targetApi: target.sha, planDigest });
    await actions.activateFrontend();
    assertPair(config, await actions.observeApi(), config.api.target, config.frontend.target.commit,
      config.workers.targetRoot, actions.observeWorkers);
    fs.unlinkSync(journal);
    return { ok: true, apiSha: target.sha, frontendSha: config.frontend.target.commit };
  } catch (error) {
    // Keep the journal until all three release identities are observed on the
    // original pair. Never declare restoration based on a command's exit code.
    try { await recoverCore(config, { io: actions, journalDir }); }
    catch (restoreError) { throw new AggregateError([error, restoreError], 'Coordinated rollback restoration incomplete; journal retained'); }
    throw error;
  }
}

async function recoverCore(config, { io, journalDir } = {}) {
  validate(config);
  if (!journalDir || !fs.lstatSync(journalDir).isDirectory() || (fs.statSync(journalDir).mode & 0o077)) {
    throw new Error('A private (0700) coordinator state directory is required');
  }
  const journal = path.join(journalDir, 'coordinated-rollback.json');
  const actions = io || makeDefaultIO(config, journalDir);
  if (!fs.existsSync(journal)) {
    const observed = await actions.observeApi();
    const expected = fs.realpathSync(observed.root) === fs.realpathSync(config.api.restoreCandidate.root)
      ? config.api.restoreCandidate : config.api.current;
    const workerRoot = expected === config.api.restoreCandidate
      ? config.workers.restoreRoot : config.workers.currentRoot;
    assertPair(config, observed, expected, config.frontend.current.commit,
      workerRoot, actions.observeWorkers);
    return { ok: true, restored: true, alreadyRestored: true };
  }
  const pending = JSON.parse(fs.readFileSync(journal, 'utf8'));
  if (pending.version !== 2 || !['prepared', 'api', 'workers'].includes(pending.phase) ||
      pending.currentApi !== config.api.current.sha || pending.targetApi !== config.api.target.sha ||
      pending.planDigest !== protectedPlanDigest(config)) {
    throw new Error('Coordinated rollback journal does not match the protected release plan');
  }
  const observed = await actions.observeApi();
  if (observed.sha === config.api.target.sha) {
    assertApi(observed, config.api.target);
    await actions.restore();
  } else {
    const expected = fs.realpathSync(observed.root) === fs.realpathSync(config.api.restoreCandidate.root)
      ? config.api.restoreCandidate : config.api.current;
    assertApi(observed, expected);
  }
  const restored = await actions.observeApi();
  const root = fs.realpathSync(restored.root) === fs.realpathSync(config.api.restoreCandidate.root)
    ? config.workers.restoreRoot : config.workers.currentRoot;
  assertApi(restored, root === config.workers.restoreRoot ? config.api.restoreCandidate : config.api.current);
  await actions.sync(config.api.current.sha, root);
  actions.observeWorkers(config.api.current.sha, root);
  await actions.restoreFrontend();
  assertPair(config, await actions.observeApi(),
    root === config.workers.restoreRoot ? config.api.restoreCandidate : config.api.current,
    config.frontend.current.commit, root, actions.observeWorkers);
  fs.unlinkSync(journal);
  return { ok: true, restored: true };
}

export async function coordinatedRollback(config, options = {}) {
  const unlock = lockState(options.journalDir);
  try { return await rollbackCore(config, options); }
  finally { unlock(); }
}

export async function recoverCoordinatedRollback(config, options = {}) {
  const unlock = lockState(options.journalDir);
  try { return await recoverCore(config, options); }
  finally { unlock(); }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [operation, configPath, journalDir] = process.argv.slice(2);
    if (!['rollback', 'recover'].includes(operation) || !configPath || !journalDir ||
        !fs.lstatSync(configPath).isFile() || (fs.statSync(configPath).mode & 0o077)) {
      throw new Error('Usage: coordinated-rollback.mjs rollback|recover <private-config.json> <private-state-dir>');
    }
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    console.log(JSON.stringify(await (operation === 'rollback' ? coordinatedRollback(config, { journalDir }) :
      recoverCoordinatedRollback(config, { journalDir }))));
  } catch (error) { console.error(`[coordinated-rollback] ${error.message}`); process.exitCode = 1; }
}
