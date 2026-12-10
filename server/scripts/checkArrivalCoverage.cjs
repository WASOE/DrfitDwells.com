#!/usr/bin/env node
/* eslint-disable no-console */
'use strict';

/**
 * Independent arrival-coverage monitor (read-only by default).
 *
 * Checks every confirmed, non-test, non-suppressed upcoming accommodation stay
 * against the arrival scheduler's actual state and reports missing, stale
 * itinerary revisions, overdue, failed, ambiguous/duplicate dispatches,
 * duplicate jobs, wrong schedule times, cutoff/excluded/property-review cases,
 * pending durable handoffs and whole-location parent coverage.
 *
 * No silent limits: the default window is all upcoming stays. An explicit
 * `--limit` is reported and truncation itself is a gap.
 *
 * Exit codes:
 *   0  coverage complete (or --allow-gaps)
 *   2  coverage gaps found
 *   1  execution error
 *
 * `--alert` opens/resolves idempotent Ops review items; it still never
 * schedules, sends or mutates a reservation.
 */

const { loadServerEnv } = require('../config/loadServerEnv');

loadServerEnv();

const mongoose = require('mongoose');
const { DEFAULT_MONGO_URI } = require('../config/dbDefaults');
const {
  scanArrivalCoverageIncludingGroups
} = require('../services/messaging/arrival/arrivalCoverageService');
const {
  syncArrivalCoverageAlerts
} = require('../services/messaging/arrival/arrivalCoverageAlertService');

function parseArgs(argv) {
  const out = {
    horizonDays: null,
    limit: null,
    includeStaffStay: false,
    allowGaps: false,
    alert: false
  };
  for (let i = 2; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--horizon-days') out.horizonDays = Number.parseInt(argv[++i], 10);
    else if (arg === '--limit') out.limit = Number.parseInt(argv[++i], 10);
    else if (arg === '--include-staff-stay') out.includeStaffStay = true;
    else if (arg === '--allow-gaps') out.allowGaps = true;
    else if (arg === '--alert') out.alert = true;
  }
  return out;
}

async function main() {
  const args = parseArgs(process.argv);
  const uri = process.env.MONGODB_URI || process.env.MONGO_URI || DEFAULT_MONGO_URI;
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 20000 });
  try {
    const report = await scanArrivalCoverageIncludingGroups({
      now: new Date(),
      horizonDays: Number.isFinite(args.horizonDays) ? args.horizonDays : null,
      limit: Number.isFinite(args.limit) && args.limit > 0 ? args.limit : null,
      includeStaffStay: args.includeStaffStay
    });
    const alertResult = args.alert
      ? await syncArrivalCoverageAlerts({ report, dryRun: false })
      : null;
    console.log(
      JSON.stringify({ source: 'arrival-coverage-check', alert: alertResult, ...report }, null, 2)
    );
    if (report.gapCount > 0 && !args.allowGaps) {
      process.exitCode = 2;
    }
  } finally {
    await mongoose.disconnect();
  }
}

main().catch((err) => {
  console.error(
    JSON.stringify({
      source: 'arrival-coverage-check',
      status: 'error',
      error: err?.message || String(err)
    })
  );
  process.exitCode = 1;
});
