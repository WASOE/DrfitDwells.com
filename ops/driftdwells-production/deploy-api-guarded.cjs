#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { pathToFileURL } = require('node:url');
const { execFileSync, spawnSync } = require('node:child_process');

// Read by the API process itself at startup (server.js post-connect runtime).
const API_RUNTIME_FLAGS = [
  'OPS_ICAL_SYNC_SCHEDULER_ENABLED', 'MESSAGE_SCHEDULER_WORKER_ENABLED',
  'MESSAGE_DISPATCHER_ENABLED', 'OPS_PUSH_SCHEDULER_WORKER_ENABLED',
  'SMTP_HEALTH_SCHEDULER_ENABLED'
];
// Consumed only by the dedicated worker scripts; the shared .env enables them for those workers.
const DEDICATED_WORKER_FLAGS = [
  'BOOKING_CONFIRMATION_DELIVERY_WORKER_ENABLED', 'ACCOMMODATION_CHECKOUT_HOLD_EXPIRY_EXECUTE',
  'SPLIT_PAYMENT_COLLECTION_WORKER_ENABLED', 'FINALIZE_JOB_EXECUTE'
];
const DISABLED_API_FLAGS = [...API_RUNTIME_FLAGS, ...DEDICATED_WORKER_FLAGS];
const DEDICATED_WORKER_START =
  /\b(?:start|run)(?:SplitPaymentCollection|BookingConfirmationDelivery|CheckoutFinalization|AccommodationCheckoutHoldExpiry)\w*\s*\(/;
// Required dedicated worker roles. Additional online workers (for example
// build-enquiry email) are allowed; missing, offline, or duplicate required
// roles are not. Matched against the PM2 name and executable basename.
const REQUIRED_WORKER_ROLES = [
  {
    id: 'confirmation',
    match: /confirmation-worker|runBookingConfirmationDeliveryWorker/i
  },
  {
    id: 'hold-expiry',
    match: /accommodation-hold-expiry|runAccommodationCheckoutHoldExpiryWorker/i
  },
  {
    id: 'split-payment-collection',
    match: /split-payment-collection|runSplitPaymentCollectionWorker/i
  },
  {
    id: 'finalize',
    match: /finalize-worker|runCheckoutFinalizationWorker/i
  },
  {
    id: 'paid-checkout-reconciler',
    match: /paid-checkout-reconciler|runPaidCheckoutReconciler/i
  },
  {
    id: 'arrival',
    match: /arrival-automation-worker|runArrivalAutomationWorker/i
  }
];
const fail = message => { throw new Error(message); };
const { ensureReleaseUploadsLink } = require(path.join(__dirname, 'ensure-shared-uploads.cjs'));
const {
  apiArrivalErrors,
  workerArrivalErrors,
  workerRuntimeHealthErrors,
  observeArrivalRuntimeHealth,
  readArrivalQueueCounts,
  missingCriticalFiles,
  committedProductionErrors
} = require(path.join(__dirname, 'arrivalEmailGuard.cjs'));
const SHARED_UPLOADS = '/home/illoc/shared/driftdwells-uploads';
const COMPOSITES = Object.freeze({
  '2a47276-pr43': {
    root: '/home/illoc/releases/arrival-automation-worker-2a47276c38486db90ae57782ab09f02d1135b452',
    base: '2a47276c38486db90ae57782ab09f02d1135b452',
    manifestSha256: 'c7ff507742f036e6384ce5fab3dd9a04b790b78249c853c325663abc97d6c253',
    fileCount: 1002,
    legacyName: 'driftdwells-production-2a47276c3848act17',
    roles: ['current'],
    parkedEcosystemDefaults: true,
    files: Object.freeze({
      'ecosystem.config.cjs': ['25b82ca9b252d818a674a6033f27df2c07b53ef4', 'a0778113d4de0a2bbdc965c43c40e7b6ba46ba4f'],
      'server/scripts/runArrivalAutomationWorker.js': ['d139b247b41877123ca867bbd3ecc18c0d8cfc9a', 'e407d4dd0e8ab5d99390d171ac69eb5d4d2fcb74'],
      'server/services/messaging/arrival/arrivalWorkerClaimPolicy.js': ['03dc04babeee42b735f70b23ddce10aadad4355a', 'ea8a59a5194d4a14dad26b13e254ff7d83a52bff']
    })
  },
  'cb1b11e3-arrival-hotfix': {
    root: '/home/illoc/releases/api-cb1b11e3-arrival',
    base: 'cb1b11e3ad7d35e4190c148217fa1f520041894d',
    manifestSha256: '48f8b77a47ad8601ff4659fcf1661682c548511fdf232d11d708ca5f38f0c931',
    fileCount: 1095,
    legacyName: null,
    roles: ['current', 'rollback'],
    files: Object.freeze({
      'server/scripts/retireLegacyArrivalJobs.cjs': ['b432ac496790e246d4044cbd3af985fc32ed8857', '2179480bf1079de3b9a17c902328acc590abb4f8']
    })
  }
});
const pm2 = args => execFileSync('pm2', args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
const getApps = () => JSON.parse(pm2(['jlist']));
const isApi = app => /\/server\.js$/.test(app.pm2_env.pm_exec_path || '');
const isWorker = app => app.name.startsWith('driftdwells') && !isApi(app);

function workerIdentity(app) {
  return `${app.name || ''}\0${path.basename(app.pm2_env?.pm_exec_path || '')}`;
}

function assertWorkerTopology(apps) {
  const workers = apps.filter(isWorker);
  if (!workers.length) fail('Dedicated worker topology differs');
  if (workers.some(app => app.pm2_env.status !== 'online')) {
    fail('Dedicated worker topology differs');
  }
  if (new Set(workers.map(app => app.pm2_env.pm_exec_path)).size !== workers.length) {
    fail('Dedicated worker topology differs');
  }
  for (const role of REQUIRED_WORKER_ROLES) {
    const matches = workers.filter(app => role.match.test(workerIdentity(app)));
    if (matches.length !== 1) fail(`Required worker role missing or duplicated: ${role.id}`);
    if (role.id === 'arrival') {
      const errors = [
        ...workerArrivalErrors(matches[0].pm2_env || {}),
        ...workerRuntimeHealthErrors(matches[0].arrivalHealth, matches[0].arrivalHealth?.now)
      ];
      if (errors.length) fail(errors.join(' '));
    }
  }
  return workers.map(app => ({
    id: app.pm2_env.pm_id,
    pid: app.pid,
    restarts: app.pm2_env.restart_time
  }));
}

function lstatOrNull(target) {
  try { return fs.lstatSync(target); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function linkSharedUploads(roots, sharedPath = SHARED_UPLOADS) {
  const ranked = [...roots].sort((left, right) => {
    const leftLink = lstatOrNull(path.join(left, 'uploads'));
    const rightLink = lstatOrNull(path.join(right, 'uploads'));
    return Number(Boolean(leftLink && leftLink.isSymbolicLink())) - Number(Boolean(rightLink && rightLink.isSymbolicLink()));
  });
  const reports = [];
  for (const root of ranked) {
    let report = ensureReleaseUploadsLink(root, sharedPath);
    if (report.action === 'foreign-symlink') report = ensureReleaseUploadsLink(root, sharedPath);
    if (!['already-linked', 'created-symlink', 'preserved-and-linked'].includes(report.action)) {
      fail(`Release uploads were not linked to ${sharedPath} (${report.action}): ${root}`);
    }
    reports.push(report);
  }
  return reports;
}

function verifyFiles(root, manifest, expectedSha) {
  if (!/^[a-f0-9]{40}$/.test(expectedSha) || manifest.sha !== expectedSha) fail('Release SHA mismatch');
  if (!manifest.files?.length || !manifest.files.some(file => file.path.startsWith('shared/'))) {
    fail('Incomplete release manifest');
  }
  for (const required of ['server/server.js', 'server/config/database.js', 'server/bootstrap/startApiProcess.js']) {
    if (!manifest.files.some(file => file.path === required)) fail('Startup files missing from manifest');
  }
  const seen = new Set();
  for (const file of manifest.files) {
    if (seen.has(file.path) || file.path.includes('\0') || path.isAbsolute(file.path) ||
        file.path.split('/').some(part => part === '..' || part === '.')) fail('Unsafe manifest path');
    seen.add(file.path);
    const filename = path.resolve(root, file.path);
    if (!filename.startsWith(path.resolve(root) + path.sep)) fail('Release path escapes root');
    if (!fs.lstatSync(filename).isFile() || fs.realpathSync(filename) !== filename) fail('Release file is not isolated');
    const contents = fs.readFileSync(filename);
    const hash = crypto.createHash('sha1').update(`blob ${contents.length}\0`).update(contents).digest('hex');
    if (hash !== file.hash) fail(`Release file differs: ${file.path}`);
  }
  for (const filename of ['server/server.js', 'server/bootstrap/startApiProcess.js']) {
    const source = fs.readFileSync(path.join(root, filename), 'utf8');
    if (/\.(?:syncIndexes|createIndexes?|dropIndexes?|ensureIndexes|createCollection)\s*\(/.test(source)) {
      fail('Startup index or collection work detected');
    }
    if (DEDICATED_WORKER_START.test(source)) fail('API entrypoint starts a dedicated worker');
  }
  const database = fs.readFileSync(path.join(root, 'server/config/database.js'), 'utf8');
  for (const key of ['autoIndex', 'autoCreate']) {
    if (!database.includes(`mongoose.set('${key}', false)`) || !database.includes(`${key}: false`)) {
      fail('Automatic database schema work is not disabled');
    }
  }
  return true;
}

function compositeManifest(raw, role, root, item) {
  const composite = item.attestation != null ? COMPOSITES[item.attestation] : null;
  if (!composite) fail('Unknown composite attestation');
  if (!composite.roles.includes(role) || root !== composite.root || item.sha !== composite.base) {
    fail('Composite attestation scope mismatch');
  }
  if (crypto.createHash('sha256').update(raw).digest('hex') !== composite.manifestSha256) {
    fail('Composite original manifest fingerprint mismatch');
  }
  const manifest = JSON.parse(raw);
  if (manifest.sha !== composite.base || manifest.files?.length !== composite.fileCount) fail('Composite manifest identity mismatch');
  const seen = new Set();
  const files = manifest.files.map(file => {
    const expected = composite.files[file.path];
    if (!expected) return file;
    if (seen.has(file.path) || file.hash !== expected[0]) fail('Composite original file mismatch');
    seen.add(file.path);
    return { ...file, hash: expected[1] };
  });
  if (seen.size !== Object.keys(composite.files).length) fail('Composite hotfix files missing');
  return { ...manifest, files };
}

function verifyRelease(root, item, role) {
  const raw = fs.readFileSync(item.manifest);
  if (item.attestation != null) {
    const composite = COMPOSITES[item.attestation];
    if (!composite) fail(`Unknown composite attestation: ${item.attestation}`);
    const manifest = compositeManifest(raw, role, root, item);
    verifyFiles(root, manifest, composite.base);
    return item.attestation;
  }
  verifyFiles(root, JSON.parse(raw), item.sha);
  return null;
}

function currentProvenance(item) {
  const composite = item.attestation != null ? COMPOSITES[item.attestation] : null;
  if (!composite) return { sha: item.sha };
  return {
    attestation: item.attestation,
    base: composite.base,
    originalManifestSha256: composite.manifestSha256,
    files: composite.fileCount,
    hotfixFiles: Object.keys(composite.files).length
  };
}

function effectiveEnvironment(fileEnv, pm2Env) {
  const env = { ...fileEnv };
  for (const [key, value] of Object.entries(pm2Env || {})) {
    if (/^[A-Z][A-Z0-9_]*$/.test(key) &&
        ['string', 'number', 'boolean'].includes(typeof value)) env[key] = value;
  }
  return env;
}

function assertArrivalConfiguration(role, fileEnv, pm2Env) {
  if (!['current', 'candidate', 'rollback'].includes(role)) fail('Unknown release role');
  const env = role === 'current' ? effectiveEnvironment(fileEnv, pm2Env) : fileEnv;
  const errors = apiArrivalErrors(env);
  if (errors.length) fail(`Arrival API configuration refused for ${role}: ${errors.join(' ')}`);
}

function productionStartEnvironment(item, role, plan) {
  assertArrivalConfiguration(role, item.fileEnv);
  const env = { ...item.fileEnv, PORT: '5000', API_HOST: '0.0.0.0', NODE_ENV: 'production', APP_RELEASE: item.sha };
  for (const flag of DISABLED_API_FLAGS) env[flag] = '0';
  env.REBOOK_ENABLED = rebookGateForStart(role, plan);
  return env;
}

function assertReleaseArrivalSources(root, attestation = null) {
  const present = [];
  const missingOnDisk = [];
  for (const file of require('./arrivalEmailGuard.cjs').CRITICAL_RELEASE_FILES) {
    if (fs.existsSync(path.join(root, file))) present.push(file);
    else missingOnDisk.push(file);
  }
  const missing = [...new Set([...missingOnDisk, ...missingCriticalFiles(present)])];
  if (missing.length) fail(`Critical release files missing: ${missing.join(', ')}`);
  // Only the historical composite whose ecosystem defaults were parked is
  // exempted from the production-default check; every other attested release
  // (e.g. cb1b11e3-arrival-hotfix) must still pass the committed defaults.
  const composite = attestation != null ? COMPOSITES[attestation] : null;
  if (composite && composite.parkedEcosystemDefaults) return;
  const ecosystemPath = path.join(root, 'ecosystem.config.cjs');
  delete require.cache[require.resolve(ecosystemPath)];
  const errors = committedProductionErrors(require(ecosystemPath));
  if (errors.length) fail(`Arrival production defaults refused: ${errors.join(' ')}`);
}

function verifyOwnershipRelease(root) {
  const booking = fs.readFileSync(path.join(root, 'server/models/Booking.js'), 'utf8');
  const service = fs.readFileSync(path.join(root, 'server/services/stayChange/rebookStayChangeService.js'), 'utf8');
  const ownershipStart = service.indexOf('async function assertSourceOperationOwnership(sc) {');
  const ownershipEnd = service.indexOf('\nasync function ', ownershipStart + 1);
  const ownership = ownershipStart >= 0
    ? service.slice(ownershipStart, ownershipEnd < 0 ? undefined : ownershipEnd)
    : '';
  if (!/rebookSourceOwnerId\s*:/.test(booking) ||
      !ownership.includes('async function assertSourceOperationOwnership(sc)') ||
      !service.includes('await assertSourceOperationOwnership(sc);') ||
      !/const acquired = await Booking\.updateOne\(\s*\{\s*_id:\s*sc\.bookingId,\s*rebookSourceOwnerId:\s*null,/.test(ownership) ||
      !ownership.includes('if (!(acquired.matchedCount ?? acquired.n))') ||
      !ownership.includes('Another REBOOK acquired the source') ||
      !ownership.includes('$set: { rebookSourceOwnerId: sc._id }') ||
      !service.includes('assertRebookEnabled();')) {
    fail('REBOOK ownership CAS protocol is not present in candidate');
  }
}

/**
 * Keep mode runs Reassign on the candidate and on a restored rollback, so both
 * must carry the cross-type settlement rules (PR #119), not only the ownership
 * fence: an older release would mishandle paid upgrades and outstanding differences.
 */
function verifyRebookSettlementRelease(root) {
  const service = fs.readFileSync(path.join(root, 'server/services/stayChange/rebookStayChangeService.js'), 'utf8');
  if (!service.includes('function resolveRebookSettlement(') ||
      !service.includes('REASSIGNMENT_DIFFERENCE_OUTSTANDING') ||
      !service.includes('OPTIONAL_FINGERPRINT_KEYS')) {
    fail('REBOOK settlement rules are not present in release');
  }
}

function effectiveMongoUri(root, env) {
  const configuredUri = env.MONGODB_URI || env.MONGO_URI;
  if (configuredUri) return configuredUri;
  return require(path.join(root, 'server/config/dbDefaults')).DEFAULT_MONGO_URI;
}

async function countRebookOwnershipState(root, env) {
  const uri = effectiveMongoUri(root, env);
  const mongoose = require(path.join(root, 'server/node_modules/mongoose'));
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 10_000 });
  try {
    return await readRebookOwnershipCounts(mongoose.connection);
  } finally {
    await mongoose.disconnect();
  }
}

function readUtf8Tail(filePath, maxBytes = 262144) {
  const stat = fs.statSync(filePath);
  const start = Math.max(0, stat.size - maxBytes);
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(stat.size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    return buf.toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

function attachArrivalRuntimeEvidence(apps, evidence = {}) {
  const arrival = apps.filter(isWorker).find(app =>
    /arrival-automation-worker|runArrivalAutomationWorker/i.test(workerIdentity(app)));
  if (!arrival) return null;
  arrival.arrivalHealth = observeArrivalRuntimeHealth(evidence);
  return arrival.arrivalHealth;
}

async function countArrivalQueueState(root, env) {
  const uri = effectiveMongoUri(root, env);
  const mongoose = require(path.join(root, 'server/node_modules/mongoose'));
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 10_000 });
  try {
    return await readArrivalQueueCounts(mongoose.connection);
  } finally {
    await mongoose.disconnect();
  }
}

async function loadArrivalRuntimeEvidence(apps, root, env) {
  const arrival = apps.filter(isWorker).find(app =>
    /arrival-automation-worker|runArrivalAutomationWorker/i.test(workerIdentity(app)));
  if (!arrival) return null;
  const logPath = arrival.pm2_env?.pm_out_log_path;
  let logText = '';
  if (logPath && fs.existsSync(logPath)) {
    try {
      logText = readUtf8Tail(logPath);
    } catch {
      logText = '';
    }
  }
  let counts;
  try {
    counts = await countArrivalQueueState(root, env);
  } catch {
    counts = undefined;
  }
  return attachArrivalRuntimeEvidence(apps, { logText, counts, now: Date.now() });
}

/**
 * Read-only detail of REBOOK history, used only when the plan explicitly lists
 * owner-reconciled StayChanges (reconciledRebookStayChangeIds).
 */
async function readRebookHistory(connection) {
  const stayChanges = await connection.collection('staychanges')
    .find({ kind: 'rebook' }, { projection: { _id: 1, status: 1, bookingId: 1, targetBookingId: 1 } }).toArray();
  const fencedSources = await connection.collection('bookings')
    .find({ rebookSourceOwnerId: { $exists: true, $ne: null } }, { projection: {
      _id: 1, status: 1, rebookSourceOwnerId: 1,
      'cancellationSettlement.outcome': 1, 'cancellationSettlement.replacementBookingId': 1
    } }).toArray();
  const targetIds = stayChanges.map(sc => sc.targetBookingId).filter(Boolean);
  const replacements = targetIds.length
    ? await connection.collection('bookings')
      .find({ _id: { $in: targetIds } }, { projection: { _id: 1, status: 1, settledByStayChangeId: 1 } }).toArray()
    : [];
  const settledReplacementCount = stayChanges.length
    ? await connection.collection('bookings').countDocuments({ settledByStayChangeId: { $in: stayChanges.map(sc => sc._id) } })
    : 0;
  const openReviewItems = await connection.collection('manualreviewitems').countDocuments({
    category: 'stay_change_rebook_reconciliation', status: { $ne: 'resolved' }
  });
  return { stayChanges, fencedSources, replacements, settledReplacementCount, openReviewItems };
}

async function loadRebookHistory(root, env) {
  const uri = effectiveMongoUri(root, env);
  const mongoose = require(path.join(root, 'server/node_modules/mongoose'));
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 10_000 });
  try {
    return await readRebookHistory(mongoose.connection);
  } finally {
    await mongoose.disconnect();
  }
}

function validateReconciledRebookPlan(plan) {
  const ids = plan.reconciledRebookStayChangeIds;
  if (ids === undefined) return;
  if (plan.enableRebookOnCutover !== true) {
    fail('reconciledRebookStayChangeIds is only valid with enableRebookOnCutover');
  }
  if (!Array.isArray(ids) || ids.length === 0 || ids.some(id => !/^[a-f0-9]{24}$/.test(String(id))) ||
      new Set(ids).size !== ids.length) {
    fail('reconciledRebookStayChangeIds must be a non-empty list of unique StayChange ObjectIds');
  }
}

/**
 * Exactly the owner-reconciled REBOOK operations may exist, each completed and
 * consistently fenced/linked; no other fence and no open REBOOK review item.
 */
function assertRebookHistoryReconciled(plan, history) {
  const listed = new Set(plan.reconciledRebookStayChangeIds.map(String));
  const actual = history.stayChanges.map(sc => String(sc._id));
  if (actual.length !== listed.size || actual.some(id => !listed.has(id))) {
    fail('REBOOK history does not match the reconciled list exactly');
  }
  if (history.openReviewItems !== 0) fail('Open REBOOK review items require reconciliation');
  if (history.fencedSources.length !== history.stayChanges.length) {
    fail('Unexpected REBOOK source fences');
  }
  // Exactly one replacement per operation (mirrors the service's duplicate_replacement check).
  if (history.settledReplacementCount !== history.stayChanges.length) {
    fail('Unexpected or duplicate REBOOK replacement bookings');
  }
  for (const sc of history.stayChanges) {
    const source = history.fencedSources.find(b => String(b._id) === String(sc.bookingId));
    const target = history.replacements.find(b => String(b._id) === String(sc.targetBookingId));
    if (sc.status !== 'completed' || !source || !target ||
        String(source.rebookSourceOwnerId) !== String(sc._id) ||
        source.status !== 'cancelled' ||
        source.cancellationSettlement?.outcome !== 'rebooked_or_moved' ||
        String(source.cancellationSettlement?.replacementBookingId) !== String(sc.targetBookingId) ||
        String(target.settledByStayChangeId) !== String(sc._id)) {
      fail(`Reconciled REBOOK ${String(sc._id)} is not completed and consistently linked`);
    }
  }
}

async function readRebookOwnershipCounts(connection) {
  const [rebookChanges, sourceOwners] = await Promise.all([
    connection.collection('staychanges').countDocuments({ kind: 'rebook' }),
    connection.collection('bookings').countDocuments({
      rebookSourceOwnerId: { $exists: true, $ne: null }
    })
  ]);
  return { rebookChanges, sourceOwners };
}

function assertRebookEnablementReady(plan, prepared, counts, history = null) {
  if (plan.enableRebookOnCutover !== true) return;
  const { current, candidate, rollback } = prepared;
  if (current.sha !== candidate.sha || current.root !== candidate.root) {
    fail('REBOOK enablement may only restart the same ownership release');
  }
  if (current.app.pm2_env.REBOOK_ENABLED !== 'false' ||
      candidate.env.REBOOK_ENABLED !== 'false' ||
      rollback.env.REBOOK_ENABLED !== 'false') {
    fail('Current, candidate and rollback must all be explicitly gate-disabled before enablement');
  }
  verifyOwnershipRelease(candidate.root);
  if (plan.reconciledRebookStayChangeIds && counts.rebookChanges === 0 && counts.sourceOwners === 0) {
    fail('reconciledRebookStayChangeIds lists operations that do not exist; remove the stale list');
  }
  if (counts.rebookChanges !== 0 || counts.sourceOwners !== 0) {
    if (!plan.reconciledRebookStayChangeIds || !history) {
      fail('Historical REBOOK ownership state requires manual reconciliation before enablement');
    }
    assertRebookHistoryReconciled(plan, history);
  }
}

/**
 * REBOOK gate modes (exactly one may be set; all are booleans):
 *   enableRebookOnCutover - first enablement (same release, zero REBOOK history).
 *   keepRebookEnabled     - carry an already-enabled gate onto a new release.
 *   disableRebook         - explicitly turn the gate off.
 * With none set the candidate starts disabled, which is only allowed when the
 * current API is not enabled (see assertRebookGatePlan). Rollback starts
 * disabled, except in keep mode: there both candidate and rollback releases must
 * carry the ownership protocol, so a failed cutover restores the previous,
 * enabled state instead of permanently closing the gate.
 */
const REBOOK_GATE_MODES = Object.freeze(['enableRebookOnCutover', 'keepRebookEnabled', 'disableRebook']);

function validateRebookGatePlan(plan) {
  for (const key of REBOOK_GATE_MODES) {
    if (plan[key] !== undefined && typeof plan[key] !== 'boolean') fail(`${key} must be a boolean`);
  }
  if (REBOOK_GATE_MODES.filter(key => plan[key] === true).length > 1) {
    fail(`Only one of ${REBOOK_GATE_MODES.join(', ')} may be set`);
  }
}

/**
 * Preflight for every cutover. Never silently turns an enabled gate off, and
 * only keeps it on when the current API is enabled and the candidate carries the
 * REBOOK ownership protocol.
 */
function assertRebookGatePlan(plan, prepared) {
  validateRebookGatePlan(plan);
  // Effective value: the server also reads REBOOK_ENABLED from .env.
  const currentEnabled = String((prepared.current.env || prepared.current.app.pm2_env).REBOOK_ENABLED) === 'true';
  if (plan.keepRebookEnabled === true) {
    if (!currentEnabled) fail('keepRebookEnabled requires the current API to run with REBOOK_ENABLED=true');
    if (prepared.candidate.env.REBOOK_ENABLED !== 'false' || prepared.rollback.env.REBOOK_ENABLED !== 'false') {
      fail('Candidate and rollback probes must be gate-disabled');
    }
    for (const role of ['candidate', 'rollback']) {
      verifyOwnershipRelease(prepared[role].root);
      verifyRebookSettlementRelease(prepared[role].root);
    }
    return;
  }
  if (currentEnabled && plan.disableRebook !== true) {
    fail('REBOOK is enabled on the current API; the plan must set keepRebookEnabled or disableRebook');
  }
}

function rebookGateForStart(role, plan) {
  if (plan.keepRebookEnabled === true) return ['candidate', 'rollback'].includes(role) ? 'true' : 'false';
  return role === 'candidate' && plan.enableRebookOnCutover === true ? 'true' : 'false';
}

function validateTopology({ apps, currentId, candidateId, rollbackId, listeners, environments, currentAttestation }) {
  const selected = [currentId, candidateId, rollbackId];
  if (new Set(selected).size !== 3 || selected.some(id => !Number.isInteger(id) || id < 0)) {
    fail('Three distinct numeric API IDs are required');
  }
  const apis = apps.filter(isApi);
  if (apis.length !== 3 || apis.some(app => !selected.includes(app.pm2_env.pm_id))) {
    fail('Unexpected or duplicate API process');
  }
  const workers = assertWorkerTopology(apps);
  for (const [id, port] of [[currentId, 5000], [candidateId, 5001], [rollbackId, 5002]]) {
    const app = apis.find(item => item.pm2_env.pm_id === id);
    const env = environments[id];
    if (app?.pm2_env.status !== 'online' || Number(env?.PORT) !== port ||
        env?.NODE_ENV !== 'production') fail('API status, port or environment mismatch');
    const bound = listeners[port];
    if (bound?.length !== 1 || bound[0].pid !== app.pid) fail('Conflicting or unverifiable listener');
    if (port !== 5000 && (env.API_HOST !== '127.0.0.1' || bound[0].host !== '127.0.0.1')) {
      fail('Candidate/rollback probe must be loopback-only');
    }
    // Probes and new production APIs force every flag off. The running API may inherit
    // dedicated-worker flags from the shared .env; verifyFiles proves its entrypoint never starts them.
    for (const flag of port === 5000 ? API_RUNTIME_FLAGS : DISABLED_API_FLAGS) {
      if (!['0', 'false'].includes(String(env[flag] ?? '0').toLowerCase())) fail(`API worker enabled: ${flag}`);
    }
    if (port === 5000) {
      const arrivalErrors = apiArrivalErrors(env);
      if (arrivalErrors.length) fail(arrivalErrors.join(' '));
    }
    const attestedComposite = currentAttestation != null ? COMPOSITES[currentAttestation] : null;
    const attestedLegacyName = Boolean(attestedComposite?.legacyName) && app.name === attestedComposite.legacyName;
    if (port === 5000 && !/^driftdwells-production-[a-f0-9]+$/.test(app.name) && !attestedLegacyName) {
      fail('Production API name is not unique');
    }
  }
  return workers;
}

async function cutover(io, context) {
  // Only numeric IDs are ever stopped/deleted; a new process is started from an
  // exact one-app configuration. Never restart a shared name or all processes.
  const { currentId, candidateId, rollbackId } = context;
  let newId = null;
  let oldStopped = false;
  let verified = false;
  try {
    await io.preflight();
    await io.checkpoint();
    await io.stop(candidateId);
    await io.stop(rollbackId);
    oldStopped = true;
    await io.stop(currentId);
    newId = await io.start('candidate');
    await io.verify(newId, 'candidate');
    await io.monitor(newId);
    await io.checkWorkers();
    verified = true;
    for (const id of [currentId, candidateId, rollbackId]) await io.remove(id);
    if (!context.deferSave) await io.save();
    return { productionId: newId, rolledBack: false, pm2Saved: !context.deferSave };
  } catch (err) {
    if (verified) {
      err.message = 'Production verified; PM2 finalization failed; live API left running. ' + err.message;
      throw err;
    }
    if (newId !== null) await io.stop(newId);
    if (oldStopped && !(await io.currentHealthy())) {
      const restoredId = await io.start('rollback');
      await io.verify(restoredId, 'rollback');
      await io.checkWorkers();
      for (const id of [currentId, candidateId, rollbackId, newId].filter(id => id !== null)) {
        await io.remove(id);
      }
      // Never persist stopped conflicting APIs that could reappear on reboot.
      await io.save();
      err.message = 'Cutover failed; verified rollback restored. ' + err.message;
    }
    throw err;
  }
}

function listeners(port) {
  const lines = execFileSync('ss', ['-H', '-ltnp', `sport = :${port}`], { encoding: 'utf8' }).trim();
  if (!lines) return [];
  return lines.split('\n').map(line => {
    const match = line.match(/pid=(\d+)/g) || [];
    if (match.length !== 1) fail('Listener PID not visible or shared');
    return { pid: Number(match[0].slice(4)), host: line.split(/\s+/)[3].replace(/:\d+$/, '') };
  });
}

async function releasePaymentContract(root) {
  let contract;
  try {
    contract = await import(pathToFileURL(path.join(root, 'shared/payments/productionPaymentContract.js')).href);
  } catch {
    fail('Release payment contract module could not be loaded');
  }
  const version = contract.PRODUCTION_PAYMENT_CONTRACT_VERSION;
  if (typeof version !== 'string' || !/^checkout-payment-v2-[a-z0-9-]+$/.test(version)) {
    fail('Release payment contract version is missing or malformed');
  }
  return version;
}

async function checkHttp(port, token, expectedSha = null, expectedContract = 'checkout-payment-v2-recovery-2') {
  if (!token) fail('Existing authorized Ops token required');
  const checkIn = new Date(Date.now() + 60 * 86400_000).toISOString().slice(0, 10);
  const checkOut = new Date(Date.now() + 62 * 86400_000).toISOString().slice(0, 10);
  const urls = [
    ['/api/health', body => body.status === 'OK' && body.database === 'connected'],
    ['/api/bookings/config', body => body.success === true],
    ['/api/bookings/checkout-capabilities', body =>
      body.success === true && body.contractVersion === 2 &&
      body.paymentContractVersion === expectedContract &&
      body.checkoutSessionV2 === true &&
      body.finalizeIntentPersist === true &&
      body.finalizeIntentRequiredForPi === true &&
      (!expectedSha || body.applicationRelease === expectedSha)],
    [`/api/availability?checkIn=${checkIn}&checkOut=${checkOut}&adults=2&children=0`,
      body => body.success === true && Array.isArray(body.data?.cabins)],
    ['/api/ops/session', body => body.success === true && body.data?.authenticated === true],
    ['/api/ops/readiness/summary', body => body.success === true && Boolean(body.data?.readinessByModule)]
  ];
  for (const [url, valid] of urls) {
    const response = await fetch(`http://127.0.0.1:${port}${url}`, {
      headers: { connection: 'close', ...(url.startsWith('/api/ops/') ? { authorization: `Bearer ${token}` } : {}) },
      signal: AbortSignal.timeout(10_000)
    });
    if (!response.ok || !valid(await response.json())) fail(`Read-only endpoint gate failed: ${url.split('?')[0]}`);
  }
}

async function startProbe(plan, role) {
  if (!['candidate', 'rollback'].includes(role)) fail('Probe role must be candidate or rollback');
  const item = plan[role];
  const root = fs.realpathSync(item.root);
  if (!root.startsWith('/home/illoc/releases/')) fail('Probe must use an isolated release');
  linkSharedUploads([root]);
  verifyRelease(root, item, role);
  assertReleaseArrivalSources(root);
  const apps = getApps();
  const allowed = [plan.current.id, plan.candidate.id, plan.rollback.id].filter(Number.isInteger);
  if (apps.filter(isApi).some(app => !allowed.includes(app.pm2_env.pm_id))) fail('Unexpected API before probe launch');
  const current = apps.find(app => app.pm2_env.pm_id === plan.current.id);
  const live = listeners(5000);
  if (!current || current.pm2_env.status !== 'online' || live.length !== 1 || live[0].pid !== current.pid) {
    fail('Production listener baseline is unsafe');
  }
  const currentRoot = fs.realpathSync(plan.current.root);
  if (!currentRoot.startsWith('/home/illoc/releases/')) fail('Current API must use an isolated release');
  if (current.pm2_env.pm_cwd !== path.join(currentRoot, 'server') ||
      current.pm2_env.pm_exec_path !== path.join(currentRoot, 'server/server.js') ||
      fs.realpathSync(`/proc/${current.pid}/cwd`) !== path.join(currentRoot, 'server')) {
    fail('Current API release cwd/script mismatch');
  }
  const currentAttestation = verifyRelease(currentRoot, plan.current, 'current');
  assertReleaseArrivalSources(currentRoot, currentAttestation);
  const currentDotenv = require(path.join(currentRoot, 'server/node_modules/dotenv'));
  const currentFileEnv = currentDotenv.parse(fs.readFileSync(path.join(currentRoot, 'server/.env')));
  const currentEnv = effectiveEnvironment(currentFileEnv, current.pm2_env);
  assertArrivalConfiguration('current', currentFileEnv, current.pm2_env);
  await loadArrivalRuntimeEvidence(apps, currentRoot, currentEnv);
  assertWorkerTopology(apps);
  const port = role === 'candidate' ? 5001 : 5002;
  if (listeners(port).length) fail('Probe port already in use');
  if (!process.env.OPS_VERIFY_TOKEN) fail('Existing authorized Ops token required');
  // This regression exercises mocked startup and legacy records only; it must
  // pass against the exact artifact before any API process is launched.
  execFileSync(process.execPath, ['--test', 'server/scripts/apiStartupNoIndexDdl.test.cjs'], {
    cwd: root, timeout: 30_000, stdio: 'pipe',
    env: { ...process.env, MONGODB_URI: 'mongodb://127.0.0.1:1/no_connection_expected', MONGO_URI: 'mongodb://127.0.0.1:1/no_connection_expected' }
  });
  const dotenv = require(path.join(root, 'server/node_modules/dotenv'));
  const env = dotenv.parse(fs.readFileSync(path.join(root, 'server/.env')));
  assertArrivalConfiguration(role, env);
  env.PORT = String(port);
  env.API_HOST = '127.0.0.1';
  env.NODE_ENV = 'production';
  env.APP_RELEASE = item.sha;
  for (const flag of DISABLED_API_FLAGS) env[flag] = '0';
  // The probe is a read-only HTTP check. Keep it from scheduling or sending
  // even when the release .env correctly enables guest arrival on the API.
  env.ARRIVAL_EMAIL_V2 = '0';
  env.ARRIVAL_AUTOMATION_V2 = '0';
  env.REBOOK_ENABLED = 'false';
  const name = `driftdwells-${role}-${item.sha.slice(0, 12)}${Date.now().toString(16)}`;
  const dir = `/home/illoc/.pm2/probe-${role}-${Date.now()}`;
  fs.mkdirSync(dir, { mode: 0o700 });
  const config = path.join(dir, 'probe.config.json');
  fs.writeFileSync(config, JSON.stringify({ apps: [{
    name, script: path.join(root, 'server/server.js'), cwd: path.join(root, 'server'),
    env, instances: 1, exec_mode: 'fork', autorestart: true, kill_timeout: 30000
  }] }), { mode: 0o600 });
  let id = null;
  try {
    const launched = spawnSync('pm2', ['start', config, '--only', name], { encoding: 'utf8' });
    const found = getApps().filter(app => app.name === name);
    if (found.length === 1) id = found[0].pm2_env.pm_id;
    if (launched.status !== 0 || id === null) fail('Probe launch failed');
    for (let retry = 0; retry < 20; retry++) {
      if (listeners(port).length) break;
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
    const probe = getApps().find(app => app.pm2_env.pm_id === id);
    const bound = listeners(port);
    if (probe.pm2_env.restart_time !== 0 || bound.length !== 1 ||
        bound[0].pid !== probe.pid || bound[0].host !== '127.0.0.1') fail('Probe identity gate failed');
    await checkHttp(port, process.env.OPS_VERIFY_TOKEN, item.sha, await releasePaymentContract(root));
    const after = getApps();
    if (apps.some(app => {
      const now = after.find(value => value.pm2_env.pm_id === app.pm2_env.pm_id);
      return !now || now.pid !== app.pid || now.pm2_env.restart_time !== app.pm2_env.restart_time;
    })) fail('Existing processes changed while probing');
    return { role, id, sha: item.sha, port, cwd: probe.pm2_env.pm_cwd,
      currentProvenance: currentProvenance({ ...plan.current, attestation: currentAttestation }) };
  } catch (err) {
    if (id !== null) {
      pm2(['stop', String(id)]);
      pm2(['delete', String(id)]);
    }
    throw err;
  }
}

// Read-only compatibility check for a reverse-plan release before the forward
// cutover. The probe itself still runs all runtime/HTTP gates after promotion;
// this does not substitute for either the probe or the three-process preflight.
async function verifyPlannedRelease(item, role, { releasesRoot = '/home/illoc/releases' } = {}) {
  if (!['candidate', 'rollback'].includes(role)) fail('Unknown guarded release role');
  const root = fs.realpathSync(item.root);
  if (!root.startsWith(`${fs.realpathSync(releasesRoot)}${path.sep}`)) fail('Release is outside isolated releases');
  const attestation = verifyRelease(root, item, role);
  assertReleaseArrivalSources(root, attestation);
  const dotenv = require(path.join(root, 'server/node_modules/dotenv'));
  const env = dotenv.parse(fs.readFileSync(path.join(root, 'server/.env')));
  assertArrivalConfiguration(role, env);
  execFileSync(process.execPath, ['--test', 'server/scripts/apiStartupNoIndexDdl.test.cjs'], {
    cwd: root, timeout: 30_000, stdio: 'pipe',
    env: { ...process.env, MONGODB_URI: 'mongodb://127.0.0.1:1/no_connection_expected', MONGO_URI: 'mongodb://127.0.0.1:1/no_connection_expected' }
  });
  return { role, sha: item.sha, root, paymentContractVersion: await releasePaymentContract(root),
    attestation: attestation || null };
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length !== 1 && !(args.length === 2 && ['--cutover', '--candidate', '--rollback', '--verify-candidate', '--verify-rollback'].includes(args[1]))) {
    fail('Usage: deploy-api-guarded.cjs <protected-plan.json> [--candidate|--rollback|--cutover|--verify-candidate|--verify-rollback]');
  }
  const planPath = path.resolve(args[0]);
  if (fs.statSync(planPath).mode & 0o077) fail('Deployment plan must be private (0600)');
  const plan = JSON.parse(fs.readFileSync(planPath, 'utf8'));
  validateRebookGatePlan(plan);
  validateReconciledRebookPlan(plan);
  if (plan.deferSave !== undefined && typeof plan.deferSave !== 'boolean') {
    fail('deferSave must be a boolean');
  }
  if (['--verify-candidate', '--verify-rollback'].includes(args[1])) {
    const role = args[1].slice('--verify-'.length);
    console.log(JSON.stringify({ status: 'release_verified', ...await verifyPlannedRelease(plan[role], role) }));
    return;
  }
  if (['--candidate', '--rollback'].includes(args[1])) {
    console.log(JSON.stringify({ status: 'probe_verified', ...await startProbe(plan, args[1].slice(2)) }));
    return;
  }
  const context = {
    currentId: plan.current.id, candidateId: plan.candidate.id, rollbackId: plan.rollback.id,
    deferSave: plan.deferSave === true
  };
  const releaseRoots = ['current', 'candidate', 'rollback'].map(role => {
    const root = fs.realpathSync(plan[role].root);
    if (!root.startsWith('/home/illoc/releases/')) fail('Release is outside isolated releases');
    return root;
  });
  linkSharedUploads(releaseRoots);
  const initialApps = getApps();
  const prepared = {};
  for (const role of ['current', 'candidate', 'rollback']) {
    const item = plan[role];
    const root = fs.realpathSync(item.root);
    if (!root.startsWith('/home/illoc/releases/')) fail('Release is outside isolated releases');
    const attestation = verifyRelease(root, item, role);
    assertReleaseArrivalSources(root, attestation);
    const app = initialApps.find(value => value.pm2_env.pm_id === item.id);
    if (!app || app.pm2_env.pm_cwd !== path.join(root, 'server') ||
        app.pm2_env.pm_exec_path !== path.join(root, 'server/server.js') ||
        fs.realpathSync(`/proc/${app.pid}/cwd`) !== path.join(root, 'server')) fail('Release cwd/script mismatch');
    const dotenv = require(path.join(root, 'server/node_modules/dotenv'));
    const fileEnv = dotenv.parse(fs.readFileSync(path.join(root, 'server/.env')));
    const env = effectiveEnvironment(fileEnv, app.pm2_env);
    assertArrivalConfiguration(role, fileEnv, app.pm2_env);
    prepared[role] = { root, app, env, fileEnv, sha: item.sha, attestation };
  }
  let baseline;
  const preflight = async () => {
    for (const role of ['current', 'candidate', 'rollback']) {
      const attestation = verifyRelease(prepared[role].root, plan[role], role);
      assertReleaseArrivalSources(prepared[role].root, attestation);
    }
    assertRebookGatePlan(plan, prepared);
    if (plan.enableRebookOnCutover) {
      const counts = await countRebookOwnershipState(prepared.candidate.root, prepared.candidate.env);
      const history = plan.reconciledRebookStayChangeIds
        ? await loadRebookHistory(prepared.candidate.root, prepared.candidate.env)
        : null;
      assertRebookEnablementReady(plan, prepared, counts, history);
    }
    const environments = Object.fromEntries(Object.values(prepared).map(item => [item.app.pm2_env.pm_id, item.env]));
    const apps = getApps();
    await loadArrivalRuntimeEvidence(apps, prepared.current.root, prepared.current.env);
    baseline = validateTopology({
      ...context, apps, environments,
      currentAttestation: prepared.current.attestation,
      listeners: Object.fromEntries([5000, 5001, 5002].map(port => [port, listeners(port)]))
    });
    for (const [port, role] of [[5000, 'current'], [5001, 'candidate'], [5002, 'rollback']]) {
      await checkHttp(port, process.env.OPS_VERIFY_TOKEN, null, await releasePaymentContract(prepared[role].root));
    }
  };
  await preflight();
  if (!args.includes('--cutover')) {
    console.log(JSON.stringify({ status: 'preflight_passed', dryRun: true, ...context, candidateSha: plan.candidate.sha,
      currentProvenance: currentProvenance(prepared.current) }));
    return;
  }
  const checkpoint = `/home/illoc/.pm2/deploy-${Date.now()}`;
  const checkWorkers = async () => {
    const apps = getApps();
    const workers = apps.filter(isWorker).map(app => ({
      id: app.pm2_env.pm_id, pid: app.pid, restarts: app.pm2_env.restart_time
    }));
    if (JSON.stringify(workers) !== JSON.stringify(baseline)) fail('Worker preservation gate failed');
  };
  const io = {
    preflight,
    checkpoint: async () => {
      fs.mkdirSync(checkpoint, { mode: 0o700 });
      fs.writeFileSync(path.join(checkpoint, 'pm2-before.json'), JSON.stringify(getApps()), { mode: 0o600 });
      fs.copyFileSync(planPath, path.join(checkpoint, 'plan.json'));
      fs.chmodSync(path.join(checkpoint, 'plan.json'), 0o600);
      for (const role of ['current', 'candidate', 'rollback']) {
        fs.copyFileSync(path.join(prepared[role].root, 'server/.env'), path.join(checkpoint, `${role}.env`));
        fs.chmodSync(path.join(checkpoint, `${role}.env`), 0o600);
      }
    },
    stop: async id => { pm2(['stop', String(id)]); },
    remove: async id => { pm2(['delete', String(id)]); },
    start: async role => {
      const item = prepared[role];
      if (listeners(5000).length) fail('Production port is not free before API start');
      const name = `driftdwells-production-${item.sha.slice(0, 12)}${Date.now().toString(16)}`;
      if (getApps().some(app => app.name === name)) fail('Production name already exists');
      const env = productionStartEnvironment(item, role, plan);
      const config = path.join(checkpoint, `${role}.config.json`);
      fs.writeFileSync(config, JSON.stringify({ apps: [{
        name, script: path.join(item.root, 'server/server.js'), cwd: path.join(item.root, 'server'),
        env, instances: 1, exec_mode: 'fork', autorestart: true, kill_timeout: 30000
      }] }), { mode: 0o600 });
      const start = spawnSync('pm2', ['start', config, '--only', name], { encoding: 'utf8' });
      const created = getApps().filter(app => app.name === name);
      if (start.status !== 0) {
        for (const app of created) pm2(['stop', String(app.pm2_env.pm_id)]);
        fail('PM2 start failed; any newly created process was stopped');
      }
      if (created.length !== 1) fail('New API process identity is ambiguous');
      return created[0].pm2_env.pm_id;
    },
    verify: async (id, role) => {
      for (let retry = 0; retry < 20; retry++) {
        if (listeners(5000).length) break;
        await new Promise(resolve => setTimeout(resolve, 1000));
      }
      const app = getApps().find(item => item.pm2_env.pm_id === id);
      const bound = listeners(5000);
      if (!app || app.pm2_env.status !== 'online' || app.pm2_env.restart_time !== 0 ||
          bound.length !== 1 || bound[0].pid !== app.pid ||
          fs.realpathSync(`/proc/${app.pid}/cwd`) !== path.join(prepared[role].root, 'server') ||
          app.pm2_env.APP_RELEASE !== prepared[role].sha) fail('Post-cutover identity/listener gate failed');
      const expectedGate = rebookGateForStart(role, plan);
      if (app.pm2_env.REBOOK_ENABLED !== expectedGate) {
        fail('Post-cutover REBOOK gate state mismatch');
      }
      if (fs.statSync(app.pm2_env.pm_err_log_path).size > 1024 * 1024) fail('New API error log exceeded 1 MiB');
      const errorLog = fs.readFileSync(app.pm2_env.pm_err_log_path, 'utf8');
      if (/EADDRINUSE|uncaughtException|unhandledRejection|MongoServerError|FATAL/i.test(errorLog)) {
        fail('New API has a critical startup/runtime error');
      }
      await checkHttp(5000, process.env.OPS_VERIFY_TOKEN, prepared[role].sha, await releasePaymentContract(prepared[role].root));
    },
    monitor: async id => {
      for (let i = 0; i < 12; i++) {
        await new Promise(resolve => setTimeout(resolve, 10_000));
        await io.verify(id, 'candidate');
      }
    },
    checkWorkers,
    currentHealthy: async () => {
      const current = getApps().find(app => app.pm2_env.pm_id === context.currentId);
      const bound = listeners(5000);
      if (!current || current.pm2_env.status !== 'online' || bound.length !== 1 || bound[0].pid !== current.pid) return false;
      try {
        await checkHttp(5000, process.env.OPS_VERIFY_TOKEN, null, await releasePaymentContract(prepared.current.root));
        return true;
      } catch {
        return false;
      }
    },
    save: async () => {
      pm2(['save']);
      fs.chmodSync('/home/illoc/.pm2/dump.pm2', 0o600);
    }
  };
  const result = await cutover(io, context);
  console.log(JSON.stringify({ status: 'verified', ...result, sha: plan.candidate.sha, checkpoint,
    currentProvenance: currentProvenance(prepared.current) }));
}

if (require.main === module) {
  main().catch(err => {
    console.error(JSON.stringify({ status: 'blocked', reason: err.message }));
    process.exitCode = 1;
  });
}
module.exports = {
  API_RUNTIME_FLAGS,
  DEDICATED_WORKER_FLAGS,
  DISABLED_API_FLAGS,
  REQUIRED_WORKER_ROLES,
  assertWorkerTopology,
  attachArrivalRuntimeEvidence,
  loadArrivalRuntimeEvidence,
  verifyFiles,
  compositeManifest,
  verifyRelease,
  effectiveEnvironment,
  assertArrivalConfiguration,
  productionStartEnvironment,
  verifyOwnershipRelease,
  verifyRebookSettlementRelease,
  countRebookOwnershipState,
  effectiveMongoUri,
  readRebookOwnershipCounts,
  readRebookHistory,
  validateReconciledRebookPlan,
  assertRebookHistoryReconciled,
  assertRebookEnablementReady,
  assertRebookGatePlan,
  validateRebookGatePlan,
  rebookGateForStart,
  validateTopology,
  cutover,
  checkHttp,
  releasePaymentContract,
  verifyPlannedRelease,
  linkSharedUploads,
  SHARED_UPLOADS
};
