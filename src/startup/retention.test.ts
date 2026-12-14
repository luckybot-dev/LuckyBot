import { describe, expect, it } from 'vitest';

import { turnResponseCutoffMs } from './retention';

const DAY_MS = 24 * 60 * 60 * 1000;

describe('turnResponseCutoffMs', () => {
  const now = 100 * DAY_MS;

  it('keeps summarized turn responses until they reach the configured age', () => {
    // Regression: a cursor one day old used to be the cutoff, deleting 29 days
    // of history that the 30-day setting promised to keep.
    expect(turnResponseCutoffMs(now, 30, now - DAY_MS)).toBe(now - 30 * DAY_MS);
  });

  it('never moves past the compaction cursor, whatever the age', () => {
    const cursor = now - 60 * DAY_MS;
    expect(turnResponseCutoffMs(now, 30, cursor)).toBe(cursor);
  });

  it('deletes nothing when no compaction has run yet', () => {
    expect(turnResponseCutoffMs(now, 30, 0)).toBe(0);
  });
});
