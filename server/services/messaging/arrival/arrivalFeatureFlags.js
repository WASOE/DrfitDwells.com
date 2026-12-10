'use strict';

/**
 * Arrival Communications V2 feature gates.
 * Unset stays OFF. The committed PM2 production block turns both flags on.
 *
 * ARRIVAL_EMAIL_V2 — manual Send/Resend + confirmation prep (PR1).
 * ARRIVAL_AUTOMATION_V2 — automatic T-3 scheduling/dispatch (PR2); requires
 * ARRIVAL_EMAIL_V2=1 as well at dispatch time.
 */

const ENV_ARRIVAL_EMAIL_V2 = 'ARRIVAL_EMAIL_V2';
const ENV_ARRIVAL_AUTOMATION_V2 = 'ARRIVAL_AUTOMATION_V2';
const ENV_ARRIVAL_ACCESS_EMAIL_V2 = 'ARRIVAL_ACCESS_EMAIL_V2';

/** T-24h lock-code/access rule keys (separate from legacy GMA access rules). */
const ARRIVAL_ACCESS_RULE_KEYS = Object.freeze([
  'arrival_access_day_before_cabin',
  'arrival_access_day_before_valley'
]);

/** Allowlisted automatic arrival rule keys (email-only). Day-before access excluded. */
const ARRIVAL_AUTOMATION_RULE_KEYS = Object.freeze([
  'arrival_instructions_pre_arrival_cabin',
  'arrival_instructions_pre_arrival_valley',
  'arrival_group_pre_arrival_valley',
  ...ARRIVAL_ACCESS_RULE_KEYS
]);

/** Whole-location parent rules (one communication per LocationBooking). */
const ARRIVAL_GROUP_RULE_KEYS = Object.freeze(['arrival_group_pre_arrival_valley']);

const ARRIVAL_AUTOMATION_RULE_KEY_SET = new Set(ARRIVAL_AUTOMATION_RULE_KEYS);
const ARRIVAL_GROUP_RULE_KEY_SET = new Set(ARRIVAL_GROUP_RULE_KEYS);
const ARRIVAL_ACCESS_RULE_KEY_SET = new Set(ARRIVAL_ACCESS_RULE_KEYS);

function isArrivalGroupRuleKey(ruleKey) {
  return ARRIVAL_GROUP_RULE_KEY_SET.has(String(ruleKey || ''));
}

function isArrivalAccessRuleKey(ruleKey) {
  return ARRIVAL_ACCESS_RULE_KEY_SET.has(String(ruleKey || ''));
}

function accessRuleKeyForPropertyKind(propertyKind) {
  if (propertyKind === 'cabin') return 'arrival_access_day_before_cabin';
  if (propertyKind === 'valley') return 'arrival_access_day_before_valley';
  return null;
}

/**
 * The access stream is independently gated so the T-3 stream can remain live
 * while the new T-24h communication is being rolled out.
 */
function isArrivalAccessEmailEnabled(env = process.env) {
  const on = String(env[ENV_ARRIVAL_ACCESS_EMAIL_V2] || '').trim();
  return (on === '1' || on.toLowerCase() === 'true') && isArrivalAutomationAuthorized(env);
}

function isArrivalEmailV2Enabled(env = process.env) {
  return String(env[ENV_ARRIVAL_EMAIL_V2] || '').trim() === '1';
}

function isArrivalAutomationV2Enabled(env = process.env) {
  return String(env[ENV_ARRIVAL_AUTOMATION_V2] || '').trim() === '1';
}

function isArrivalAutomationAuthorized(env = process.env) {
  return isArrivalAutomationV2Enabled(env) && isArrivalEmailV2Enabled(env);
}

function isArrivalAutomationRuleKey(ruleKey) {
  return ARRIVAL_AUTOMATION_RULE_KEY_SET.has(String(ruleKey || ''));
}

module.exports = {
  ENV_ARRIVAL_EMAIL_V2,
  ENV_ARRIVAL_AUTOMATION_V2,
  ENV_ARRIVAL_ACCESS_EMAIL_V2,
  ARRIVAL_AUTOMATION_RULE_KEYS,
  ARRIVAL_GROUP_RULE_KEYS,
  ARRIVAL_ACCESS_RULE_KEYS,
  isArrivalGroupRuleKey,
  isArrivalAccessRuleKey,
  accessRuleKeyForPropertyKind,
  isArrivalAccessEmailEnabled,
  isArrivalEmailV2Enabled,
  isArrivalAutomationV2Enabled,
  isArrivalAutomationAuthorized,
  isArrivalAutomationRuleKey
};
