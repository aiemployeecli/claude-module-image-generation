import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import type { ActionCtx, ActionDef, ModuleCtx, ModuleDb, ModuleEvent } from '../src/sdk.js';

export const KEY = 'sk-or-test-key-123';

/** A ModuleDb over an in-memory SQLite (core uses the same prefix: mod_image__generation_). */
export function memDb(file = ':memory:'): ModuleDb & { raw: DatabaseSync } {
  const raw = new DatabaseSync(file);
  return {
    raw,
    table: (s) => `mod_image__generation_${s}`,
    run: (sql, p = []) => ({ changes: Number(raw.prepare(sql).run(...(p as never[])).changes) }),
    get: (sql, p = []) => raw.prepare(sql).get(...(p as never[])),
    all: (sql, p = []) => raw.prepare(sql).all(...(p as never[])),
  };
}

export interface TestCtx extends ModuleCtx {
  actions: Map<string, ActionDef>;
  events: ModuleEvent[];
  checks: (() => Promise<string | null>)[];
  logs: string[];
}

export function makeCtx(o: { config?: Record<string, unknown>; secrets?: Record<string, string>; db?: ModuleDb } = {}): TestCtx {
  const actions = new Map<string, ActionDef>();
  const events: ModuleEvent[] = [];
  const checks: (() => Promise<string | null>)[] = [];
  const logs: string[] = [];
  return {
    config: o.config ?? {},
    secrets: o.secrets ?? { OPENROUTER_API_KEY: KEY },
    db: o.db ?? memDb(),
    log: { info: (m) => logs.push(`info ${m}`), warn: (m) => logs.push(`warn ${m}`), error: (m) => logs.push(`error ${m}`) },
    z,
    emit: (e) => events.push(e),
    action: (d) => { actions.set(d.name, d); },
    healthCheck: (fn) => checks.push(fn),
    actions, events, checks, logs,
  };
}

export function actionCtx(o: { live?: boolean; type?: 'task' | 'event' } = {}): ActionCtx & { logs: string[] } {
  const logs: string[] = [];
  return { job: { id: 'job-1', type: o.type ?? 'task' }, log: (s) => logs.push(s), isLive: () => o.live ?? true, logs };
}

/** Run an action the way core does: validate the input with its schema first. */
export async function call(ctx: TestCtx, name: string, input: unknown, actx = actionCtx()): Promise<any> {
  const def = ctx.actions.get(name);
  if (!def) throw new Error(`no action ${name}`);
  return def.handler(def.input.parse(input), actx);
}

export interface FakeCall { url: string; method: string; headers: Record<string, string>; body: any }
export interface FakeReply { status: number; body?: unknown; headers?: Record<string, string> }

/** A fake OpenRouter: pass `.fetch` to the client. `replies` is consumed one per request, then the defaults apply. */
export class FakeOpenRouter {
  calls: FakeCall[] = [];
  models: { id: string; name?: string; supported_parameters?: Record<string, unknown> }[] = [];
  prices: Record<string, unknown[]> = {};
  generateBody: unknown = { created: 1, data: [{ b64_json: 'AAAA', media_type: 'image/png' }], usage: { cost: 0.04 } };
  replies: FakeReply[] = [];
  /** When set, answers POST /images instead of generateBody (after queued replies). */
  onImages?: (init?: RequestInit) => Promise<Response> | Response;

  fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries((init?.headers ?? {}) as Record<string, string>)) headers[k.toLowerCase()] = v;
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    this.calls.push({ url, method: init?.method ?? 'GET', headers, body });
    const next = this.replies.shift();
    if (next) return reply(next);
    const path = url.replace('https://openrouter.ai/api/v1', '');
    if (path === '/images') return this.onImages ? this.onImages(init) : reply({ status: 200, body: this.generateBody });
    if (path === '/images/models') return reply({ status: 200, body: { data: this.models } });
    if (path === '/key') return reply({ status: 200, body: { data: { label: 'k' } } });
    const m = /^\/images\/models\/(.+)\/endpoints$/.exec(path);
    if (m) {
      const id = m[1]!.split('/').map(decodeURIComponent).join('/');
      return reply({ status: 200, body: { id, endpoints: [{ provider_name: 'P', pricing: this.prices[id] ?? [] }] } });
    }
    return reply({ status: 404, body: { error: { code: 404, message: 'not found' } } });
  };
}

function reply(r: FakeReply): Response {
  return new Response(JSON.stringify(r.body ?? {}), { status: r.status, headers: { 'content-type': 'application/json', ...(r.headers ?? {}) } });
}
