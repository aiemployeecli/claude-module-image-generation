import { describe, expect, it } from 'vitest';
import { Pricing } from '../src/pricing.js';
import type { PriceEntry } from '../src/client.js';

const mk = (entries: PriceEntry[] | Error) => {
  const c = { calls: 0, endpointPrices: async (_m: string): Promise<PriceEntry[]> => { c.calls++; if (entries instanceof Error) throw entries; return entries; } };
  return c;
};
const out = (cost_usd: number, variant?: string, unit = 'image', billable = 'output_image'): PriceEntry => ({ billable, unit, cost_usd, ...(variant ? { variant } : {}) });

describe('Pricing', () => {
  it('picks the highest per-image output price', async () => {
    const p = new Pricing(mk([out(0.04), out(0.06, '4k')]));
    expect(await p.perImage('m')).toBe(0.06);
    expect(await p.perImage('m', '4K')).toBe(0.06);
  });

  it('prefers entries matching the resolution when any do', async () => {
    const p = new Pricing(mk([out(0.04, '1k'), out(0.06, '4k')]));
    expect(await p.perImage('m', '1K')).toBe(0.04);
    expect(await p.perImage('m', '8K')).toBe(0.06);
  });

  it('ignores non-image units and non-output billables', async () => {
    const p = new Pricing(mk([out(0.1, undefined, 'megapixel'), out(0.1, undefined, 'token'), out(0.2, undefined, 'image', 'input_image')]));
    expect(await p.perImage('m')).toBeNull();
  });

  it('returns null when the call fails', async () => {
    expect(await new Pricing(mk(new Error('boom'))).perImage('m')).toBeNull();
  });

  it('caches per model for an hour', async () => {
    const c = mk([out(0.04)]);
    const t = { now: 1_000_000 };
    const p = new Pricing(c, () => t.now);
    await p.perImage('m');
    t.now += 3_599_000;
    await p.perImage('m');
    expect(c.calls).toBe(1);
    await p.perImage('other');
    expect(c.calls).toBe(2);
    t.now += 2000;
    await p.perImage('m');
    expect(c.calls).toBe(3);
  });
});
