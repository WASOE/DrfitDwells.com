'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { classifySyncState } = require('./checkChannelSyncHealth.cjs');

const NOW = new Date('2026-12-09T12:00:00Z');

test('fresh successful sync', () => {
  assert.deepEqual(
    classifySyncState({
      state: { lastSyncedAt: '2026-12-09T06:00:00Z', lastSyncOutcome: 'success' },
      now: NOW,
      maxAgeHours: 48
    }),
    { status: 'fresh', ageHours: 6, outcome: 'success' }
  );
});

test('stale successful sync', () => {
  assert.equal(
    classifySyncState({
      state: { lastSyncedAt: '2026-12-06T12:00:00Z', lastSyncOutcome: 'success' },
      now: NOW,
      maxAgeHours: 48
    }).status,
    'stale'
  );
});

test('failed sync wins over freshness', () => {
  assert.equal(
    classifySyncState({
      state: { lastSyncedAt: '2026-12-09T11:00:00Z', lastSyncOutcome: 'failed' },
      now: NOW,
      maxAgeHours: 48
    }).status,
    'failed'
  );
});

test('never synced', () => {
  assert.equal(
    classifySyncState({ state: {}, now: NOW, maxAgeHours: 48 }).status,
    'never_synced'
  );
});
