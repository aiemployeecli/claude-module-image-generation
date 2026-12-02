import { afterEach, describe, expect, it, vi } from 'vitest';
import { OpenRouterClient, OpenRouterError } from '../src/client.js';
import { FakeOpenRouter, KEY } from './helpers.js';

const errBody = (code: number, message: string, limit_source?: string) => ({ error: { code, message, ...(limit_source ? { metadata: { limit_source } } : {}) } });

function setup() {
  const fake = new FakeOpenRouter();
  const sleeps: number[] = [];
  const client = new OpenRouterClient({ key: KEY, fetch: fake.fetch as typeof fetch, sleep: async (ms) => { sleeps.push(ms); } });
  return { fake, sleeps, client };
}

describe('OpenRouterClient', () => {
  it('generate posts to /images with the bearer key and b64_json', async () => {
    const { fake, client } = setup();
    const r = await client.generate({ model: 'google/m', prompt: 'a cat' });
    expect(fake.calls).toHaveLength(1);
    const c = fake.calls[0]!;
    expect(c.url).toBe('https://openrouter.ai/api/v1/images');
    expect(c.method).toBe('POST');
    expect(c.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(c.body).toMatchObject({ model: 'google/m', prompt: 'a cat', response_format: 'b64_json' });
    expect(r.data).toEqual([{ b64_json: 'AAAA', media_type: 'image/png' }]);
    expect(r.cost).toBe(0.04);
  });

  it('cost is null when usage.cost is not a finite number', async () => {
    const { fake, client } = setup();
    fake.generateBody = { data: [], usage: { cost: 'x' } };
    expect((await client.generate({})).cost).toBeNull();
  });

  it('retries 429 honouring Retry-After, at most twice', async () => {
    const { fake, sleeps, client } = setup();
    const r429 = { status: 429, body: errBody(429, 'slow'), headers: { 'Retry-After': '2' } };
    fake.replies = [r429, r429];
    await client.generate({});
    expect(sleeps).toEqual([2000, 2000]);
    expect(fake.calls).toHaveLength(3);

    const s2 = setup();
    s2.fake.replies = [r429, r429, r429];
    const err = await s2.client.generate({}).catch((e) => e);
    expect(err).toBeInstanceOf(OpenRouterError);
    expect(err.status).toBe(429);
    expect(s2.fake.calls).toHaveLength(3);
  });

  it('retries a transient 402 but not a credits 402', async () => {
    const a = setup();
    a.fake.replies = [{ status: 402, body: errBody(402, 'busy', 'openrouter_in_flight_budget') }];
    await a.client.generate({});
    expect(a.fake.calls).toHaveLength(2);

    const b = setup();
    b.fake.replies = [{ status: 402, body: errBody(402, 'no credits', 'openrouter_credits') }];
    const err = await b.client.generate({}).catch((e) => e);
    expect(err).toBeInstanceOf(OpenRouterError);
    expect(err.status).toBe(402);
    expect(err.limitSource).toBe('openrouter_credits');
    expect(b.fake.calls).toHaveLength(1);
  });

  it('never retries 5xx or 502', async () => {
    const { fake, client } = setup();
    fake.replies = [{ status: 502, body: errBody(502, 'bad gateway') }];
    const err = await client.generate({}).catch((e) => e);
    expect(err.status).toBe(502);
    expect(fake.calls).toHaveLength(1);
  });

  it('times out after timeoutMs', async () => {
    const hang = ((_u: unknown, init?: RequestInit) =>
      new Promise((_res, rej) => init?.signal?.addEventListener('abort', () => rej(init.signal!.reason)))) as unknown as typeof fetch;
    const client = new OpenRouterClient({ key: KEY, fetch: hang, timeoutMs: 50, sleep: async () => {} });
    const err = await client.generate({}).catch((e) => e);
    expect(err).toBeInstanceOf(OpenRouterError);
    expect(err.message).toMatch(/timed out/);
  });

  it('marks a timeout as maybe billed (the request was sent)', async () => {
    const hang = ((_u: unknown, init?: RequestInit) =>
      new Promise((_res, rej) => init?.signal?.addEventListener('abort', () => rej(init.signal!.reason)))) as unknown as typeof fetch;
    const client = new OpenRouterClient({ key: KEY, fetch: hang, timeoutMs: 50, sleep: async () => {} });
    const err = await client.generate({}).catch((e) => e);
    expect(err.maybeBilled).toBe(true);
  });

  it('marks a 2xx with an unparseable body as maybe billed', async () => {
    const client = new OpenRouterClient({ key: KEY, fetch: (async () => new Response('{"data":[', { status: 200 })) as unknown as typeof fetch });
    const err = await client.generate({}).catch((e) => e);
    expect(err).toBeInstanceOf(OpenRouterError);
    expect(err.status).toBe(0);
    expect(err.maybeBilled).toBe(true);
    expect(err.message).toMatch(/unreadable response body/);
  });

  it('marks a 2xx whose body read times out as maybe billed', async () => {
    const f = (async (_u: unknown, init?: RequestInit) => new Response(new ReadableStream({
      start(c) { init?.signal?.addEventListener('abort', () => c.error(init.signal!.reason)); },
    }), { status: 200 })) as unknown as typeof fetch;
    const err = await new OpenRouterClient({ key: KEY, fetch: f, timeoutMs: 50 }).generate({}).catch((e) => e);
    expect(err.message).toMatch(/timed out/);
    expect(err.maybeBilled).toBe(true);
  });

  it('a network error before any response, or an HTTP error, is not maybe billed', async () => {
    const f = (async () => { throw new TypeError('fetch failed'); }) as unknown as typeof fetch;
    const err = await new OpenRouterClient({ key: KEY, fetch: f }).generate({}).catch((e) => e);
    expect(err.maybeBilled).toBe(false);
    const { fake, client } = setup();
    fake.replies = [{ status: 502, body: errBody(502, 'bad gateway') }];
    expect((await client.generate({}).catch((e) => e)).maybeBilled).toBe(false);
  });

  it('a negative usage.cost is null', async () => {
    const { fake, client } = setup();
    fake.generateBody = { data: [], usage: { cost: -0.01 } };
    expect((await client.generate({})).cost).toBeNull();
  });

  it('maxRetries 0 disables retries', async () => {
    const fake = new FakeOpenRouter();
    const client = new OpenRouterClient({ key: KEY, fetch: fake.fetch as typeof fetch, maxRetries: 0, sleep: async () => {} });
    fake.replies = [{ status: 429, body: errBody(429, 'slow') }];
    expect((await client.keyInfo().catch((e) => e)).status).toBe(429);
    expect(fake.calls).toHaveLength(1);
  });

  it('redacts the key from errors', async () => {
    const { fake, client } = setup();
    fake.replies = [{ status: 401, body: errBody(401, `bad key ${KEY} given`) }];
    const err = await client.generate({}).catch((e) => e);
    expect(err.message).toContain('[redacted]');
    expect(err.message).not.toContain(KEY);
    expect(client.redact(`x ${KEY} y ${KEY}`)).toBe('x [redacted] y [redacted]');
  });

  it('listModels and endpointPrices parse data', async () => {
    const { fake, client } = setup();
    fake.models = [{ id: 'google/some-model', name: 'Some', supported_parameters: { size: ['1024x1024'] } }, { id: 'acme/x' }];
    fake.prices['google/some-model'] = [{ billable: 'image', unit: 'image', cost_usd: 0.04, variant: '1k' }];
    const models = await client.listModels();
    expect(models.map((m) => m.id)).toEqual(['google/some-model', 'acme/x']);
    expect(models[0]!.supported_parameters).toEqual({ size: ['1024x1024'] });
    expect(models[1]!.supported_parameters).toEqual({});
    const prices = await client.endpointPrices('google/some-model');
    expect(prices).toEqual([{ billable: 'image', unit: 'image', cost_usd: 0.04, variant: '1k' }]);
    expect(fake.calls.at(-1)!.url).toBe('https://openrouter.ai/api/v1/images/models/google/some-model/endpoints');
  });

  it('keyInfo: 401 throws with status 401, 200 resolves', async () => {
    const { fake, client } = setup();
    await expect(client.keyInfo()).resolves.toBeUndefined();
    expect(fake.calls[0]!.url).toBe('https://openrouter.ai/api/v1/key');
    expect(fake.calls[0]!.headers.authorization).toBe(`Bearer ${KEY}`);
    fake.replies = [{ status: 401, body: errBody(401, 'nope') }];
    const err = await client.keyInfo().catch((e) => e);
    expect(err).toBeInstanceOf(OpenRouterError);
    expect(err.status).toBe(401);
  });

  describe('Retry-After', () => {
    afterEach(() => vi.restoreAllMocks());
    const wait = async (headers?: Record<string, string>) => {
      const { fake, sleeps, client } = setup();
      fake.replies = [{ status: 429, body: errBody(429, 'slow'), headers }];
      await client.generate({});
      return sleeps;
    };
    it('clamps a huge value to 30 s', async () => {
      expect(await wait({ 'Retry-After': '86400' })).toEqual([30000]);
    });
    it('accepts an HTTP-date, clamped and never negative', async () => {
      vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2030-01-01T00:00:00Z'));
      expect(await wait({ 'Retry-After': 'Tue, 01 Jan 2030 00:00:07 GMT' })).toEqual([7000]);
      expect(await wait({ 'Retry-After': 'Tue, 01 Jan 2030 01:00:00 GMT' })).toEqual([30000]);
      expect(await wait({ 'Retry-After': 'Mon, 31 Dec 2029 23:00:00 GMT' })).toEqual([0]);
    });
    it('defaults to 1 s when missing or garbage', async () => {
      expect(await wait()).toEqual([1000]);
      expect(await wait({ 'Retry-After': 'soon' })).toEqual([1000]);
    });
  });

  it('redacts the key from code and limitSource, and before truncating the message', async () => {
    const { fake, client } = setup();
    const msg = 'x'.repeat(290) + KEY;
    fake.replies = [{ status: 400, body: { error: { code: KEY, message: msg, metadata: { limit_source: KEY } } } }];
    const err = await client.generate({}).catch((e) => e);
    expect(err.code).toBe('[redacted]');
    expect(err.limitSource).toBe('[redacted]');
    expect(err.message).not.toContain(KEY.slice(0, 8));
  });

  it('endpointPrices rejects unsafe model id segments before any request', async () => {
    const { fake, client } = setup();
    for (const id of ['a/../b', '../x', 'a/./b', 'a//b', '', 'a/']) {
      await expect(client.endpointPrices(id)).rejects.toThrow(/invalid model id/);
    }
    expect(fake.calls).toHaveLength(0);
  });
});
