#!/usr/bin/env node
'use strict';

/**
 * Ensure + verify the indexes required by the reservation credit feature before
 * enabling it. This MUST pass (exit 0) before
 * RESERVATION_CREDIT_REQUESTS_ENABLED is set to 1 in production.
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
  if (!result.ok) {
    console.error('Index verification FAILED — do NOT enable RESERVATION_CREDIT_REQUESTS_ENABLED');
    process.exitCode = 2;
  }
}

main().catch(async (error) => {
  console.error(error?.message || error);
  try { await mongoose.disconnect(); } catch {}
  process.exit(1);
});
