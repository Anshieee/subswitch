import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createCapacityTracker,
  utcDayKey,
  nextUtcResetIso,
  computeQuotaHeadroomScore,
} from '../src/capacity.mjs';

test('v3.6 PR1: tracks rolling 60s RPM/TPM and UTC-day RPD/TPD buckets accurately', () => {
  let nowMs = Date.parse('2026-12-26T23:59:30.000Z');
  const tracker = createCapacityTracker({ clock: () => nowMs });
  const key = 'groq|llama-3.3-70b|prod-1';
  const limits = { rpm: 3, rpd: 5, tpm: 1000, tpd: 5000 };

  tracker.recordUsage({ key, tokens: 300, nowMs });
  tracker.recordUsage({ key, tokens: 200, nowMs: nowMs + 10_000 });

  let snap = tracker.getSnapshot(key, { limits, nowMs: nowMs + 20_000 });
  assert.equal(snap.minute.requests, 2);
  assert.equal(snap.minute.tokens, 500);
  assert.equal(snap.day.requests, 2);
  assert.equal(snap.day.tokens, 500);
  assert.deepEqual(snap.remaining, { rpm: 1, rpd: 3, tpm: 500, tpd: 4500 });
  assert.equal(snap.exhausted, false);
  // Smallest ratio is rpm: 1/3 = 0.3333
  assert.equal(snap.headroom, 0.3333);
  assert.equal(snap.nextUtcResetAt, '2026-12-27T00:00:00.000Z');

  // Advance past UTC midnight (35s later -> 2026-12-27T00:00:05Z): day resets, minute window still holds both events
  nowMs = Date.parse('2026-12-27T00:00:05.000Z');
  snap = tracker.getSnapshot(key, { limits, nowMs });
  assert.equal(snap.day.requests, 0);
  assert.equal(snap.day.tokens, 0);
  assert.equal(snap.minute.requests, 2);
  assert.equal(snap.nextUtcResetAt, '2026-12-28T00:00:00.000Z');

  // Advance past 60s rolling window: minute buckets expire
  nowMs = Date.parse('2026-12-27T00:01:10.000Z');
  snap = tracker.getSnapshot(key, { limits, nowMs });
  assert.equal(snap.minute.requests, 0);
  assert.equal(snap.minute.tokens, 0);
  assert.equal(snap.headroom, 1);
});

test('v3.6 PR1: getSummary reports listed, reachable, exhausted, and UTC reset', () => {
  const nowMs = Date.parse('2026-12-26T12:00:00.000Z');
  const tracker = createCapacityTracker({ clock: () => nowMs });
  tracker.recordUsage({ key: 'p1|m1|k1', tokens: 100, nowMs });
  tracker.recordUsage({ key: 'p1|m1|k1', tokens: 100, nowMs });

  const summary = tracker.getSummary({
    nowMs,
    targets: [
      { key: 'p1|m1|k1', limits: { rpm: 2 }, cooling: false },
      { key: 'p2|m2|k2', limits: { rpm: 10 }, cooling: true },
      { key: 'p3|m3|k3', limits: { rpm: 10 }, cooling: false },
    ],
  });

  assert.equal(summary.listed, 3);
  assert.equal(summary.exhausted, 1);
  assert.equal(summary.reachable, 1);
  assert.equal(summary.nextUtcResetAt, nextUtcResetIso(nowMs));
  assert.equal(utcDayKey(nowMs), '2026-12-26');
});

test('v3.6 PR1: toJSON / loadJSON round-trips current day and drops stale day totals', () => {
  const day1 = Date.parse('2026-12-26T18:00:00.000Z');
  const t1 = createCapacityTracker({ clock: () => day1 });
  t1.recordUsage({ key: 'p1|m1|k1', tokens: 450, nowMs: day1 });
  const saved = t1.toJSON(day1);

  const t2 = createCapacityTracker({ clock: () => day1 + 5_000 });
  assert.equal(t2.loadJSON(saved, day1 + 5_000), 1);
  const snapSameDay = t2.getSnapshot('p1|m1|k1', { limits: { tpd: 1000 }, nowMs: day1 + 5_000 });
  assert.equal(snapSameDay.day.tokens, 450);
  assert.equal(snapSameDay.minute.requests, 1);

  const day2 = Date.parse('2026-12-27T01:00:00.000Z');
  const t3 = createCapacityTracker({ clock: () => day2 });
  t3.loadJSON(saved, day2);
  const snapNextDay = t3.getSnapshot('p1|m1|k1', { limits: { tpd: 1000 }, nowMs: day2 });
  assert.equal(snapNextDay.day.tokens, 0);
  assert.equal(snapNextDay.minute.requests, 0);
  assert.equal(computeQuotaHeadroomScore({ limits: {}, remaining: {} }), null);
});
