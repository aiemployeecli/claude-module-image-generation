import { describe, expect, it } from 'vitest';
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
});
