// Per-image output price lookup with a 1-hour per-model cache.
import type { OpenRouterClient, PriceEntry } from './client.js';

const TTL_MS = 3_600_000;

export interface VariantPrice { variant: string; usd: number }

export class Pricing {
  private readonly cache = new Map<string, { at: number; value: PriceEntry[] }>();

  constructor(
    private readonly client: Pick<OpenRouterClient, 'endpointPrices'>,
    private readonly now: () => number = Date.now,
  ) {}

  /** The model's per-image output price entries, or null when the lookup fails (failures are not cached). */
  private async imageEntries(model: string): Promise<PriceEntry[] | null> {
    let hit = this.cache.get(model);
    if (!hit || this.now() - hit.at >= TTL_MS) {
      try {
        hit = { at: this.now(), value: await this.client.endpointPrices(model) };
        this.cache.set(model, hit);
      } catch {
        return null;
      }
    }
    return hit.value.filter((p) => p.unit === 'image' && p.billable === 'output_image');
  }

  /**
   * Highest per-image output price (preferring the resolution's variant when present). `usd` is null when none is
   * listed; `failed` tells a failed lookup (network, 5xx, timeout) apart from a successful one with no per-image entry.
   */
  async lookup(model: string, resolution?: string): Promise<{ usd: number | null; failed: boolean }> {
    const imgs = await this.imageEntries(model);
    if (!imgs) return { usd: null, failed: true };
    if (imgs.length === 0) return { usd: null, failed: false };
    const want = resolution?.toLowerCase();
    const matching = want ? imgs.filter((p) => p.variant?.toLowerCase() === want) : [];
    const pool = matching.length > 0 ? matching : imgs;
    return { usd: Math.max(...pool.map((p) => p.cost_usd)), failed: false };
  }

  /** Highest per-image output price (preferring the resolution's variant when present), or null. */
  async perImage(model: string, resolution?: string): Promise<number | null> {
    return (await this.lookup(model, resolution)).usd;
  }

  /** Per-variant per-image prices (highest per variant), empty when OpenRouter lists no variants. */
  async variants(model: string): Promise<VariantPrice[]> {
    const best = new Map<string, number>();
    for (const p of (await this.imageEntries(model)) ?? []) {
      if (p.variant === undefined) continue;
      best.set(p.variant, Math.max(best.get(p.variant) ?? 0, p.cost_usd));
    }
    return [...best].map(([variant, usd]) => ({ variant, usd }));
  }
}
