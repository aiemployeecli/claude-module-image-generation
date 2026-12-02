import { beforeEach, describe, expect, it } from 'vitest';
import { setup } from '../src/index.js';
import { FakeOpenRouter, KEY, makeCtx } from './helpers.js';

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
  fake.prices['g/img'] = [{ billable: 'output_image', unit: 'image', cost_usd: 0.04 }];
  t = Date.UTC(2026, 11, 2, 12);
});
const keyCalls = () => fake.calls.filter((c) => c.url.endsWith('/key')).length;
const nextProbe = () => { t += 6 * 60_000; };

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

  it('reports image generation turned off when daily_limit_usd is 0, without probing', async () => {
    expect(await mk({ model: 'g/img', daily_limit_usd: 0 }).rt.health()).toBe('image generation is turned off (daily_limit_usd is 0)');
    expect(fake.calls).toHaveLength(0);
  });

  it('reports OpenRouter unreachable after two consecutive failed probes (5xx)', async () => {
    const { rt } = mk({ model: 'g/img' });
    fake.replies = [{ status: 503, body: {} }];
    expect(await rt.health()).toBeNull(); // one failure alone is a blip
    nextProbe();
    fake.replies = [{ status: 503, body: {} }];
    expect(await rt.health()).toBe('OpenRouter is unreachable (HTTP 503)');
    nextProbe();
    expect(await rt.health()).toBeNull(); // recovered
    nextProbe();
    fake.replies = [{ status: 503, body: {} }];
    expect(await rt.health()).toBeNull(); // the streak restarted
  });

  it('reports OpenRouter unreachable on network errors, redacted', async () => {
    const ctx = makeCtx({ config: { model: 'g/img' } });
    const failing = (async () => { throw new TypeError(`fetch failed for ${KEY}`); }) as unknown as typeof fetch;
    const rt = setup(ctx, { fetch: failing, now: () => t, sleep: async () => {} });
    expect(await rt.health()).toBeNull();
    nextProbe();
    const msg = await rt.health();
    expect(msg).toBe('OpenRouter is unreachable (fetch failed for [redacted])');
  });

  it('reports the model listing unavailable (distinct from not offered) when the key check passed', async () => {
    const { rt } = mk({ model: 'g/img' });
    fake.replies = [{ status: 200, body: {} }, { status: 500, body: {} }];
    expect(await rt.health()).toBeNull();
    nextProbe();
    fake.replies = [{ status: 200, body: {} }, { status: 500, body: {} }];
    expect(await rt.health()).toBe('OpenRouter image model listing unavailable (HTTP 500)');
  });

  it('probes with a retry-free client', async () => {
    const { rt } = mk({ model: 'g/img' });
    fake.replies = [{ status: 429, body: {}, headers: { 'Retry-After': '1' } }];
    await rt.health();
    expect(keyCalls()).toBe(1);
  });

  it('reports permitted models with no price from any source', async () => {
    fake.models = [{ id: 'g/img' }, { id: 'g/tok' }, { id: 'g/conf' }, { id: 'g/last' }];
    const tok = [{ billable: 'output_image', unit: 'token', cost_usd: 0.00003 }];
    fake.prices['g/tok'] = tok;
    fake.prices['g/conf'] = tok;
    fake.prices['g/last'] = tok;
    const { ctx, rt } = mk({
      model: 'g/img', allowed_models: ['g/tok', 'g/conf', 'g/last'],
      price_estimates_usd: [{ model: 'g/conf', usd_per_image: 0.05 }],
    });
    ctx.db.run(`INSERT INTO ${ctx.db.table('ledger')} (at, job_id, model, images, cost_usd, estimated) VALUES (?, 'j', 'g/last', 1, 0.03, 0)`, [t - 86_400_000 * 3]);
    expect(await rt.health()).toBe(
      'no price known for g/tok: generate will refuse until you set config image-generation price_estimates_usd [{"model":"g/tok","usd_per_image":<USD>}] (keep any estimates already set)',
    );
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
