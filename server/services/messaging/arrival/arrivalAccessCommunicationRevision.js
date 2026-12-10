'use strict';

/**
 * Booking-scoped T-24h access communication revision.
 *
 * Kept separate from the T-3 arrival stream so neither communication can
 * suppress or misclassify the other. The state key includes the assigned unit
 * so a unit change produces a correction.
 */

const moment = require('moment-timezone');
const { PROPERTY_TIMEZONE } = require('../../../utils/dateTime');

function sofiaDayKey(value) {
  if (value == null) return '';
  const m = moment.tz(value, PROPERTY_TIMEZONE);
  return m.isValid() ? m.format('YYYY-MM-DD') : '';
}

function oid(value) {
  if (value == null) return '';
  if (typeof value === 'object' && value._id) return String(value._id);
  return String(value);
}

function buildAccessStateKey(booking, propertyKind) {
  return [
    sofiaDayKey(booking?.checkIn),
    sofiaDayKey(booking?.checkOut),
    String(propertyKind || ''),
    oid(booking?.cabinId),
    oid(booking?.cabinTypeId),
    oid(booking?.unitId)
  ].join('|');
}

function readAccessComms(booking) {
  const raw = booking?.arrivalCommsV2;
  return {
    communicationRevision: Number(raw?.accessCommunicationRevision) || 0,
    lastCommunicatedRevision:
      raw?.lastAccessCommunicatedRevision == null
        ? null
        : Number(raw.lastAccessCommunicatedRevision),
    lastCommunicatedStateKey: raw?.lastAccessCommunicatedStateKey || null,
    pendingCorrectionRevision:
      raw?.pendingAccessCorrectionRevision == null
        ? null
        : Number(raw.pendingAccessCorrectionRevision),
    coalesceUntil: raw?.accessCoalesceUntil ? new Date(raw.accessCoalesceUntil) : null
  };
}

function accessStateMatchesLastCommunicated(comms, stateKey) {
  return (
    comms?.lastCommunicatedStateKey != null &&
    stateKey != null &&
    String(comms.lastCommunicatedStateKey) === String(stateKey)
  );
}

module.exports = {
  buildAccessStateKey,
  readAccessComms,
  accessStateMatchesLastCommunicated
};
