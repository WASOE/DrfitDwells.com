#!/usr/bin/env bash
set -euo pipefail
trap 'rc=$?; if [[ $rc -ne 0 ]]; then echo "PM2_FAILURE_LOGS"; pm2 logs --nostream --lines 15 || true; fi' EXIT
export OPS_VERIFY_TOKEN=isolated-token
export VITE_STRIPE_PUBLISHABLE_KEY=pk_test_isolated
export DRIFT_ORIGIN_IP=127.0.0.1
export NODE_OPTIONS="--require=/workspace/scripts/release-safety/operational-rehearsal/fetch-trace.cjs"
echo "REHEARSAL_RUNTIME=$(node -v) PM2=$(pm2 -v | tail -1) SCENARIO=${1:-success}"
mkdir -p "$PM2_HOME"
node scripts/release-safety/operational-rehearsal/setup.mjs
pm2 start /home/illoc/rehearsal/initial.config.json > /home/illoc/rehearsal/initial-pm2.log
node --input-type=module <<'JS'
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
const config = JSON.parse(fs.readFileSync('/home/illoc/rehearsal/config.json'));
const apps = JSON.parse(execFileSync('pm2', ['jlist']));
const current = apps.find(app => app.pm2_env.pm_exec_path.endsWith('/server/server.js'));
if (!current || current.pm2_env.status !== 'online') throw new Error('Current PM2 process missing');
fs.writeFileSync(config.api.forwardPlan, JSON.stringify({
  current: { ...config.api.current, id: current.pm2_env.pm_id },
  candidate: { ...config.api.target, id: null },
  rollback: { ...config.api.current, id: null }
}), { mode: 0o600 });
JS
GUARD=ops/driftdwells-production/deploy-api-guarded.cjs
PLAN=/home/illoc/rehearsal/forward.json
CONFIG=/home/illoc/rehearsal/config.json
STATE=/home/illoc/rehearsal/coordinator-state
COORDINATOR=scripts/release-safety/coordinated-rollback.mjs
node "$GUARD" "$PLAN" --candidate > /home/illoc/rehearsal/forward-candidate.json
node -e "const fs=require('fs');const p='$PLAN';const v=JSON.parse(fs.readFileSync(p));v.candidate.id=JSON.parse(fs.readFileSync('/home/illoc/rehearsal/forward-candidate.json')).id;fs.writeFileSync(p,JSON.stringify(v),{mode:0o600})"
node "$GUARD" "$PLAN" --rollback > /home/illoc/rehearsal/forward-rollback.json
node --input-type=module <<'JS'
import fs from 'node:fs';
const file = '/home/illoc/rehearsal/forward.json';
const plan = JSON.parse(fs.readFileSync(file));
plan.candidate.id = JSON.parse(fs.readFileSync('/home/illoc/rehearsal/forward-candidate.json')).id;
plan.rollback.id = JSON.parse(fs.readFileSync('/home/illoc/rehearsal/forward-rollback.json')).id;
fs.writeFileSync(file, JSON.stringify(plan), { mode: 0o600 });
JS
node "$GUARD" "$PLAN" > /home/illoc/rehearsal/forward-preflight.json
echo "FORWARD_PREFLIGHT=$(cat /home/illoc/rehearsal/forward-preflight.json)"
case "${1:-success}" in
  success|failed-activation)
    if [[ "$1" == failed-activation ]]; then export REHEARSAL_FAIL_ACTIVATION=1; fi
    if node --import ./scripts/release-safety/operational-rehearsal/register.mjs \
      "$COORDINATOR" rollback "$CONFIG" "$STATE"; then
      [[ "$1" == success ]] || { echo "Expected activation failure"; exit 1; }
    else
      [[ "$1" == failed-activation ]] || { echo "Unexpected rollback failure"; exit 1; }
    fi
    ;;
  interrupted-probe|changed-id)
    node "$GUARD" "$PLAN" --cutover > /home/illoc/rehearsal/forward-cutover.json
    node --input-type=module <<'JS'
import fs from 'node:fs';
import { protectedPlanDigest } from './scripts/release-safety/coordinated-rollback.mjs';
const config = JSON.parse(fs.readFileSync('/home/illoc/rehearsal/config.json'));
const journal = '/home/illoc/rehearsal/coordinator-state/coordinated-rollback.json';
fs.writeFileSync(journal, JSON.stringify({ version: 2, phase: 'api', currentApi: config.api.current.sha,
  targetApi: config.api.target.sha, planDigest: protectedPlanDigest(config) }), { mode: 0o600 });
JS
    ACTIVE_ID="$(node -e "const a=JSON.parse(require('child_process').execFileSync('pm2',['jlist']));console.log(a.find(x=>x.pm2_env.PORT==='5000').pm2_env.pm_id)")"
    node --input-type=module - "$ACTIVE_ID" <<'JS'
import fs from 'node:fs';
const config = JSON.parse(fs.readFileSync('/home/illoc/rehearsal/config.json'));
const plan = { current: { ...config.api.target, id: Number(process.argv[2]) },
  candidate: { ...config.api.restoreCandidate, id: null },
  rollback: { ...config.api.restoreRollback, id: null }, deferSave: false };
fs.writeFileSync('/home/illoc/rehearsal/coordinator-state/reverse-api-plan.json',
  JSON.stringify(plan), { mode: 0o600 });
JS
    if [[ "$1" == interrupted-probe ]]; then
      node "$GUARD" "$STATE/reverse-api-plan.json" --candidate > /home/illoc/rehearsal/orphan-candidate.json
      echo "UNJOURNALED_PROBE=$(cat /home/illoc/rehearsal/orphan-candidate.json)"
    else
      # The target API is genuinely restarted under a new PM2 identity.
      pm2 delete "$ACTIVE_ID"
      node --input-type=module <<'JS'
import fs from 'node:fs';
const config = JSON.parse(fs.readFileSync('/home/illoc/rehearsal/config.json'));
const app = { name: `driftdwells-production-${config.api.target.sha.slice(0, 12)}${Date.now().toString(16)}`,
  script: `${config.api.target.root}/server/server.js`,
  cwd: `${config.api.target.root}/server`, exec_mode: 'fork', instances: 1,
  env: { ...Object.fromEntries(fs.readFileSync(`${config.api.target.root}/server/.env`, 'utf8')
    .trim().split('\n').map(line => line.split('='))),
    PORT: '5000', NODE_ENV: 'production', API_HOST: '0.0.0.0',
    APP_RELEASE: config.api.target.sha, REBOOK_ENABLED: 'false' } };
fs.writeFileSync('/home/illoc/rehearsal/replacement.json', JSON.stringify({ apps: [app] }), { mode: 0o600 });
JS
      pm2 start /home/illoc/rehearsal/replacement.json
    fi
    node --import ./scripts/release-safety/operational-rehearsal/register.mjs \
      "$COORDINATOR" recover "$CONFIG" "$STATE"
    node --import ./scripts/release-safety/operational-rehearsal/register.mjs \
      "$COORDINATOR" recover "$CONFIG" "$STATE"
    ;;
  *) echo "Unknown scenario $1"; exit 2 ;;
esac
node --input-type=module <<'JS'
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
const config = JSON.parse(fs.readFileSync('/home/illoc/rehearsal/config.json'));
const apps = JSON.parse(execFileSync('pm2', ['jlist']));
const apis = apps.filter(app => app.pm2_env.pm_exec_path?.endsWith('/server/server.js'));
const workers = apps.filter(app => app.name.startsWith('driftdwells') && !apis.includes(app));
const listener = execFileSync('ss', ['-H', '-ltnp', 'sport = :5000'], { encoding: 'utf8' }).trim();
const listenerPid = Number(listener.match(/pid=(\d+)/)?.[1]);
const expectedApi = process.env.REHEARSAL_SCENARIO === 'success' ? config.api.target : config.api.restoreCandidate;
const expectedWorkers = process.env.REHEARSAL_SCENARIO === 'success' ?
  config.workers.targetRoot : config.workers.restoreRoot;
const observedProcess = app => Object.fromEntries(fs.readFileSync(`/proc/${app.pid}/environ`, 'utf8')
  .split('\0').filter(Boolean).map(entry => [entry.slice(0, entry.indexOf('=')), entry.slice(entry.indexOf('=') + 1)]));
const final = { listenerPid, api: apis.map(app => ({ id: app.pm2_env.pm_id, pid: app.pid,
  sha: app.pm2_env.APP_RELEASE, root: app.pm2_env.pm_cwd,
  observedCwd: fs.realpathSync(`/proc/${app.pid}/cwd`) })),
  workers: workers.map(app => ({ role: app.name, id: app.pm2_env.pm_id, pid: app.pid,
    executable: app.pm2_env.pm_exec_path, cwd: fs.realpathSync(`/proc/${app.pid}/cwd`),
    processExec: observedProcess(app).pm_exec_path, processId: observedProcess(app).pm_id })),
  frontend: fs.realpathSync(config.frontend.pointer),
  pendingJournal: fs.existsSync('/home/illoc/rehearsal/coordinator-state/coordinated-rollback.json') };
console.log(`FINAL_IDENTITIES=${JSON.stringify(final)}`);
if (final.api.length !== 1 || final.workers.length !== 6 || final.pendingJournal ||
    listenerPid !== final.api[0].pid ||
    final.api[0].sha !== expectedApi.sha || final.api[0].root !== `${expectedApi.root}/server` ||
    final.api[0].observedCwd !== `${expectedApi.root}/server` ||
    final.workers.some(row => row.cwd !== `${expectedWorkers}/server` ||
      !row.executable.startsWith(`${expectedWorkers}/server/scripts/`) ||
      row.processExec !== row.executable || Number(row.processId) !== row.id) ||
    final.frontend !== `${config.frontend.releases}/${process.env.REHEARSAL_SCENARIO === 'success' ?
      config.frontend.target.commit : config.frontend.current.commit}`) process.exitCode = 1;
JS
