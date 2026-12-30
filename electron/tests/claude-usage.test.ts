import assert from 'node:assert/strict';
import test from 'node:test';
import type { UsageLimit } from '../../backend/src/claude-usage.ts';
import { limitStatus, modelName, usageSummary, usageVerdict } from '../src/usage-text.ts';

const HOUR = 3_600_000, now = new Date(2026, 0, 6, 12).getTime();
const limit = (used: number, likely: number | null, change: Partial<UsageLimit> = {}): UsageLimit => ({ used, start: now - 3 * HOUR, reset: now + 2 * HOUR, seen: now, full: false, stale: false, points: [[now, used]],
  forecast: likely === null ? null : { likely, low: used, high: likely, pace: 1, safe: 1, runsOut: likely > 100 ? now + HOUR : null }, ...change });
const usage = (five: UsageLimit | null, seven: UsageLimit | null) => ({ now, five, seven, agents: [], recent: { minutes: 30, models: [] }, week: null });

test('the most urgent limit gives the verdict, and a forecast below the limit never reads as 100%', () => {
  assert.deepEqual([limit(20, 50), limit(20, 92), limit(20, 130), limit(100, null, { full: true }), limit(20, null, { stale: true }), limit(1, null), null].map(limitStatus), ['ok', 'tight', 'out', 'full', 'stale', 'early', 'none']);
  assert.match(usageVerdict(usage(limit(20, 50), limit(50, 92))).title, /^Week is tight: ~92% by reset$/);
  assert.equal(usageVerdict(usage(limit(70, 130), limit(50, 92))).title, '5h runs out ~13:00, 1h 0m before reset');
  assert.equal(usageVerdict(usage(limit(100, null, { full: true }), limit(50, 130))).title, '5h limit reached. Resets in 2h 0m');
  assert.equal(usageVerdict(usage(limit(100, null, { full: true }), limit(100, null, { full: true, reset: now + 50 * HOUR }))).title, 'Week limit reached. Resets in 2d 2h');
  assert.equal(usageVerdict(usage(null, null)).status, 'none');
  assert.equal(usageSummary(usage(limit(20, 50), limit(50, 99.8))), 'Claude usage: 5h 20%, ~50% at reset · 7d 50%, ~99% at reset');
  assert.deepEqual(['claude-opus-5-6', 'claude-sonnet-5-20260101', 'other'].map(modelName), ['Opus 5.6', 'Sonnet 5', 'other']);
});
