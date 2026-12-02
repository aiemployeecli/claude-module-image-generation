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
