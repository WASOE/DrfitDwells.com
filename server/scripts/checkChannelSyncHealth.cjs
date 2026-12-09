#!/usr/bin/env node
/* eslint-disable no-console */
'use strict';

/**
 * Read-only iCal / channel sync health check.
 *
 * Reports the last successful inbound sync per cabin/channel and flags:
 *   - never synced,
 *   - failed last sync,
 *   - stale last sync (default > 48h).
 *
 * Exit 2 on any issue. Never triggers a sync or mutates a feed.
 */

const { loadServerEnv } = require('../config/loadServerEnv');

loadServerEnv();

const mongoose = require('mongoose');
const { DEFAULT_MONGO_URI } = require('../config/dbDefaults');
const CabinChannelSyncState = require('../models/CabinChannelSyncState');
const Cabin = require('../models/Cabin');

const DEFAULT_MAX_AGE_HOURS = 48;

function classifySyncState({ state, now = new Date(), maxAgeHours = DEFAULT_MAX_AGE_HOURS }) {
  const outcome = String(state?.lastSyncOutcome || '').trim().toLowerCase();
  const lastSyncedAt = state?.lastSyncedAt ? new Date(state.lastSyncedAt) : null;
  if (!lastSyncedAt || Number.isNaN(lastSyncedAt.getTime())) {
    return { status: 'never_synced', ageHours: null };
  }
  const ageHours = Math.round(((now.getTime() - lastSyncedAt.getTime()) / 3600000) * 10) / 10;
  if (outcome && outcome !== 'success' && outcome !== 'succeeded' && outcome !== 'ok') {
    return { status: 'failed', ageHours, outcome };
  }
  if (ageHours > maxAgeHours) {
    return { status: 'stale', ageHours, outcome: outcome || null };
  }
  return { status: 'fresh', ageHours, outcome: outcome || null };
}

function parseArgs(argv) {
  const out = { maxAgeHours: DEFAULT_MAX_AGE_HOURS };
  for (let i = 2; i < argv.length; i += 1) {
    if (argv[i] === '--max-age-hours') out.maxAgeHours = Number.parseInt(argv[++i], 10);
  }
  return out;
}

async function main() {
  const args = parseArgs(process.argv);
  const maxAgeHours = Number.isFinite(args.maxAgeHours)
    ? args.maxAgeHours
    : DEFAULT_MAX_AGE_HOURS;
  const uri = process.env.MONGODB_URI || process.env.MONGO_URI || DEFAULT_MONGO_URI;
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 20000 });
  try {
    const states = await CabinChannelSyncState.find({})
      .select('cabinId unitId channel lastSyncedAt lastSyncOutcome lastSyncMessage')
      .lean();
    const cabinIds = [...new Set(states.map((state) => String(state.cabinId)).filter(Boolean))];
    const cabins = cabinIds.length
      ? await Cabin.find({ _id: { $in: cabinIds } }).select('slug name').lean()
      : [];
    const cabinById = new Map(cabins.map((cabin) => [String(cabin._id), cabin]));
    const now = new Date();
    const rows = states.map((state) => ({
      cabinId: String(state.cabinId),
      cabin: cabinById.get(String(state.cabinId))?.slug || null,
      unitId: state.unitId ? String(state.unitId) : null,
      channel: state.channel,
      lastSyncedAt: state.lastSyncedAt || null,
      lastSyncOutcome: state.lastSyncOutcome || null,
      lastSyncMessage: state.lastSyncMessage || null,
      ...classifySyncState({ state, now, maxAgeHours })
    }));
    const counts = rows.reduce((acc, row) => {
      acc[row.status] = (acc[row.status] || 0) + 1;
      return acc;
    }, {});
    const report = {
      source: 'channel-sync-health',
      at: now.toISOString(),
      maxAgeHours,
      schedulerFlag: process.env.OPS_ICAL_SYNC_SCHEDULER_ENABLED || null,
      states: rows.length,
      counts,
      issues: rows.filter((row) => row.status !== 'fresh').length,
      rows
    };
    console.log(JSON.stringify(report, null, 2));
    if (report.issues > 0) process.exitCode = 2;
  } finally {
    await mongoose.disconnect();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(
      JSON.stringify({
        source: 'channel-sync-health',
        status: 'error',
        error: err?.message || String(err)
      })
    );
    process.exitCode = 1;
  });
}

module.exports = {
  DEFAULT_MAX_AGE_HOURS,
  classifySyncState
};
