#!/usr/bin/env node
'use strict';

/**
 * Ensure + verify the indexes required by the reservation credit feature before
 * enabling it. Safe to run repeatedly. Does not enable any feature flag.
 *
 *   node server/scripts/ensureReservationCreditIndexes.cjs
 */
const mongoose = require('mongoose');
const { DEFAULT_MONGO_URI } = require('../config/dbDefaults');
const ReservationCreditRequest = require('../models/ReservationCreditRequest');
const ReservationCreditAccessToken = require('../models/ReservationCreditAccessToken');
const { assertCreditRequestIndexes } = require('../services/creditRequests/reservationCreditIndexes');

async function main() {
  const uri = process.env.MONGODB_URI || process.env.MONGO_URI || DEFAULT_MONGO_URI;
  await mongoose.connect(uri);
  await ReservationCreditRequest.syncIndexes();
  await ReservationCreditAccessToken.syncIndexes();
  const result = await assertCreditRequestIndexes();
  console.log(JSON.stringify(result));
  await mongoose.disconnect();
  if (!result.ok) process.exitCode = 1;
}

main().catch(async (error) => {
  console.error(error?.message || error);
  try { await mongoose.disconnect(); } catch {}
  process.exit(1);
});
