import { describe, expect, it } from 'vitest';
import { Ledger } from '../src/ledger.js';
import { memDb } from './helpers.js';

const at = (s: string) => Date.parse(s);

describe('Ledger', () => {
  it('spentToday sums only the current UTC day', () => {
    const t = { now: at('2026-12-01T23:59:00Z') };
    const l = new Ledger(memDb(), () => t.now);
    l.record({ jobId: 'a', model: 'm', images: 1, costUsd: 0.04, estimated: false });
    t.now = at('2026-12-02T00:01:00Z');
    l.record({ jobId: 'b', model: 'm', images: 1, costUsd: 0.05, estimated: false });
    t.now = at('2026-12-02T12:00:00Z');
    expect(l.spentToday()).toBe(0.05);
  });

  it('spentToday is 0 when empty', () => {
    expect(new Ledger(memDb(), () => at('2026-12-02T12:00:00Z')).spentToday()).toBe(0);
  });

  it('lastPerImage ignores estimated rows and returns the latest real one', () => {
    const t = { now: at('2026-12-02T10:00:00Z') };
    const l = new Ledger(memDb(), () => t.now);
    expect(l.lastPerImage('m')).toBeNull();
    l.record({ jobId: 'a', model: 'm', images: 2, costUsd: 0.1, estimated: false });
    t.now += 1000;
    l.record({ jobId: 'b', model: 'm', images: 1, costUsd: 0.9, estimated: true });
    expect(l.lastPerImage('m')).toBe(0.05);
    expect(l.lastPerImage('other')).toBeNull();
  });

  it('is idempotent to construct twice on the same db', () => {
    const db = memDb();
    new Ledger(db);
    expect(() => new Ledger(db)).not.toThrow();
  });
});
