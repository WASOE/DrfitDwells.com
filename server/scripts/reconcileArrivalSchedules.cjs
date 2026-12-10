#!/usr/bin/env node
/* eslint-disable no-console */
'use strict';

/**
 * Durable arrival-schedule reconciliation.
 *
 * Default: dry-run (read-only). It lists confirmed bookings whose arrival
 * schedule is missing or stale and would be handed to the existing scheduler.
 *
 * Apply:  node server/scripts/reconcileArrivalSchedules.cjs \
 *           --apply --confirm-schedule-only
 *
 * The default scan covers every upcoming stay (no horizon or row cap).
 *
 * Apply requires ARRIVAL_AUTOMATION_V2=1 and ARRIVAL_EMAIL_V2=1. It only
 * creates/updates ScheduledMessageJob rows through
 * `arrivalAutomationScheduler.syncArrivalAutomationForBooking`; it never sends
 * SMTP and never touches overdue or failed jobs (those are operator review).
 *
 * Group buyouts receive one automated parent job, never per-child emails.
 */

const { loadServerEnv } = require('../config/loadServerEnv');

loadServerEnv();

const mongoose = require('mongoose');
const { DEFAULT_MONGO_URI } = require('../config/dbDefaults');
const {
  ENV_ARRIVAL_AUTOMATION_V2,
  ENV_ARRIVAL_EMAIL_V2,
  isArrivalAutomationAuthorized
} = require('../services/messaging/arrival/arrivalFeatureFlags');
const {
  repairMissingArrivalSchedules,
  repairMissingGroupArrivalHandoffs
} = require('../services/messaging/arrival/arrivalCoverageService');

function parseArgs(argv) {
  const out = {
    apply: false,
    confirmScheduleOnly: false,
    horizonDays: null,
    limit: null,
    includeStaffStay: false
  };
  for (let i = 2; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--apply') out.apply = true;
    else if (arg === '--confirm-schedule-only') out.confirmScheduleOnly = true;
    else if (arg === '--horizon-days') out.horizonDays = Number.parseInt(argv[++i], 10);
    else if (arg === '--limit') out.limit = Number.parseInt(argv[++i], 10);
    else if (arg === '--include-staff-stay') out.includeStaffStay = true;
  }
  return out;
}

async function main() {
  const args = parseArgs(process.argv);
  if (args.apply && !args.confirmScheduleOnly) {
    console.error('Refusing --apply without --confirm-schedule-only');
    process.exitCode = 2;
    return;
  }
  if (args.apply && !isArrivalAutomationAuthorized()) {
    console.error(
      `Refusing --apply: require ${ENV_ARRIVAL_AUTOMATION_V2}=1 and ${ENV_ARRIVAL_EMAIL_V2}=1`
    );
    process.exitCode = 2;
    return;
  }

  const uri = process.env.MONGODB_URI || process.env.MONGO_URI || DEFAULT_MONGO_URI;
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 20000 });
  try {
    const now = new Date();
    const arrival = await repairMissingArrivalSchedules({
      now,
      horizonDays: Number.isFinite(args.horizonDays) ? args.horizonDays : null,
      limit: Number.isFinite(args.limit) ? args.limit : null,
      includeStaffStay: args.includeStaffStay,
      dryRun: !args.apply
    });
    const group = await repairMissingGroupArrivalHandoffs({
      now,
      horizonDays: Number.isFinite(args.horizonDays) ? args.horizonDays : null,
      dryRun: !args.apply
    });
    console.log(
      JSON.stringify(
        {
          source: 'arrival-schedule-reconcile',
          dryRun: !args.apply,
          at: now.toISOString(),
          arrival,
          group,
          flags: {
            [ENV_ARRIVAL_AUTOMATION_V2]: process.env[ENV_ARRIVAL_AUTOMATION_V2] || null,
            [ENV_ARRIVAL_EMAIL_V2]: process.env[ENV_ARRIVAL_EMAIL_V2] || null,
            authorized: isArrivalAutomationAuthorized()
          }
        },
        null,
        2
      )
    );
  } finally {
    await mongoose.disconnect();
  }
}

main().catch((err) => {
  console.error(
    JSON.stringify({
      source: 'arrival-schedule-reconcile',
      status: 'error',
      error: err?.message || String(err)
    })
  );
  process.exitCode = 1;
});
