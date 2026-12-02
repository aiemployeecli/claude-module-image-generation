import { mkdtempSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { setup } from '../src/index.js';
import { FakeOpenRouter, call, actionCtx, makeCtx, memDb, KEY, type TestCtx } from './helpers.js';

const saveHold = vi.hoisted(() => ({ gate: null as Promise<void> | null }));
vi.mock('../src/output.js', async (orig) => {
  const real = await orig<typeof import('../src/output.js')>();
  return { ...real, saveImages: async (...a: Parameters<typeof real.saveImages>) => { if (saveHold.gate) await saveHold.gate; return real.saveImages(...a); } };
});

const NOW = Date.UTC(2026, 11, 2, 12, 0, 0);
const price = (cost_usd: number, variant?: string) => [{ billable: 'output_image', unit: 'image', cost_usd, ...(variant ? { variant } : {}) }];

let fake: FakeOpenRouter;
let tmpDir: string;

function mk(config: Record<string, unknown> = {}, o: { secrets?: Record<string, string>; db?: ReturnType<typeof memDb>; timeoutMs?: number } = {}): TestCtx {
  const { timeoutMs, ...rest } = o;
  const ctx = makeCtx({ config: { model: 'g/img', ...config }, ...rest });
  setup(ctx, { fetch: fake.fetch, now: () => NOW, sleep: async () => {}, tmpDir, ...(timeoutMs ? { timeoutMs } : {}) });
  return ctx;
}
const ledgerRows = (ctx: TestCtx) => ctx.db.all(`SELECT images, cost_usd, estimated FROM ${ctx.db.table('ledger')}`) as any[];
const tokenPrice = [{ billable: 'output_image', unit: 'token', cost_usd: 0.00003 }];
const enc = (t: string) => new TextEncoder().encode(t);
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

  it('refuses when no price is known, naming the config command, unless a previous cost exists', async () => {
    fake.prices = {};
    const ctx = mk();
    const err = await gen(ctx).catch((e) => e);
    expect(err.message).toContain('no price is known for g/img');
    expect(err.message).toContain('config image-generation price_estimates_usd [{"model":"g/img","usd_per_image":<USD per image>}]');
    expect(apiCalls()).toHaveLength(0);
    const db = ctx.db;
    db.run(`INSERT INTO ${db.table('ledger')} (at, job_id, model, images, cost_usd, estimated) VALUES (?, 'j', 'g/img', 1, 0.03, 0)`, [NOW - 2 * 86_400_000]);
    fake.generateBody = { data: [{ b64_json: png() }], usage: { cost: 0.03 } };
    await expect(gen(ctx)).resolves.toMatchObject({ cost_usd: 0.03 });
  });

  it('the refusal keeps estimates already configured for other models', async () => {
    fake.prices = {};
    const ctx = mk({ allowed_models: ['g/other'], price_estimates_usd: [{ model: 'g/other', usd_per_image: 0.07 }] });
    const err = await gen(ctx).catch((e) => e);
    expect(err.message).toContain('price_estimates_usd [{"model":"g/other","usd_per_image":0.07},{"model":"g/img","usd_per_image":<USD per image>}]');
  });

  it('generates with a token-priced model using the configured estimate', async () => {
    fake.prices['g/img'] = tokenPrice;
    fake.generateBody = { data: [{ b64_json: png() }] };
    const ctx = mk({ price_estimates_usd: [{ model: 'g/img', usd_per_image: 0.06 }] });
    await expect(gen(ctx)).resolves.toMatchObject({ cost_usd: 0.06, estimated: true });
  });

  it('a token-priced model without an estimate is refused', async () => {
    fake.prices['g/img'] = tokenPrice;
    await expect(gen(mk())).rejects.toThrow(/no price is known for g\/img/);
    expect(apiCalls()).toHaveLength(0);
  });

  it('estimate order: OpenRouter price, then last real cost, then config', async () => {
    const est = { price_estimates_usd: [{ model: 'g/img', usd_per_image: 0.5 }], daily_limit_usd: 0.45 };
    // OpenRouter's 0.04 wins over the configured 0.5 (which alone would exceed the limit).
    fake.generateBody = { data: [{ b64_json: png() }], usage: { cost: 0.04 } };
    await expect(gen(mk(est))).resolves.toBeDefined();
    // Without an OpenRouter price, the last real cost (0.03) wins over config.
    fake.prices = {};
    const ctx = mk(est);
    ctx.db.run(`INSERT INTO ${ctx.db.table('ledger')} (at, job_id, model, images, cost_usd, estimated) VALUES (?, 'j', 'g/img', 1, 0.03, 0)`, [NOW - 2 * 86_400_000]);
    await expect(gen(ctx)).resolves.toBeDefined();
    // Only config left: 0.5 is over the 0.45 limit.
    await expect(gen(mk(est))).rejects.toThrow(/estimated at \$0\.5/);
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

  it('records the estimate when a 200 body hangs until the timeout (maybe billed)', async () => {
    fake.onImages = (init) => new Response(new ReadableStream({
      start(c) {
        c.enqueue(enc('{"data":['));
        init?.signal?.addEventListener('abort', () => c.error(init.signal!.reason));
      },
    }), { status: 200, headers: { 'content-type': 'application/json' } });
    const ctx = mk({}, { timeoutMs: 50 });
    const err = await gen(ctx, { n: 2 }).catch((e) => e);
    expect(err.message).toMatch(/timed out/);
    expect(err.message).toContain("an estimated cost of $0.08 was counted against today's limit");
    expect(ledgerRows(ctx)).toEqual([{ images: 0, cost_usd: 0.08, estimated: 1 }]);
  });

  it('records the estimate when a 200 body is not JSON (maybe billed)', async () => {
    fake.onImages = () => new Response('{"data":[{"b64_json":"AAA', { status: 200 });
    const ctx = mk();
    const err = await gen(ctx).catch((e) => e);
    expect(err.message).toContain("an estimated cost of $0.04 was counted against today's limit");
    expect(ledgerRows(ctx)).toEqual([{ images: 0, cost_usd: 0.04, estimated: 1 }]);
  });

  it('records nothing for a network error before any response', async () => {
    fake.onImages = () => { throw new TypeError('fetch failed'); };
    const ctx = mk();
    const err = await gen(ctx).catch((e) => e);
    expect(err.message).toMatch(/fetch failed/);
    expect(err.message).not.toMatch(/counted/);
    expect(ledgerRows(ctx)).toEqual([]);
  });

  it('reserves the estimate of a call in flight against the limit, and releases it after', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    fake.onImages = async () => {
      await gate;
      return new Response(JSON.stringify({ data: [{ b64_json: png() }], usage: { cost: 0.04 } }), { status: 200 });
    };
    const ctx = mk({ daily_limit_usd: 0.1 });
    const first = gen(ctx);
    await new Promise((r) => setTimeout(r, 10)); // let the first call reach the paid POST
    await expect(gen(ctx, { n: 2 })).rejects.toThrow(/plus \$0\.04 in calls still running/);
    release();
    await expect(first).resolves.toMatchObject({ cost_usd: 0.04 });
    fake.onImages = undefined;
    fake.generateBody = { data: [{ b64_json: png() }], usage: { cost: 0.04 } };
    await expect(gen(ctx)).resolves.toBeDefined(); // 0.04 spent + 0.04 <= 0.1: the hold was released
  });

  it('keeps the hold until the cost is recorded, even while the images are being saved', async () => {
    let release!: () => void;
    saveHold.gate = new Promise<void>((r) => { release = r; });
    try {
      fake.generateBody = { data: [{ b64_json: png() }], usage: { cost: 0.04 } };
      const ctx = mk({ daily_limit_usd: 0.1 });
      const first = gen(ctx);
      await new Promise((r) => setTimeout(r, 20)); // the paid call has settled; saving is held
      expect(apiCalls()).toHaveLength(1);
      expect(ledgerRows(ctx)).toEqual([]);
      const second = gen(ctx, { n: 2 }).then(() => 'generated', (e: Error) => e.message);
      const outcome = await Promise.race([second, new Promise((r) => setTimeout(() => r('still running (not refused)'), 100))]);
      expect(outcome).toMatch(/plus \$0\.04 in calls still running/);
      release();
      await expect(first).resolves.toMatchObject({ cost_usd: 0.04 });
    } finally {
      release();
      saveHold.gate = null;
    }
  });

  it('releases the reservation when the call fails', async () => {
    fake.onImages = () => new Response(JSON.stringify({ error: { code: 502, message: 'bad gateway' } }), { status: 502 });
    const ctx = mk({ daily_limit_usd: 0.08 });
    await expect(gen(ctx)).rejects.toThrow(/502/);
    fake.onImages = undefined;
    fake.generateBody = { data: [{ b64_json: png() }, { b64_json: png() }], usage: { cost: 0.08 } };
    await expect(gen(ctx, { n: 2 })).resolves.toBeDefined();
  });

  it('refuses without calling OpenRouter when the job is no longer live', async () => {
    const ctx = mk();
    await expect(gen(ctx, {}, actionCtx({ live: false }))).rejects.toThrow(/no longer live/);
    expect(apiCalls()).toHaveLength(0);
    expect(ledgerRows(ctx)).toEqual([]);
  });

  it('treats a negative usage.cost as missing and records the estimate', async () => {
    fake.generateBody = { data: [{ b64_json: png() }], usage: { cost: -0.5 } };
    const ctx = mk();
    await expect(gen(ctx)).resolves.toMatchObject({ cost_usd: 0.04, estimated: true });
    expect(ledgerRows(ctx)).toEqual([{ images: 1, cost_usd: 0.04, estimated: 1 }]);
  });

  it('trims whitespace around the OPENROUTER_API_KEY secret', async () => {
    fake.generateBody = { data: [{ b64_json: png() }], usage: { cost: 0.04 } };
    await gen(mk({}, { secrets: { OPENROUTER_API_KEY: `  ${KEY}\n` } }));
    expect(apiCalls()[0]!.headers.authorization).toBe(`Bearer ${KEY}`);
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
    expect(r.models[0]).toMatchObject({ default: true, price_per_image_usd_max: 0.04, price_source: 'openrouter', supported_parameters: { resolutions: ['1K'] } });
    expect(r.models[0].prices).toBeUndefined();
    expect(r.models[1].default).toBe(false);
    expect(r).toMatchObject({ listing_available: true, prompt_guide: 'Acme/guides:img', spent_today_usd: 0, daily_limit_usd: 5 });
  });

  it('lists per-variant prices with the max as an upper bound', async () => {
    fake.prices['g/img'] = [...price(0.04, '1K'), ...price(0.12, '4K'), ...price(0.08, '2K')];
    const r = await call(mk(), 'image-generation.list_models', {});
    expect(r.models[0]).toMatchObject({
      price_per_image_usd_max: 0.12,
      price_source: 'openrouter',
      prices: [{ variant: '1K', usd: 0.04 }, { variant: '4K', usd: 0.12 }, { variant: '2K', usd: 0.08 }],
    });
  });

  it('marks the source of each price: last cost, config, or none', async () => {
    fake.prices = { 'g/img': tokenPrice };
    const ctx = mk({ allowed_models: ['g/conf', 'g/none'], price_estimates_usd: [{ model: 'g/conf', usd_per_image: 0.05 }, { model: 'g/img', usd_per_image: 0.9 }] });
    ctx.db.run(`INSERT INTO ${ctx.db.table('ledger')} (at, job_id, model, images, cost_usd, estimated) VALUES (?, 'j', 'g/img', 2, 0.06, 0)`, [NOW]);
    const r = await call(ctx, 'image-generation.list_models', {});
    expect(r.models.map((m: any) => [m.id, m.price_per_image_usd_max, m.price_source])).toEqual([
      ['g/img', 0.03, 'last_cost'],
      ['g/conf', 0.05, 'config'],
      ['g/none', null, null],
    ]);
  });

  it('works without capabilities when the listing fails', async () => {
    fake.replies = [{ status: 500, body: {} }];
    const r = await call(mk(), 'image-generation.list_models', {});
    expect(r.listing_available).toBe(false);
    expect(r.models[0].id).toBe('g/img');
    expect(r.models[0].supported_parameters).toBeUndefined();
  });
});
