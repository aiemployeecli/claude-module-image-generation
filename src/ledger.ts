// Daily spending ledger (UTC day) in the module's own table.
import type { ModuleDb } from './sdk.js';

export interface LedgerEntry { jobId: string; model: string; images: number; costUsd: number; estimated: boolean }

const DAY_MS = 86_400_000;

export class Ledger {
  private readonly t: string;

  constructor(private readonly db: ModuleDb, private readonly now: () => number = Date.now) {
    this.t = db.table('ledger');
    db.run(
      `CREATE TABLE IF NOT EXISTS ${this.t} (at INTEGER NOT NULL, job_id TEXT NOT NULL, model TEXT NOT NULL, images INTEGER NOT NULL, cost_usd REAL NOT NULL, estimated INTEGER NOT NULL)`,
    );
  }

  record(e: LedgerEntry): void {
    this.db.run(
      `INSERT INTO ${this.t} (at, job_id, model, images, cost_usd, estimated) VALUES (?, ?, ?, ?, ?, ?)`,
      [this.now(), e.jobId, e.model, e.images, e.costUsd, e.estimated ? 1 : 0],
    );
  }

  /** Raw sum of cost_usd since 00:00 UTC today; callers round before comparing against limits. */
  spentToday(): number {
    const start = Math.floor(this.now() / DAY_MS) * DAY_MS;
    const row = this.db.get(`SELECT COALESCE(SUM(cost_usd), 0) AS total FROM ${this.t} WHERE at >= ?`, [start]) as { total: number } | undefined;
    return Number(row?.total ?? 0);
  }

  /** Per-image cost of the latest non-estimated row for the model, or null. */
  lastPerImage(model: string): number | null {
    const row = this.db.get(
      `SELECT cost_usd, images FROM ${this.t} WHERE model = ? AND estimated = 0 AND images > 0 ORDER BY at DESC, rowid DESC LIMIT 1`,
      [model],
    ) as { cost_usd: number; images: number } | undefined;
    return row ? row.cost_usd / row.images : null;
  }
}
