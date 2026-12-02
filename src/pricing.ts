// Per-image output price lookup with a 1-hour per-model cache.
import type { OpenRouterClient } from './client.js';

const TTL_MS = 3_600_000;

export class Pricing {
  private readonly cache = new Map<string, { at: number; value: Awaited<ReturnType<OpenRouterClient['endpointPrices']>> | null }>();

  constructor(
    private readonly client: Pick<OpenRouterClient, 'endpointPrices'>,
    private readonly now: () => number = Date.now,
  ) {}

  /** Highest per-image output price (preferring the resolution's variant when present), or null. */
  async perImage(model: string, resolution?: string): Promise<number | null> {
    let hit = this.cache.get(model);
    if (!hit || this.now() - hit.at >= TTL_MS) {
      try {
        hit = { at: this.now(), value: await this.client.endpointPrices(model) };
        this.cache.set(model, hit);
      } catch {
        return null; // failures are not cached
      }
    }
    const imgs = (hit.value ?? []).filter((p) => p.unit === 'image' && p.billable === 'output_image');
    if (imgs.length === 0) return null;
    const want = resolution?.toLowerCase();
    const matching = want ? imgs.filter((p) => p.variant?.toLowerCase() === want) : [];
    const pool = matching.length > 0 ? matching : imgs;
    return Math.max(...pool.map((p) => p.cost_usd));
  }
}
