'use strict';

/**
 * Verify the database indexes the reservation credit feature depends on.
 * Callers MUST confirm these before enabling the feature (duplicate prevention
 * and durable execution identity rely on them).
 */

const ReservationCreditRequest = require('../../models/ReservationCreditRequest');
const ReservationCreditAccessToken = require('../../models/ReservationCreditAccessToken');

async function assertCreditRequestIndexes(deps = {}) {
  const RequestModel = deps.RequestModel || ReservationCreditRequest;
  const TokenModel = deps.TokenModel || ReservationCreditAccessToken;
  const missing = [];
  const problems = [];

  let requestIndexes = [];
  try {
    requestIndexes = await RequestModel.collection.indexes();
  } catch (error) {
    return { ok: false, missing, problems: [`request-indexes-unreadable:${error.message}`] };
  }
  const requestByName = new Map(requestIndexes.map((idx) => [idx.name, idx]));

  const openSlot = requestByName.get('reservation_credit_request_open_slot_unique');
  if (!openSlot) {
    missing.push('reservation_credit_request_open_slot_unique');
  } else if (
    !openSlot.unique ||
    openSlot.partialFilterExpression?.openSlot?.$type !== 'string'
  ) {
    problems.push('open_slot_index_shape');
  }

  const executionId = requestByName.get('reservation_credit_request_execution_id_unique');
  if (!executionId) {
    missing.push('reservation_credit_request_execution_id_unique');
  } else if (
    !executionId.unique ||
    executionId.partialFilterExpression?.executionId?.$type !== 'string'
  ) {
    problems.push('execution_id_index_shape');
  }

  let tokenIndexes = [];
  try {
    tokenIndexes = await TokenModel.collection.indexes();
  } catch (error) {
    return { ok: false, missing, problems: [`token-indexes-unreadable:${error.message}`] };
  }
  const tokenHash = tokenIndexes.find(
    (idx) => idx.unique && idx.key && idx.key.tokenHash === 1
  );
  if (!tokenHash) missing.push('reservation_credit_access_token_tokenHash_unique');

  return { ok: missing.length === 0 && problems.length === 0, missing, problems };
}

module.exports = { assertCreditRequestIndexes };
