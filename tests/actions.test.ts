import { mkdtempSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { setup } from '../src/index.js';
import { FakeOpenRouter, call, actionCtx, makeCtx, memDb, KEY, type TestCtx } from './helpers.js';

const NOW = Date.UTC(2026, 11, 2, 12, 0, 0);
const price = (cost_usd: number, variant?: string) => [{ billable: 'output_image', unit: 'image', cost_usd, ...(variant ? { variant } : {}) }];

let fake: FakeOpenRouter;
let tmpDir: string;

function mk(config: Record<string, unknown> = {}, o: { secrets?: Record<string, string>; db?: ReturnType<typeof memDb> } = {}): TestCtx {
  const ctx = makeCtx({ config: { model: 'g/img', ...config }, ...o });
  setup(ctx, { fetch: fake.fetch, now: () => NOW, sleep: async () => {}, tmpDir });
  return ctx;
}
const gen = (ctx: TestCtx, input: Record<string, unknown> = {}, a = actionCtx()) => call(ctx, 'image-generation.generate', { prompt: 'a red fox', ...input }, a);
const apiCalls = () => fake.calls.filter((c) => c.url.endsWith('/images'));

beforeEach(() => {
  fake = new FakeOpenRouter();
  fake.prices['g/img'] = price(0.04);
  fake.prices['g/other'] = price(0.04);
  tmpDir = mkdtempSync(join(tmpdir(), 'ig-test-'));
});

describe('generate', () => {
  it('generates, saves and records cost', async () => {
    fake.generateBody = { data: [{ b64_json: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]).toString('base64'), media_type: 'image/png' }], usage: { cost: 0.04 } };
    const ctx = mk();
    const a = actionCtx();
    const r = await gen(ctx, {}, a);
    expect(r.files).toHaveLength(1);
    expect(r.files[0].path).toMatch(/image-1\.png$/);
    expect(existsSync(r.files[0].path)).toBe(true);
    expect(r).toMatchObject({ model: 'g/img', cost_usd: 0.04, estimated: false, spent_today_usd: 0.04, daily_limit_usd: 5 });
    const body = apiCalls()[0]!.body;
    expect(body.provider.data_collection).toBe('deny');
    expect(body.aspect_ratio).toBe('1:1');
    expect(a.logs[0]).toContain('g/img');
    expect(JSON.stringify(r)).not.toContain(KEY);
  });

  it('omits the provider restriction when data collection is allowed', async () => {
    fake.generateBody = { data: [{ b64_json: png() }], usage: { cost: 0.04 } };
    await gen(mk({ allow_data_collection: true }));
    expect(apiCalls()[0]!.body.provider).toBeUndefined();
  });

  it('refuses without a key', async () => {
    const ctx = mk({}, { secrets: {} });
    await expect(gen(ctx)).rejects.toThrow('OPENROUTER_API_KEY is not set');
  });

  it('refuses without a model', async () => {
    const ctx = mk({ model: '' });
    await expect(gen(ctx)).rejects.toThrow('set one with config image-generation model "<id>"');
  });

  it('refuses a model not in config', async () => {
    const ctx = mk({ allowed_models: ['g/other'] });
    await expect(gen(ctx, { model: 'x/evil' })).rejects.toThrow(/g\/img, g\/other/);
    expect(fake.calls).toHaveLength(0);
  });

  it('refuses when the estimate would pass the daily limit', async () => {
    const ctx = mk({ daily_limit_usd: 0.05 });
    const db = ctx.db;
    db.run(`INSERT INTO ${db.table('ledger')} (at, job_id, model, images, cost_usd, estimated) VALUES (?, 'j', 'g/img', 1, 0.04, 0)`, [NOW]);
    await expect(gen(ctx)).rejects.toThrow('resets at 00:00 UTC');
    expect(apiCalls()).toHaveLength(0);
  });

  it('allows a request that lands exactly on the limit despite float noise', async () => {
    fake.generateBody = { data: [{ b64_json: png() }], usage: { cost: 0.1 } };
    fake.prices['g/img'] = price(0.1);
    const ctx = mk({ daily_limit_usd: 0.3 });
    const db = ctx.db;
    db.run(`INSERT INTO ${db.table('ledger')} (at, job_id, model, images, cost_usd, estimated) VALUES (?, 'j', 'g/img', 1, 0.1, 0)`, [NOW]);
    db.run(`INSERT INTO ${db.table('ledger')} (at, job_id, model, images, cost_usd, estimated) VALUES (?, 'j', 'g/img', 1, 0.1, 0)`, [NOW]);
    await expect(gen(ctx)).resolves.toBeDefined();
  });

  it('refuses transparent jpeg and n above max_images_per_call', async () => {
    const ctx = mk();
    await expect(gen(ctx, { background: 'transparent', output_format: 'jpeg' })).rejects.toThrow(/transparent/i);
    await expect(gen(ctx, { n: 3 })).rejects.toThrow(/at most 2/);
    expect(fake.calls).toHaveLength(0);
  });

  it('daily limit 0 turns generation off', async () => {
    await expect(gen(mk({ daily_limit_usd: 0 }))).rejects.toThrow('image generation is turned off');
    expect(fake.calls).toHaveLength(0);
  });

  it('refuses when no price is known, unless a previous cost exists', async () => {
    fake.prices = {};
    const ctx = mk();
    await expect(gen(ctx)).rejects.toThrow('no per-image price is known for g/img');
    expect(apiCalls()).toHaveLength(0);
    const db = ctx.db;
    db.run(`INSERT INTO ${db.table('ledger')} (at, job_id, model, images, cost_usd, estimated) VALUES (?, 'j', 'g/img', 1, 0.03, 0)`, [NOW - 2 * 86_400_000]);
    fake.generateBody = { data: [{ b64_json: png() }], usage: { cost: 0.03 } };
    await expect(gen(ctx)).resolves.toMatchObject({ cost_usd: 0.03 });
  });

  it('records the estimate when usage.cost is missing', async () => {
    fake.generateBody = { data: [{ b64_json: png() }, { b64_json: png() }] };
    const ctx = mk();
    const r = await gen(ctx, { n: 2 });
    expect(r).toMatchObject({ estimated: true, cost_usd: 0.08 });
    const row = ctx.db.get(`SELECT estimated, cost_usd, images FROM ${ctx.db.table('ledger')}`) as any;
    expect(row).toMatchObject({ estimated: 1, images: 2 });
    expect(row.cost_usd).toBeCloseTo(0.08);
  });

  it('bills only the images returned', async () => {
    fake.generateBody = { data: [{ b64_json: png() }] };
    const r = await gen(mk(), { n: 2 });
    expect(r.files).toHaveLength(1);
    expect(r.cost_usd).toBeCloseTo(0.04);
    const ctx2 = mk();
    await gen(ctx2, { n: 2 });
    const rows = ctx2.db.all(`SELECT images, cost_usd, estimated FROM ${ctx2.db.table('ledger')}`) as any[];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ images: 1, estimated: 1 });
    expect(rows[0].cost_usd).toBeCloseTo(0.04);
  });

  it('counts billed spend when saving fails', async () => {
    fake.generateBody = { data: [{ b64_json: Buffer.from('not an image at all').toString('base64') }], usage: { cost: 0.04 } };
    const ctx = mk();
    const err = await gen(ctx).catch((e) => e);
    expect(String(err.message)).toMatch(/counted against today's limit/);
    const spent = ctx.db.get(`SELECT SUM(cost_usd) AS s FROM ${ctx.db.table('ledger')}`) as any;
    expect(spent.s).toBeCloseTo(0.04);
    expect(ctx.db.get(`SELECT images, estimated FROM ${ctx.db.table('ledger')}`)).toMatchObject({ images: 0, estimated: 0 });
    const { Ledger } = await import('../src/ledger.js');
    expect(new Ledger(ctx.db, () => NOW).lastPerImage('g/img')).toBeNull();
  });

  it('counts the estimate when saving fails and cost is missing', async () => {
    fake.generateBody = { data: [{ b64_json: Buffer.from('not an image at all').toString('base64') }] };
    const ctx = mk();
    await gen(ctx).catch(() => {});
    expect(ctx.db.get(`SELECT cost_usd, estimated FROM ${ctx.db.table('ledger')}`)).toMatchObject({ cost_usd: 0.04, estimated: 1 });
  });

  it('records a positive reported cost when zero images come back', async () => {
    fake.generateBody = { data: [], usage: { cost: 0.02 } };
    const ctx = mk();
    await expect(gen(ctx)).rejects.toThrow(/its reported cost of \$0\.02 was counted against today's limit/);
    expect(ctx.db.get(`SELECT images, cost_usd, estimated FROM ${ctx.db.table('ledger')}`)).toMatchObject({ images: 0, cost_usd: 0.02, estimated: 0 });
  });

  it('treats zero images as a failure and records nothing', async () => {
    fake.generateBody = { data: [], usage: { cost: 0 } };
    const ctx = mk();
    await expect(gen(ctx)).rejects.toThrow('OpenRouter returned no image; nothing was charged to the daily limit');
    expect(ctx.db.get(`SELECT COUNT(*) AS c FROM ${ctx.db.table('ledger')}`)).toMatchObject({ c: 0 });
  });

  it('drops a loosely labelled media_type instead of refusing a valid image', async () => {
    fake.generateBody = { data: [{ b64_json: png(), media_type: 'image/png; charset=binary' }], usage: { cost: 0.04 } };
    await expect(gen(mk())).resolves.toBeDefined();
  });

  it('explains a data-collection refusal', async () => {
    const ctx = mk();
    await gen(ctx).catch(() => {}); // warm the price cache so the next reply is the generate call
    fake.replies = [{ status: 404, body: { error: { code: 404, message: 'No endpoints found matching your data policy' } } }];
    await expect(gen(ctx)).rejects.toThrow(/allow_data_collection/);
  });

  it('redacts the key from errors', async () => {
    const ctx = mk();
    await gen(ctx).catch(() => {});
    fake.replies = [{ status: 400, body: { error: { code: 400, message: `bad ${KEY}` } } }];
    const err = await gen(ctx).catch((e) => e);
    expect(String(err.message)).toContain('[redacted]');
    expect(String(err.message)).not.toContain(KEY);
  });
});

function png(): string {
  return Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]).toString('base64');
}

describe('list_models', () => {
  it('returns the default first with prices, guide and spend', async () => {
    fake.models = [
      { id: 'g/other', supported_parameters: { aspect_ratios: ['1:1'] } },
      { id: 'g/img', supported_parameters: { resolutions: ['1K'] } },
    ];
    const r = await call(mk({ allowed_models: ['g/other'], prompt_guide: 'Acme/guides:img' }), 'image-generation.list_models', {});
    expect(r.models.map((m: any) => m.id)).toEqual(['g/img', 'g/other']);
    expect(r.models[0]).toMatchObject({ default: true, price_per_image_usd: 0.04, supported_parameters: { resolutions: ['1K'] } });
    expect(r.models[1].default).toBe(false);
    expect(r).toMatchObject({ listing_available: true, prompt_guide: 'Acme/guides:img', spent_today_usd: 0, daily_limit_usd: 5 });
  });

  it('works without capabilities when the listing fails', async () => {
    fake.replies = [{ status: 500, body: {} }];
    const r = await call(mk(), 'image-generation.list_models', {});
    expect(r.listing_available).toBe(false);
    expect(r.models[0].id).toBe('g/img');
    expect(r.models[0].supported_parameters).toBeUndefined();
  });
});
