// The subset of claude-core's module SDK this module uses, copied (types only) from
// claude-core src/modules/sdk.ts, src/actions/registry.ts and src/actions/types.ts (coreApi 1.0.0).
// Core passes the real objects to register(ctx); nothing here exists at runtime.
import type { z } from 'zod';

export type JobType = 'task' | 'slack_reply' | 'playbook_draft' | 'log_query' | 'event';

export interface ActionCtx {
  job: { id: string; type: JobType };
  /** Record a human-readable summary of what the action did (the action log row's detail). */
  log: (summary: string) => void;
  /** True while this job's token still resolves; side-effecting handlers check it right before acting. */
  isLive(): boolean;
}

export interface ActionDef<I = any> {
  name: string;
  description: string;
  input: z.ZodType<I>;
  jobTypes: JobType[];
  handler(input: I, ctx: ActionCtx): Promise<unknown>;
}

export interface ModuleDb {
  table(suffix: string): string;
  run(sql: string, params?: unknown[]): { changes: number };
  get(sql: string, params?: unknown[]): unknown;
  all(sql: string, params?: unknown[]): unknown[];
}

export interface ModuleLog {
  info(msg: string, extra?: Record<string, unknown>): void;
  warn(msg: string, extra?: Record<string, unknown>): void;
  error(msg: string, extra?: Record<string, unknown>): void;
}

export interface ModuleEvent {
  type: string;
  payload: unknown;
}

export interface ModuleCtx {
  config: Record<string, unknown>;
  secrets: Record<string, string>;
  db: ModuleDb;
  log: ModuleLog;
  z: typeof z;
  emit(event: ModuleEvent): void;
  action(def: ActionDef): void;
  healthCheck(fn: () => Promise<string | null>): void;
}
