// claude-module-image-generation: image generation through OpenRouter for an AI employee.
// Entry point loaded by claude-core: register(ctx) wires the actions and the health check.
import { tmpdir } from 'node:os';
import { buildActions } from './actions.js';
import { OpenRouterClient, OpenRouterError } from './client.js';
import { parseConfig, permittedModels } from './config.js';
import { Ledger } from './ledger.js';
import { cleanOldOutputs } from './output.js';
import { Pricing } from './pricing.js';
import type { ModuleCtx } from './sdk.js';

const HEALTH_TTL_MS = 5 * 60_000;
const DAY_MS = 86_400_000;

export interface Seams {
  fetch?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  tmpDir?: string;
}

/** Build everything register() needs. Exported for tests; core only calls register(). */
export function setup(ctx: ModuleCtx, seams: Seams = {}): { health(): Promise<string | null> } {
  const now = seams.now ?? Date.now;
  const tmpDir = seams.tmpDir ?? tmpdir();
  const key = ctx.secrets.OPENROUTER_API_KEY ?? '';
  const config = parseConfig(ctx.config ?? {});
  const client = new OpenRouterClient({
    key,
    ...(seams.fetch ? { fetch: seams.fetch } : {}),
    ...(seams.sleep ? { sleep: seams.sleep } : {}),
  });
  const ledger = new Ledger(ctx.db, now);
  const pricing = new Pricing(client, now);

  for (const def of buildActions(ctx.z, { config, client, ledger, pricing, tmpDir, now, log: ctx.log, hasKey: !!key })) ctx.action(def);
  void cleanOldOutputs(tmpDir, DAY_MS, now()).catch(() => {});

  let cached: { at: number; value: string | null } | null = null;
  async function probe(): Promise<string | null> {
    try {
      await client.keyInfo();
    } catch (e) {
      if (e instanceof OpenRouterError && (e.status === 401 || e.status === 403)) return 'OpenRouter rejected OPENROUTER_API_KEY';
      // Other failures (network, 5xx) are not a key problem; fall through to the model check.
    }
    try {
      const offered = new Set((await client.listModels()).map((m) => m.id));
      const missing = permittedModels(config).filter((id) => !offered.has(id));
      if (missing.length) return `model not offered by OpenRouter's image API: ${missing.map((m) => client.redact(m)).join(', ')}`;
    } catch (e) {
      if (e instanceof OpenRouterError && (e.status === 401 || e.status === 403)) return 'OpenRouter rejected OPENROUTER_API_KEY';
    }
    return null;
  }

  async function health(): Promise<string | null> {
    if (!key) return 'OPENROUTER_API_KEY is not set: fly secrets set OPENROUTER_API_KEY=... -a <app>';
    if (!config.model) return 'no model configured: config image-generation model "<id>"';
    if (!cached || now() - cached.at >= HEALTH_TTL_MS) cached = { at: now(), value: await probe() };
    if (cached.value) return cached.value;
    const spent = Math.round(ledger.spentToday() * 1e6) / 1e6;
    if (config.dailyLimitUsd > 0 && spent >= config.dailyLimitUsd) {
      return `daily limit reached ($${spent.toFixed(2)} of $${config.dailyLimitUsd.toFixed(2)} today)`;
    }
    return null;
  }

  ctx.healthCheck(health);
  return { health };
}

export async function register(ctx: ModuleCtx): Promise<void> {
  setup(ctx);
}
