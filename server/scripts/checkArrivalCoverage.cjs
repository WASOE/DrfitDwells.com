#!/usr/bin/env node
/* eslint-disable no-console */
'use strict';

/**
 * Independent arrival-coverage monitor (read-only).
 *
 * Checks every confirmed, non-test, non-suppressed upcoming accommodation stay
 * against the arrival scheduler's actual state and reports missing, stale,
 * overdue, failed and review cases. Also checks whole-location group handoffs.
 *
 * Exit codes:
 *   0  coverage complete (or --allow-gaps)
 *   2  coverage gaps found
 *   1  execution error
 *
 * It never schedules, sends, cancels or mutates anything.
 */

const { loadServerEnv } = require('../config/loadServerEnv');

loadServerEnv();

const mongoose = require('mongoose');
const { DEFAULT_MONGO_URI } = require('../config/dbDefaults');
const {
  scanArrivalCoverageIncludingGroups
} = require('../services/messaging/arrival/arrivalCoverageService');

function parseArgs(argv) {
  const out = {
    horizonDays: 120,
    limit: 1000,
    includeStaffStay: false,
    allowGaps: false
  };
  for (let i = 2; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--horizon-days') out.horizonDays = Number.parseInt(argv[++i], 10);
    else if (arg === '--limit') out.limit = Number.parseInt(argv[++i], 10);
    else if (arg === '--include-staff-stay') out.includeStaffStay = true;
    else if (arg === '--allow-gaps') out.allowGaps = true;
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
      horizonDays: Number.isFinite(args.horizonDays) ? args.horizonDays : 120,
      limit: Number.isFinite(args.limit) ? args.limit : 1000,
      includeStaffStay: args.includeStaffStay
    });
    console.log(JSON.stringify({ source: 'arrival-coverage-check', ...report }, null, 2));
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
