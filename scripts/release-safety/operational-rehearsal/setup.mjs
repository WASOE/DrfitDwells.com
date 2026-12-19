import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createInventory } from '../frontend-inventory.mjs';
import { prepareRelease } from '../atomic-frontend.mjs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { ROLES } = require('../../../ops/driftdwells-production/sync-worker-releases.cjs');
const { API_PRODUCTION_FLAGS, WORKER_PRODUCTION_FLAGS, CRITICAL_RELEASE_FILES } =
  require('../../../ops/driftdwells-production/arrivalEmailGuard.cjs');
const root = '/home/illoc/releases';
const state = '/home/illoc/rehearsal';
const old = 'a'.repeat(40);
const next = 'b'.repeat(40);
const oldContract = 'checkout-payment-v2-recovery-2';
const nextContract = 'checkout-payment-v2-finalize-1';
fs.mkdirSync(root, { recursive: true });
fs.mkdirSync(state, { recursive: true, mode: 0o700 });
fs.mkdirSync('/home/illoc/shared/driftdwells-uploads', { recursive: true });

const server = `
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const sha = process.env.APP_RELEASE;
const contract = fs.readFileSync(path.join(__dirname, '../shared/payments/productionPaymentContract.js'), 'utf8')
  .match(/PRODUCTION_PAYMENT_CONTRACT_VERSION = "([^"]+)"/)[1];
http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  const common = { applicationRelease: sha, paymentContractVersion: contract };
  const body = url === '/api/health' ? { status: 'OK', database: 'connected', ...common }
    : url === '/api/bookings/checkout-capabilities' ? { success: true, contractVersion: 2,
      checkoutSessionV2: true, finalizeIntentPersist: true, finalizeIntentRequiredForPi: true, ...common }
    : url === '/api/availability' ? { success: true, data: { cabins: [] } }
    : url === '/api/ops/session' ? { success: true, data: { authenticated: req.headers.authorization === 'Bearer isolated-token' } }
    : url === '/api/ops/readiness/summary' ? { success: true, data: { readinessByModule: { api: true } } }
    : { success: true };
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify(body));
}).listen(Number(process.env.PORT), process.env.API_HOST || '0.0.0.0');
`;

function packageApi(name, sha, contract) {
  const dir = path.join(root, `${name}-${sha.slice(0, 7)}`);
  const contents = {
    'server/server.js': server,
    'server/bootstrap/startApiProcess.js': 'module.exports = {};',
    'server/config/database.js': "mongoose.set('autoIndex', false); mongoose.set('autoCreate', false); ({autoIndex: false, autoCreate: false});",
    'shared/payments/productionPaymentContract.js': `export const PRODUCTION_PAYMENT_CONTRACT_VERSION = "${contract}";`,
    'ecosystem.config.cjs': `module.exports = { apps: [{
      name: 'driftdwells-arrival-automation-worker',
      env_production: ${JSON.stringify(WORKER_PRODUCTION_FLAGS)}
    }] };`,
    'server/scripts/apiStartupNoIndexDdl.test.cjs': "require('node:test')('isolated startup index gate', () => {});"
  };
  for (const relative of CRITICAL_RELEASE_FILES) if (!contents[relative]) contents[relative] = 'module.exports = {};';
  for (const role of ROLES) contents[role.script] = role.id === 'arrival'
    ? `console.log(JSON.stringify({source:'arrival-automation-worker',phase:'health',
      running:true,lastTickAt:new Date().toISOString(),lastTickError:null}));setInterval(()=>{},1000);`
    : 'setInterval(()=>{},1000);';
  const files = Object.entries(contents).map(([relative, text]) => {
    const file = path.join(dir, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    return { path: relative, hash: crypto.createHash('sha1')
      .update(`blob ${Buffer.byteLength(text)}\0${text}`).digest('hex') };
  });
  fs.writeFileSync(path.join(dir, 'DEPLOYED_GIT_SHA'), sha);
  fs.writeFileSync(path.join(dir, 'server/.env'),
    [...Object.entries(API_PRODUCTION_FLAGS).map(([key, value]) => `${key}=${value}`),
      'MONGODB_URI=mongodb://127.0.0.1:1/isolated'].join('\n'));
  fs.mkdirSync(path.join(dir, 'server/node_modules/dotenv'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'server/node_modules/dotenv/index.js'),
    "exports.parse=raw=>Object.fromEntries(String(raw).trim().split(/\\n/).map(line=>line.split('=')));");
  fs.mkdirSync(path.join(dir, 'server/node_modules/mongoose'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'server/node_modules/mongoose/index.js'),
    "exports.connect=async()=>{};exports.disconnect=async()=>{};exports.connection={collection:()=>({countDocuments:async()=>0})};");
  const manifest = path.join(dir, 'release.manifest.json');
  fs.writeFileSync(manifest, JSON.stringify({ sha, files }));
  return { sha, root: dir, manifest };
}
const prior = packageApi('api-prior', old, oldContract);
const target = packageApi('api-next', next, nextContract);
const restored = packageApi('api-restored-prior', old, oldContract);

const frontend = path.join(root, 'frontend');
const releases = path.join(frontend, 'releases');
const sharedAssets = path.join(frontend, 'shared-assets');
const stableTest = path.join(frontend, 'stable-test');
const frontendState = path.join(frontend, 'state');
for (const dir of [releases, sharedAssets, stableTest, frontendState])
  fs.mkdirSync(dir, { recursive: true });
for (const [sha, contract] of [[old, oldContract], [next, nextContract]]) {
  const source = path.join(state, `source-${sha[0]}`);
  fs.mkdirSync(path.join(source, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(source, 'index.html'), `<script type="module" src="/assets/app-${sha[0]}.js"></script>`);
  fs.writeFileSync(path.join(source, 'assets', `app-${sha[0]}.js`), `
    const markers = ["guestInfo", "legalAcceptance", "acceptedTermsAndCancellation"];
    function contract() { return {paymentContractVersion:"${contract}",
      checkoutSessionV2:true,finalizeIntentPersist:true,finalizeIntentRequiredForPi:true,
      frontendRelease:"${sha}"}; }`);
  prepareRelease({ source, inventory: createInventory(source, sha, 'production'),
    releases, sharedAssets, stableTest });
}
const pointer = path.join(frontend, 'current');
fs.symlinkSync(path.join(releases, old), pointer);
const journalDir = path.join(state, 'coordinator-state');
fs.mkdirSync(journalDir, { mode: 0o700 });
const forwardPlan = path.join(state, 'forward.json');
const config = {
  api: { current: prior, target, restoreCandidate: restored, restoreRollback: target, forwardPlan },
  frontend: { current: { commit: old, runId: '1' }, target: { commit: next, runId: '2' },
    releases, sharedAssets, stableTest, state: frontendState, pointer },
  workers: { currentRoot: prior.root, targetRoot: target.root, restoreRoot: restored.root }
};
const configPath = path.join(state, 'config.json');
fs.writeFileSync(configPath, JSON.stringify(config), { mode: 0o600 });
const roleNames = {
  finalize: 'finalize-worker', arrival: 'arrival-automation-worker',
  confirmation: 'confirmation-worker', 'paid-checkout-reconciler': 'paid-checkout-reconciler',
  'hold-expiry': 'accommodation-hold-expiry-worker',
  'split-payment-collection': 'split-payment-collection-worker'
};
const apps = [{ name: `driftdwells-production-${old.slice(0, 12)}`,
  script: path.join(prior.root, 'server/server.js'), cwd: path.join(prior.root, 'server'),
  env: { ...API_PRODUCTION_FLAGS, APP_RELEASE: old, PORT: '5000', NODE_ENV: 'production',
    API_HOST: '0.0.0.0', REBOOK_ENABLED: 'false' }, exec_mode: 'fork', instances: 1 }];
for (const role of ROLES.filter(item => item.required)) {
  apps.push({ name: `driftdwells-${roleNames[role.id]}`,
    script: path.join(prior.root, role.script), cwd: path.join(prior.root, 'server'),
    env: { ...role.expectedFlags, ...(role.id === 'arrival' ? WORKER_PRODUCTION_FLAGS : {}) },
    exec_mode: 'fork', instances: 1 });
}
fs.writeFileSync(path.join(state, 'initial.config.json'), JSON.stringify({ apps }), { mode: 0o600 });
console.log(JSON.stringify({ configPath, journalDir, forwardPlan, prior, target, restored, pointer }));
