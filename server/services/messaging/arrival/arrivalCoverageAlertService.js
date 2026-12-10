'use strict';

/**
 * Operational alerting for arrival-coverage monitoring.
 *
 * Gaps become idempotent ManualReviewItems (the Ops queue) and an immediate
 * Ops push. Items auto-resolve when the gap disappears. This module never
 * schedules, sends, cancels or changes a reservation.
 */

const ManualReviewItem = require('../../../models/ManualReviewItem');

const CATEGORY = 'comms_arrival_coverage_gap';

function gapEntity(row) {
  if (row?.bookingId) {
    return { entityType: 'Booking', entityId: String(row.bookingId) };
  }
  if (row?.locationBookingId) {
    return { entityType: 'LocationBooking', entityId: String(row.locationBookingId) };
  }
  return { entityType: 'Service', entityId: 'arrival-coverage' };
}

function gapKey(row) {
  const { entityType, entityId } = gapEntity(row);
  return `${entityType}:${entityId}`;
}

function collectGaps(report) {
  const rows = report?.rows || [];
  const groupRows = report?.group?.rows || [];
  const gaps = [];
  for (const row of [...rows, ...groupRows]) {
    if (!row) continue;
    if (row.action && row.action !== 'none') gaps.push(row);
    if (row.accessAction && row.accessAction !== 'none') {
      gaps.push({
        ...row,
        classification: row.accessClassification,
        action: row.accessAction,
        reason: row.accessReason,
        scheduledFor: row.accessScheduledFor,
        jobId: row.accessJobId
      });
    }
  }
  if (report?.truncated || report?.group?.truncated) {
    gaps.push({
      classification: 'scan_truncated',
      action: 'operator_review',
      reason: 'explicit_limit_truncated_scan'
    });
  }
  return gaps;
}

async function notify(manualReviewItemId) {
  try {
    const {
      notifyOpsPushReviewCreated
    } = require('../../ops/push/opsPushEventNotifications');
    await notifyOpsPushReviewCreated({ reviewId: manualReviewItemId });
  } catch {
    /* push is best-effort; the review item is the durable alert */
  }
}

/**
 * @returns {Promise<{opened:number, updated:number, resolved:number, dryRun:boolean}>}
 */
async function syncArrivalCoverageAlerts({ report, now = new Date(), dryRun = true } = {}) {
  const at = now instanceof Date ? now : new Date(now);
  const gaps = collectGaps(report);
  const byEntity = new Map();
  for (const gap of gaps) {
    const key = gapKey(gap);
    if (!byEntity.has(key)) byEntity.set(key, { entity: gapEntity(gap), gaps: [] });
    byEntity.get(key).gaps.push(gap);
  }

  if (dryRun) {
    return {
      dryRun: true,
      plannedOpen: byEntity.size,
      entities: [...byEntity.values()].map((entry) => ({
        ...entry.entity,
        classifications: entry.gaps.map((gap) => gap.classification)
      }))
    };
  }

  let opened = 0;
  let updated = 0;
  let resolved = 0;

  for (const { entity, gaps: entityGaps } of byEntity.values()) {
    const classifications = [...new Set(entityGaps.map((gap) => gap.classification))];
    const filter = {
      category: CATEGORY,
      entityType: entity.entityType,
      entityId: entity.entityId,
      status: 'open'
    };
    // eslint-disable-next-line no-await-in-loop
    const existing = await ManualReviewItem.findOne(filter).select('_id').lean();
    const title = `Arrival coverage gap: ${classifications.join(', ')}`;
    const details = entityGaps
      .map(
        (gap) =>
          `${gap.classification}: ${gap.reason || 'no reason'}` +
          (gap.scheduledFor ? ` (scheduled ${new Date(gap.scheduledFor).toISOString()})` : '') +
          (gap.jobId ? ` job=${gap.jobId}` : '') +
          (gap.dispatchId ? ` dispatch=${gap.dispatchId}` : '')
      )
      .join('; ');

    const { openManualReviewItem } = require('../../ops/ingestion/manualReviewService');
    // eslint-disable-next-line no-await-in-loop
    const item = await openManualReviewItem({
      category: CATEGORY,
      severity: classifications.some((c) => c !== 'missing')
        ? 'high'
        : 'medium',
      entityType: entity.entityType,
      entityId: entity.entityId,
      title,
      details,
      provenance: {
        source: 'arrival-coverage-monitor',
        sourceReference: 'arrival_coverage',
        detectedAt: at
      },
      evidence: {
        classifications,
        gaps: entityGaps.map((gap) => ({
          bookingId: gap.bookingId || null,
          locationBookingId: gap.locationBookingId || null,
          ruleKey: gap.ruleKey || null,
          scheduledFor: gap.scheduledFor || null,
          jobId: gap.jobId || null,
          dispatchId: gap.dispatchId || null,
          reason: gap.reason || null
        })),
        detectedAt: at.toISOString()
      }
    });
    if (existing) {
      updated += 1;
    } else if (item) {
      opened += 1;
      // eslint-disable-next-line no-await-in-loop
      await notify(item._id);
    }
  }

  // Resolve alerts whose entity is now covered.
  const openItems = await ManualReviewItem.find({ category: CATEGORY, status: 'open' })
    .select('_id entityType entityId')
    .lean();
  for (const item of openItems) {
    if (byEntity.has(`${item.entityType}:${item.entityId}`)) continue;
    // eslint-disable-next-line no-await-in-loop
    const res = await ManualReviewItem.updateOne(
      { _id: item._id, status: 'open' },
      {
        $set: {
          status: 'resolved',
          'resolution.resolvedAt': at,
          'resolution.resolvedBy': 'arrival_coverage_monitor',
          'resolution.note': 'Arrival coverage restored by the scheduler.',
          updatedAt: at
        }
      }
    );
    resolved += Number(res.modifiedCount || 0);
  }

  return { dryRun: false, opened, updated, resolved };
}

module.exports = {
  CATEGORY,
  gapKey,
  collectGaps,
  syncArrivalCoverageAlerts
};
