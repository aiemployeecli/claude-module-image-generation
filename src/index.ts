// claude-module-image-generation: image generation through OpenRouter for an AI employee.
// Entry point loaded by claude-core: register(ctx) wires the actions and the health check.
import { tmpdir } from 'node:os';
import { buildActions, estimatePerImageDetailed } from './actions.js';
import { OpenRouterClient, OpenRouterError } from './client.js';
import { parseConfig, permittedModels } from './config.js';
import { Ledger } from './ledger.js';
import { cleanOldOutputs } from './output.js';
import { Pricing } from './pricing.js';
import type { ModuleCtx } from './sdk.js';

const HEALTH_TTL_MS = 5 * 60_000;
/** Core gives a health check 30 s (and the `modules` command 5 s), so the probe gets its own short, retry-free client. */
const PROBE_TIMEOUT_MS = 10_000;
/** The whole probe (key check, model list, price lookups) must finish within this; core allows a health check 30 s. */
const PROBE_DEADLINE_MS = 20_000;
const DAY_MS = 86_400_000;

export interface Seams {
  fetch?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  tmpDir?: string;
  /** Request timeout for the action client (default 120 s). */
  timeoutMs?: number;
  /** Overall deadline for one health probe (default 20 s). */
  probeDeadlineMs?: number;
}

/** Build everything register() needs. Exported for tests; core only calls register(). */
export function setup(ctx: ModuleCtx, seams: Seams = {}): { health(): Promise<string | null> } {
  const now = seams.now ?? Date.now;
  const tmpDir = seams.tmpDir ?? tmpdir();
  const key = (ctx.secrets.OPENROUTER_API_KEY ?? '').trim();
  const config = parseConfig(ctx.config ?? {});
  const client = new OpenRouterClient({
    key,
    ...(seams.fetch ? { fetch: seams.fetch } : {}),
    ...(seams.sleep ? { sleep: seams.sleep } : {}),
    ...(seams.timeoutMs ? { timeoutMs: seams.timeoutMs } : {}),
  });
  const probeClient = new OpenRouterClient({
    key,
    timeoutMs: PROBE_TIMEOUT_MS,
    maxRetries: 0,
    ...(seams.fetch ? { fetch: seams.fetch } : {}),
  });
  const ledger = new Ledger(ctx.db, now);
  const pricing = new Pricing(client, now);
  const probePricing = new Pricing(probeClient, now);

  for (const def of buildActions(ctx.z, { config, client, ledger, pricing, tmpDir, now, log: ctx.log, hasKey: !!key })) ctx.action(def);
  void cleanOldOutputs(tmpDir, DAY_MS, now()).catch(() => {});

  const isAuth = (e: unknown): boolean => e instanceof OpenRouterError && (e.status === 401 || e.status === 403);
  /** A short reason for a failed probe call: the HTTP status, or the timeout / network error. */
  const reason = (e: unknown): string => {
    if (e instanceof OpenRouterError && e.status > 0) return `HTTP ${e.status}`;
    const m = e instanceof Error ? e.message : String(e);
    return probeClient.redact(m.replace(/^openrouter \S+ \S+: /, '')).slice(0, 200);
  };

  // A single failed probe is often a blip; report OpenRouter trouble only after two in a row.
  let failStreak = 0;
  const failed = (msg: string): string | null => (++failStreak >= 2 ? msg : null);

  let cached: { at: number; value: string | null } | null = null;

  async function probe(): Promise<string | null> {
    try {
      await probeClient.keyInfo();
    } catch (e) {
      if (isAuth(e)) { failStreak = 0; return 'OpenRouter rejected OPENROUTER_API_KEY'; }
      return failed(`OpenRouter is unreachable (${reason(e)})`);
    }
    let offered: Set<string>;
    try {
      offered = new Set((await probeClient.listModels()).map((m) => m.id));
    } catch (e) {
      if (isAuth(e)) { failStreak = 0; return 'OpenRouter rejected OPENROUTER_API_KEY'; }
      return failed(`OpenRouter image model listing unavailable (${reason(e)})`);
    }
    failStreak = 0;
    const permitted = permittedModels(config);
    const missing = permitted.filter((id) => !offered.has(id));
    if (missing.length) return `model not offered by OpenRouter's image API: ${missing.map((m) => client.redact(m)).join(', ')}`;
    const checked = await Promise.all(
      permitted.map(async (id) => ({ id, ...(await estimatePerImageDetailed({ pricing: probePricing, ledger, config }, id)) })),
    );
    const unpriced = checked.filter((c) => c.estimate === null && !c.lookupFailed).map((c) => c.id);
    const unknown = checked.filter((c) => c.estimate === null && c.lookupFailed).map((c) => c.id);
    const parts: string[] = [];
    if (unpriced.length) {
      parts.push(
        `no price known for ${unpriced.join(', ')}: generate will refuse until you set ` +
          `config image-generation price_estimates_usd [${unpriced.map((id) => `{"model":${JSON.stringify(id)},"usd_per_image":<USD>}`).join(',')}] ` +
          '(keep any estimates already set)',
      );
    }
    if (unknown.length) {
      parts.push(`OpenRouter's price lookup is temporarily unavailable for ${unknown.join(', ')}, so their price can't be confirmed right now (it is retried at the next health check)`);
    }
    return parts.length ? client.redact(parts.join('; ')) : null;
  }

  /** One probe at a time: concurrent health calls share it. Bounded by an overall deadline. */
  let inflight: Promise<string | null> | null = null;
  const deadlineMs = seams.probeDeadlineMs ?? PROBE_DEADLINE_MS;
  function sharedProbe(): Promise<string | null> {
    inflight ??= (async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const deadline = new Promise<string | null>((resolve) => {
        timer = setTimeout(() => resolve(`OpenRouter health check timed out after ${deadlineMs / 1000} s`), deadlineMs);
      });
      try {
        return await Promise.race([probe().catch((e) => `OpenRouter health check failed (${reason(e)})`), deadline]);
      } finally {
        clearTimeout(timer);
        inflight = null;
      }
    })();
    return inflight;
  }

  async function health(): Promise<string | null> {
    if (!key) return 'OPENROUTER_API_KEY is not set: fly secrets set OPENROUTER_API_KEY=... -a <app>';
    if (!config.model) return 'no model configured: config image-generation model "<id>"';
    if (config.dailyLimitUsd === 0) return 'image generation is turned off (daily_limit_usd is 0)';
    if (!cached || now() - cached.at >= HEALTH_TTL_MS) { const value = await sharedProbe(); cached = { at: now(), value }; }
    if (cached.value) return cached.value;
    const spent = Math.round(ledger.spentToday() * 1e6) / 1e6;
    if (spent >= config.dailyLimitUsd) {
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
