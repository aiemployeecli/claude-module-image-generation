// The built bundle against the real claude-core: manifest validation, loading dist/index.js through
// core's loader (real ctx.db guard, real ActionRegistry), and one generate call end to end.
// Needs a claude-core checkout with node_modules: CLAUDE_CORE_DIR, default ../Claude. Skipped without one.
import { execFileSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { deflateSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { FakeOpenRouter, KEY } from './helpers.js';

const ROOT = resolve(import.meta.dirname, '..');
const CORE = resolve(process.env.CLAUDE_CORE_DIR ?? join(ROOT, '..', 'Claude'));
const hasCore = existsSync(join(CORE, 'src', 'modules', 'loader.ts')) && existsSync(join(CORE, 'node_modules', 'zod'));

/** A real 1x1 PNG. */
function tinyPng(): Buffer {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (b: Buffer): number => {
    let c = 0xffffffff;
    for (const x of b) c = crcTable[(c ^ x) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer): Buffer => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(crc(body));
    return Buffer.concat([len, body, sum]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0);
  ihdr.writeUInt32BE(1, 4);
  ihdr[8] = 8;
  ihdr[9] = 2; // 8-bit RGB
  const raw = Buffer.from([0, 255, 0, 0]); // filter byte + one red pixel
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0)),
  ]);
}

const price = (cost_usd: number) => [{ billable: 'output_image', unit: 'image', cost_usd }];
const actx = () => ({ job: { id: 'j1', type: 'task' }, log: () => {}, isLive: () => true });

describe.skipIf(!hasCore)('contract with claude-core', () => {
  const realFetch = globalThis.fetch;
  afterEach(() => { globalThis.fetch = realFetch; });

  it('module.json passes core\'s manifest check and fits this core\'s API', async () => {
    const { parseManifest, satisfiesCoreApi, validateModuleConfig } = await import(join(CORE, 'src/modules/manifest.ts'));
    const m = parseManifest(JSON.parse(readFileSync(join(ROOT, 'module.json'), 'utf8')));
    expect(satisfiesCoreApi(m.coreApi)).toBe(true);
    expect(validateModuleConfig(m, {})).toBeNull();
    expect(validateModuleConfig(m, { model: 'acme/img-1' })).toBeNull();
    expect(validateModuleConfig(m, {
      model: 'acme/img-1', allowed_models: ['acme/img-2'], daily_limit_usd: 2.5, max_images_per_call: 4,
      prompt_guide: 'Acme/plugins:image-guide', allow_data_collection: true,
      price_estimates_usd: [{ model: 'acme/img-2', usd_per_image: 0.04 }],
    })).toBeNull();
    expect(validateModuleConfig(m, { price_estimates_usd: [{ model: 'acme/img-2' }] })).not.toBeNull();
    expect(validateModuleConfig(m, { price_estimates_usd: { 'acme/img-2': 0.04 } })).not.toBeNull();
    expect(m.egress).toEqual([]);
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
    expect(m.version).toBe(pkg.version);
  });

  it('dist/index.js is up to date with src/', () => {
    const out = mkdtempSync(join(tmpdir(), 'ig-build-'));
    execFileSync(process.execPath, ['-e', `
      const { build } = require(${JSON.stringify(join(ROOT, 'node_modules/esbuild'))});
      build({ entryPoints: [${JSON.stringify(join(ROOT, 'src/index.ts'))}], outfile: ${JSON.stringify(join(out, 'index.js'))}, bundle: true, format: 'esm',
        platform: 'node', target: 'node22', legalComments: 'none', banner: { js: '// Built from src/ by \`npm run build\`. Do not edit by hand.' }, logLevel: 'silent' });
    `]);
    expect(readFileSync(join(out, 'index.js'), 'utf8')).toBe(readFileSync(join(ROOT, 'dist/index.js'), 'utf8'));
  });

  it('core loads dist/index.js, registers the actions, and generate runs through core\'s registry', async () => {
    const { loadModules } = await import(join(CORE, 'src/modules/loader.ts'));
    const { ActionRegistry } = await import(join(CORE, 'src/actions/registry.ts'));
    const { openDb } = await import(join(CORE, 'src/db.ts'));

    const sha = 'b'.repeat(40);
    const modulesDir = mkdtempSync(join(tmpdir(), 'ig-mods-'));
    chmodSync(modulesDir, 0o755);
    const dir = join(modulesDir, `image-generation@${sha}`);
    mkdirSync(join(dir, 'dist'), { recursive: true, mode: 0o755 });
    for (const f of ['module.json', 'package.json', 'dist/index.js']) {
      cpSync(join(ROOT, f), join(dir, f));
      chmodSync(join(dir, f), 0o644);
    }
    chmodSync(dir, 0o755);
    chmodSync(join(dir, 'dist'), 0o755);

    const png = tinyPng();
    const fake = new FakeOpenRouter();
    fake.models = [{ id: 'acme/img-1', name: 'Img 1' }];
    fake.prices['acme/img-1'] = price(0.04);
    fake.generateBody = { data: [{ b64_json: png.toString('base64'), media_type: 'image/png' }], usage: { cost: 0.04 } };
    globalThis.fetch = fake.fetch as typeof fetch;

    const db = openDb(join(mkdtempSync(join(tmpdir(), 'ig-db-')), 'state.db'));
    const registry = new ActionRegistry();
    const alerts: string[] = [];
    const res = await loadModules(
      { modules: [{ name: 'image-generation', tag: 'v0.1.0', sha, config: { model: 'acme/img-1' } }] },
      { modulesDir, registry, env: { OPENROUTER_API_KEY: KEY }, db, alert: (m: string) => { alerts.push(m); }, emit: () => {} },
    );
    expect(alerts).toEqual([]);
    expect(res.loaded).toEqual(['image-generation']);
    expect(res.egress).toEqual([]);
    expect(res.fragments[0].claudeMd).toMatch(/Image generation/);
    expect(await res.healthChecks[0].check()).toBeNull();

    const def = registry.get('image-generation.generate');
    expect(def.jobTypes).toEqual(['task', 'event']);
    expect(registry.getByMcpName('image-generation_list_models')).toBeTruthy();

    const out = await def.handler(def.input.parse({ prompt: 'a red pixel', name: 'pixel' }), actx());
    expect(out).toMatchObject({ model: 'acme/img-1', cost_usd: 0.04, estimated: false, spent_today_usd: 0.04, daily_limit_usd: 5 });
    const file = out.files[0].path as string;
    expect(file).toMatch(/pixel-1\.png$/);
    expect(readFileSync(file).equals(png)).toBe(true);
    expect(statSync(file).mode & 0o777).toBe(0o644);
    expect(statSync(dirname(file)).mode & 0o777).toBe(0o755);

    const req = fake.calls.find((c) => c.url.endsWith('/images'))!;
    expect(req.headers.authorization).toBe(`Bearer ${KEY}`);
    // Spend went through core's guarded ctx.db into the module's own table.
    const row = db.prepare('SELECT COUNT(*) AS n, SUM(cost_usd) AS usd FROM mod_image__generation_ledger').get() as { n: number; usd: number };
    expect(row).toEqual({ n: 1, usd: 0.04 });
  });

  it('every ledger statement passes core\'s ctx.db guard', async () => {
    const { createModuleDb } = await import(join(CORE, 'src/modules/loader.ts'));
    const { openDb } = await import(join(CORE, 'src/db.ts'));
    const { Ledger } = await import('../src/ledger.js');
    const db = createModuleDb(openDb(join(mkdtempSync(join(tmpdir(), 'ig-db-')), 'state.db')), 'image-generation');
    let clock = Date.UTC(2026, 11, 2, 12);
    const ledger = new Ledger(db, () => clock);
    expect(ledger.spentToday()).toBe(0);
    expect(ledger.lastPerImage('acme/img-1')).toBeNull();
    ledger.record({ jobId: 'j1', model: 'acme/img-1', images: 2, costUsd: 0.08, estimated: false });
    ledger.record({ jobId: 'j2', model: 'acme/img-1', images: 1, costUsd: 0.05, estimated: true });
    expect(ledger.spentToday()).toBeCloseTo(0.13);
    expect(ledger.lastPerImage('acme/img-1')).toBeCloseTo(0.04);
    clock += 86_400_000; // next UTC day
    expect(ledger.spentToday()).toBe(0);
    // A second Ledger on the same db reuses the existing table.
    expect(new Ledger(db, () => clock).lastPerImage('acme/img-1')).toBeCloseTo(0.04);
  });
});
