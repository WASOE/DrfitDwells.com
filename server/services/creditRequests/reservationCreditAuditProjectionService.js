'use strict';

/**
 * Project the embedded durable event log of a ReservationCreditRequest into the
 * canonical AuditEvent collection. Idempotent via AuditEvent.dedupeKey set to
 * the event's unique eventId. Safe to re-run (recovery).
 */

const ReservationCreditRequest = require('../../models/ReservationCreditRequest');
const { appendAuditEvent, normalizeDedupeKey } = require('../auditWriter');

async function projectRequestEvents(requestId) {
  const request = await ReservationCreditRequest.findById(requestId).lean();
  if (!request || !Array.isArray(request.events)) return { projected: 0 };

  const already = new Set((request.projectedEventIds || []).map(String));
  let projected = 0;

  for (const event of request.events) {
    const eventId = String(event.eventId);
    if (!eventId || already.has(eventId)) continue;
    try {
      await appendAuditEvent({
        happenedAt: event.happenedAt,
        actorType: event.actorType || 'system',
        actorId: event.actorId || null,
        actorRole: event.actorRole || null,
        entityType: 'reservationCreditRequest',
        entityId: request._id,
        action: event.action,
        beforeSnapshot: event.before || null,
        afterSnapshot: event.after || null,
        metadata: { source: 'embedded_projection', requestStatus: request.status },
        reason: event.reason || null,
        dedupeKey: eventId
      });
      await ReservationCreditRequest.updateOne(
        { _id: request._id },
        { $addToSet: { projectedEventIds: eventId } }
      );
      already.add(eventId);
      projected += 1;
    } catch (error) {
      // Duplicate (already projected in a prior run) is fine; other errors surface.
      const duplicate = error && (error.code === 11000);
      if (!duplicate) throw error;
      await ReservationCreditRequest.updateOne(
        { _id: request._id },
        { $addToSet: { projectedEventIds: eventId } }
      );
      already.add(eventId);
    }
  }

  return { projected, totalEvents: request.events.length };
}

async function projectAllUnprojected({ limit = 200 } = {}) {
  const pending = await ReservationCreditRequest.find({
    'events.0': { $exists: true }
  }).limit(limit).select('_id').lean();
  let projected = 0;
  for (const doc of pending) {
    const result = await projectRequestEvents(doc._id);
    projected += result.projected;
  }
  return { projected };
}

module.exports = {
  projectRequestEvents,
  projectAllUnprojected,
  normalizeDedupeKey
};
