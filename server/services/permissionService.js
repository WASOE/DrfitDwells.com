const { hasModuleAccess, resolveModulesForRole } = require('./ops/opsModuleRegistry');

const ROLE_ADMIN = 'admin';
const ROLE_OPERATOR = 'operator';
const ROLE_CLEANER = 'cleaner';

const ACTIONS = {
  BOOKING_STATUS_UPDATE: 'booking.status.update',
  BOOKING_LIFECYCLE_EMAIL_RESEND: 'booking.lifecycle_email.resend',
  CABIN_IMAGE_DELETE: 'cabin.image.delete',
  OPS_RESERVATION_MANUAL_CREATE: 'ops.reservation.manual_create',
  OPS_RESERVATION_CONFIRM: 'ops.reservation.confirm',
  OPS_RESERVATION_CHECK_IN: 'ops.reservation.check_in',
  OPS_RESERVATION_COMPLETE: 'ops.reservation.complete',
  OPS_RESERVATION_CANCEL: 'ops.reservation.cancel',
  OPS_RESERVATION_REASSIGN: 'ops.reservation.reassign',
  OPS_RESERVATION_EDIT_DATES: 'ops.reservation.edit_dates',
  OPS_RESERVATION_EDIT_GUEST_CONTACT: 'ops.reservation.edit_guest_contact',
  OPS_RESERVATION_ADD_NOTE: 'ops.reservation.add_note',
  OPS_RESERVATION_CREDIT_REQUEST_READ: 'ops.reservation.credit_request.read',
  OPS_RESERVATION_CREDIT_REQUEST_RESOLVE: 'ops.reservation.credit_request.resolve',
  OPS_AVAILABILITY_MANUAL_BLOCK_CREATE: 'ops.availability.manual_block.create',
  OPS_AVAILABILITY_MANUAL_BLOCK_EDIT: 'ops.availability.manual_block.edit',
  OPS_AVAILABILITY_MANUAL_BLOCK_REMOVE: 'ops.availability.manual_block.remove',
  OPS_AVAILABILITY_MAINTENANCE_BLOCK_CREATE: 'ops.availability.maintenance_block.create',
  OPS_AVAILABILITY_MAINTENANCE_BLOCK_EDIT: 'ops.availability.maintenance_block.edit',
  OPS_AVAILABILITY_MAINTENANCE_BLOCK_REMOVE: 'ops.availability.maintenance_block.remove',
  OPS_COMMUNICATION_SEND_ARRIVAL: 'ops.communication.send_arrival',
  OPS_COMMUNICATION_RESEND_ARRIVAL: 'ops.communication.resend_arrival',
  OPS_COMMUNICATION_MARK_ARRIVAL_COMPLETED: 'ops.communication.mark_arrival_completed',
  OPS_GIFT_VOUCHER_READ: 'ops.gift_voucher.read',
  OPS_GIFT_VOUCHER_MANAGE: 'ops.gift_voucher.manage',
  OPS_GIFT_VOUCHER_ISSUE: 'ops.gift_voucher.issue',
  OPS_MESSAGING_READ: 'ops.messaging.read',
  OPS_MESSAGING_CANCEL_JOB: 'ops.messaging.cancel_job',
  OPS_MESSAGING_SHADOW_RULE_ENABLE: 'ops.messaging.shadow_rule.enable',
  OPS_USERS_MANAGE: 'ops.users.manage',
  OPS_CLEANING_VIEW: 'ops.cleaning.view',
  OPS_CLEANING_MARK_CLEANED: 'ops.cleaning.mark_cleaned',
  OPS_CLEANING_PAYMENT_READ: 'ops.cleaning.payment_read',
  OPS_CLEANING_PAYOUT_READ: 'ops.cleaning.payout_read',
  OPS_CLEANING_PAYMENT_WRITE: 'ops.cleaning.payment_write',
  OPS_CLEANING_SETTINGS_READ: 'ops.cleaning.settings_read',
  OPS_CLEANING_SETTINGS_WRITE: 'ops.cleaning.settings_write',
  OPS_RESERVATIONS_CLEANING_NOTES_WRITE: 'ops.reservations.cleaning_notes_write',
  OPS_MANUAL_REVIEW_RESOLVE: 'ops.manual_review.resolve'
};

/** Action → module key (for module gate inside permission checks). */
const ACTION_MODULE = {
  [ACTIONS.OPS_CLEANING_VIEW]: 'cleaning',
  [ACTIONS.OPS_CLEANING_MARK_CLEANED]: 'cleaning',
  [ACTIONS.OPS_CLEANING_PAYMENT_READ]: 'cleaning',
  [ACTIONS.OPS_CLEANING_PAYOUT_READ]: 'cleaning',
  [ACTIONS.OPS_CLEANING_PAYMENT_WRITE]: 'cleaning',
  [ACTIONS.OPS_CLEANING_SETTINGS_READ]: 'cleaning',
  [ACTIONS.OPS_CLEANING_SETTINGS_WRITE]: 'cleaning',
  [ACTIONS.OPS_RESERVATIONS_CLEANING_NOTES_WRITE]: 'reservations',
  [ACTIONS.OPS_RESERVATION_CREDIT_REQUEST_READ]: 'reservations',
  [ACTIONS.OPS_RESERVATION_CREDIT_REQUEST_RESOLVE]: 'reservations',
  [ACTIONS.OPS_USERS_MANAGE]: 'users'
};

const POLICY = {
  [ACTIONS.BOOKING_STATUS_UPDATE]: [ROLE_ADMIN, ROLE_OPERATOR],
  [ACTIONS.BOOKING_LIFECYCLE_EMAIL_RESEND]: [ROLE_ADMIN, ROLE_OPERATOR],
  [ACTIONS.CABIN_IMAGE_DELETE]: [ROLE_ADMIN],
  [ACTIONS.OPS_RESERVATION_CONFIRM]: [ROLE_ADMIN, ROLE_OPERATOR],
  [ACTIONS.OPS_RESERVATION_CHECK_IN]: [ROLE_ADMIN, ROLE_OPERATOR],
  [ACTIONS.OPS_RESERVATION_COMPLETE]: [ROLE_ADMIN, ROLE_OPERATOR],
  [ACTIONS.OPS_RESERVATION_CANCEL]: [ROLE_ADMIN],
  [ACTIONS.OPS_RESERVATION_REASSIGN]: [ROLE_ADMIN],
  [ACTIONS.OPS_RESERVATION_EDIT_DATES]: [ROLE_ADMIN, ROLE_OPERATOR],
  [ACTIONS.OPS_RESERVATION_EDIT_GUEST_CONTACT]: [ROLE_ADMIN, ROLE_OPERATOR],
  [ACTIONS.OPS_RESERVATION_ADD_NOTE]: [ROLE_ADMIN, ROLE_OPERATOR],
  [ACTIONS.OPS_RESERVATION_CREDIT_REQUEST_READ]: [ROLE_ADMIN, ROLE_OPERATOR],
  [ACTIONS.OPS_RESERVATION_CREDIT_REQUEST_RESOLVE]: [ROLE_ADMIN],
  [ACTIONS.OPS_AVAILABILITY_MANUAL_BLOCK_CREATE]: [ROLE_ADMIN, ROLE_OPERATOR],
  [ACTIONS.OPS_AVAILABILITY_MANUAL_BLOCK_EDIT]: [ROLE_ADMIN, ROLE_OPERATOR],
  [ACTIONS.OPS_AVAILABILITY_MANUAL_BLOCK_REMOVE]: [ROLE_ADMIN, ROLE_OPERATOR],
  [ACTIONS.OPS_AVAILABILITY_MAINTENANCE_BLOCK_CREATE]: [ROLE_ADMIN],
  [ACTIONS.OPS_AVAILABILITY_MAINTENANCE_BLOCK_EDIT]: [ROLE_ADMIN],
  [ACTIONS.OPS_AVAILABILITY_MAINTENANCE_BLOCK_REMOVE]: [ROLE_ADMIN],
  [ACTIONS.OPS_COMMUNICATION_SEND_ARRIVAL]: [ROLE_ADMIN, ROLE_OPERATOR],
  [ACTIONS.OPS_COMMUNICATION_RESEND_ARRIVAL]: [ROLE_ADMIN, ROLE_OPERATOR],
  [ACTIONS.OPS_COMMUNICATION_MARK_ARRIVAL_COMPLETED]: [ROLE_ADMIN, ROLE_OPERATOR],
  [ACTIONS.OPS_GIFT_VOUCHER_READ]: [ROLE_ADMIN, ROLE_OPERATOR],
  [ACTIONS.OPS_GIFT_VOUCHER_MANAGE]: [ROLE_ADMIN, ROLE_OPERATOR],
  [ACTIONS.OPS_GIFT_VOUCHER_ISSUE]: [ROLE_ADMIN],
  [ACTIONS.OPS_MESSAGING_READ]: [ROLE_ADMIN, ROLE_OPERATOR],
  [ACTIONS.OPS_MESSAGING_CANCEL_JOB]: [ROLE_ADMIN, ROLE_OPERATOR],
  [ACTIONS.OPS_MESSAGING_SHADOW_RULE_ENABLE]: [ROLE_ADMIN],
  [ACTIONS.OPS_USERS_MANAGE]: [ROLE_ADMIN],
  [ACTIONS.OPS_CLEANING_VIEW]: [ROLE_ADMIN, ROLE_OPERATOR, ROLE_CLEANER],
  [ACTIONS.OPS_CLEANING_MARK_CLEANED]: [ROLE_ADMIN, ROLE_OPERATOR, ROLE_CLEANER],
  [ACTIONS.OPS_CLEANING_PAYMENT_READ]: [ROLE_ADMIN, ROLE_OPERATOR],
  [ACTIONS.OPS_CLEANING_PAYOUT_READ]: [ROLE_ADMIN, ROLE_OPERATOR, ROLE_CLEANER],
  [ACTIONS.OPS_CLEANING_PAYMENT_WRITE]: [ROLE_ADMIN],
  [ACTIONS.OPS_CLEANING_SETTINGS_READ]: [ROLE_ADMIN, ROLE_OPERATOR],
  [ACTIONS.OPS_CLEANING_SETTINGS_WRITE]: [ROLE_ADMIN],
  [ACTIONS.OPS_RESERVATIONS_CLEANING_NOTES_WRITE]: [ROLE_ADMIN, ROLE_OPERATOR],
  [ACTIONS.OPS_MANUAL_REVIEW_RESOLVE]: [ROLE_ADMIN, ROLE_OPERATOR]
};

function normalizeRole(role) {
  if (!role) {
    return null;
  }
  return String(role).toLowerCase();
}

function evaluatePermission({ role, modules, action }) {
  const normalizedRole = normalizeRole(role);
  const allowedRoles = POLICY[action] || [];
  const roleAllowed = normalizedRole === ROLE_ADMIN || allowedRoles.includes(normalizedRole);
  const effectiveModules =
    modules != null && modules !== undefined
      ? modules
      : resolveModulesForRole(normalizedRole);
  const moduleKey = ACTION_MODULE[action];
  const moduleAllowed = !moduleKey || hasModuleAccess(effectiveModules, moduleKey);
  const allowed = roleAllowed && moduleAllowed;
  return { allowed, role: normalizedRole, action, moduleKey };
}

function requirePermission({ role, modules, action }) {
  const result = evaluatePermission({ role, modules, action });
  if (!result.allowed) {
    const err = new Error(`Permission denied for action: ${action}`);
    err.code = 'PERMISSION_DENIED';
    err.status = 403;
    err.permission = result;
    throw err;
  }
  return result;
}

function listAllowedActions({ role, modules }) {
  return Object.values(ACTIONS).filter((action) =>
    evaluatePermission({ role, modules, action }).allowed
  );
}

module.exports = {
  ROLE_ADMIN,
  ROLE_OPERATOR,
  ROLE_CLEANER,
  ACTIONS,
  ACTION_MODULE,
  POLICY,
  evaluatePermission,
  requirePermission,
  listAllowedActions
};
