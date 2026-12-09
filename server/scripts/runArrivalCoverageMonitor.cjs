#!/usr/bin/env node
/* eslint-disable no-console */
'use strict';

/**
 * Continuous arrival-coverage monitor.
 *
 * Every tick:
 *   1. scan authoritative reservations vs scheduler/dispatcher state,
 *   2. open/resolve idempotent Ops review items + Ops push for real gaps,
 *   3. when repair is explicitly enabled, complete durable pending handoffs and
 *      schedule only missing/stale-revision/wrong-time rows.
 *
 * It never sends SMTP, never touches overdue/failed/ambiguous rows and never
 * changes a reservation.
 *
 * Env:
 *   ARRIVAL_COVERAGE_MONITOR_INTERVAL_MS   default 300000
 *   ARRIVAL_COVERAGE_ALERTS_ENABLED        default 1
 *   ARRIVAL_COVERAGE_REPAIR_ENABLED        default 0
 */

const { loadServerEnv } = require('../config/loadServerEnv');

loadServerEnv();

const mongoose = require('mongoose');
const { DEFAULT_MONGO_URI } = require('../config/dbDefaults');
const {
  scanArrivalCoverageIncludingGroups,
  repairMissingArrivalSchedules,
  repairMissingGroupArrivalHandoffs,
  repairPendingArrivalHandoffs
} = require('../services/messaging/arrival/arrivalCoverageService');
const {
  syncArrivalCoverageAlerts
} = require('../services/messaging/arrival/arrivalCoverageAlertService');

const ENV_INTERVAL = 'ARRIVAL_COVERAGE_MONITOR_INTERVAL_MS';
const ENV_ALERTS = 'ARRIVAL_COVERAGE_ALERTS_ENABLED';
const ENV_REPAIR = 'ARRIVAL_COVERAGE_REPAIR_ENABLED';
const DEFAULT_INTERVAL_MS = 5 * 60 * 1000;

function flagOn(name, fallback) {
  const raw = process.env[name];
  if (raw == null || raw === '') return fallback;
  return String(raw).trim() === '1' || String(raw).trim().toLowerCase() === 'true';
}

function intervalMs() {
  const n = Number.parseInt(String(process.env[ENV_INTERVAL] || ''), 10);
  return Number.isFinite(n) && n >= 30_000 ? n : DEFAULT_INTERVAL_MS;
}

async function runArrivalCoverageCycle({
  now = new Date(),
  alerts = flagOn(ENV_ALERTS, true),
  repair = flagOn(ENV_REPAIR, false),
  horizonDays = null,
  limit = null
} = {}) {
  const report = await scanArrivalCoverageIncludingGroups({ now, horizonDays, limit });
  const alertResult = alerts
    ? await syncArrivalCoverageAlerts({ report, now, dryRun: false })
    : null;

  let repairResult = null;
  if (repair && report.gapCount > 0) {
    repairResult = {
      pendingHandoffs: await repairPendingArrivalHandoffs({ now, dryRun: false }),
      bookings: await repairMissingArrivalSchedules({ now, dryRun: false }),
      groups: await repairMissingGroupArrivalHandoffs({ now, dryRun: false })
    };
  }

  return {
    at: new Date(now).toISOString(),
    scanned: report.scanned,
    groupScanned: report.group?.scanned || 0,
    gapCount: report.gapCount,
    repairCount: report.repairCount,
    reviewCount: report.reviewCount,
    byClassification: report.byClassification,
    groupByClassification: report.group?.byClassification || {},
    pendingHandoffs: report.pendingHandoffs?.candidates || 0,
    alert: alertResult,
    repair: repairResult
  };
}

async function main() {
  const once = process.argv.includes('--once');
  const uri = process.env.MONGODB_URI || process.env.MONGO_URI || DEFAULT_MONGO_URI;
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 20000 });

  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    await mongoose.disconnect().catch(() => {});
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  const cycle = async () => {
    try {
      const summary = await runArrivalCoverageCycle();
      console.log(JSON.stringify({ source: 'arrival-coverage-monitor', ...summary }));
    } catch (err) {
      console.error(
        JSON.stringify({
          source: 'arrival-coverage-monitor',
          status: 'error',
          error: err?.message || String(err)
        })
      );
    }
  };

  await cycle();
  if (once) {
    await mongoose.disconnect();
    return;
  }

  const timer = setInterval(cycle, intervalMs());
  timer.unref?.();
  // Keep the process alive for PM2.
  process.stdin.resume();
}

if (require.main === module) {
  main().catch(async (err) => {
    console.error(
      JSON.stringify({
        source: 'arrival-coverage-monitor',
        status: 'fatal',
        error: err?.message || String(err)
      })
    );
    await mongoose.disconnect().catch(() => {});
    process.exit(1);
  });
}

module.exports = { runArrivalCoverageCycle, intervalMs };
