import { beforeEach, describe, expect, it } from 'vitest';
import { setup } from '../src/index.js';
import { FakeOpenRouter, makeCtx } from './helpers.js';

let fake: FakeOpenRouter;
let t: number;
const mk = (config: Record<string, unknown>, secrets?: Record<string, string>) => {
  const ctx = makeCtx({ config, ...(secrets ? { secrets } : {}) });
  const rt = setup(ctx, { fetch: fake.fetch, now: () => t, sleep: async () => {} });
  return { ctx, rt };
};

beforeEach(() => {
  fake = new FakeOpenRouter();
  fake.models = [{ id: 'g/img' }];
  t = Date.UTC(2026, 11, 2, 12);
});

describe('health', () => {
  it('registers a health check', () => {
    expect(mk({ model: 'g/img' }).ctx.checks).toHaveLength(1);
  });

  it('reports a missing key', async () => {
    expect(await mk({ model: 'g/img' }, {}).rt.health()).toBe('OPENROUTER_API_KEY is not set: fly secrets set OPENROUTER_API_KEY=... -a <app>');
  });

  it('reports a missing model', async () => {
    expect(await mk({}).rt.health()).toBe('no model configured: config image-generation model "<id>"');
  });

  it('reports a rejected key', async () => {
    fake.replies = [{ status: 401, body: { error: { code: 401, message: 'no' } } }];
    expect(await mk({ model: 'g/img' }).rt.health()).toBe('OpenRouter rejected OPENROUTER_API_KEY');
  });

  it('reports models not offered, only when the listing succeeded', async () => {
    expect(await mk({ model: 'g/img', allowed_models: ['x/gone', 'y/gone'] }).rt.health()).toBe("model not offered by OpenRouter's image API: x/gone, y/gone");
    fake = new FakeOpenRouter();
    fake.replies = [{ status: 200, body: {} }, { status: 500, body: {} }];
    expect(await mk({ model: 'g/img' }).rt.health()).toBeNull();
  });

  it('reports a reached daily limit', async () => {
    const { ctx, rt } = mk({ model: 'g/img', daily_limit_usd: 1 });
    ctx.db.run(`INSERT INTO ${ctx.db.table('ledger')} (at, job_id, model, images, cost_usd, estimated) VALUES (?, 'j', 'g/img', 1, 1, 0)`, [t]);
    expect(await rt.health()).toBe('daily limit reached ($1.00 of $1.00 today)');
  });

  it('is healthy otherwise, and caches for 5 minutes', async () => {
    const { rt } = mk({ model: 'g/img' });
    expect(await rt.health()).toBeNull();
    const n = fake.calls.length;
    expect(n).toBeGreaterThan(0);
    t += 4 * 60_000;
    expect(await rt.health()).toBeNull();
    expect(fake.calls.length).toBe(n);
    t += 2 * 60_000;
    await rt.health();
    expect(fake.calls.length).toBeGreaterThan(n);
  });
});
