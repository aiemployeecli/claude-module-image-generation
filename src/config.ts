// Module config parsing. Model ids are trimmed but otherwise compared exactly (OpenRouter ids are case-sensitive).

export interface Config {
  model: string | null;
  allowedModels: string[];
  dailyLimitUsd: number;
  maxImagesPerCall: number;
  promptGuide: string;
  allowDataCollection: boolean;
  /** Configured USD-per-image estimates by model id, for models OpenRouter prices per token. */
  priceEstimates: Map<string, number>;
}

const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

export function parseConfig(raw: Record<string, unknown>): Config {
  const model = str(raw.model) || null;
  const allowedModels: string[] = [];
  if (Array.isArray(raw.allowed_models)) {
    for (const v of raw.allowed_models) {
      const id = str(v);
      if (id && id !== model && !allowedModels.includes(id)) allowedModels.push(id);
    }
  }
  const limit = raw.daily_limit_usd;
  const dailyLimitUsd = typeof limit === 'number' && Number.isFinite(limit) && limit >= 0 ? limit : 5;
  const n = raw.max_images_per_call;
  const maxImagesPerCall = typeof n === 'number' && Number.isFinite(n) ? Math.min(4, Math.max(1, Math.trunc(n))) : 2;
  // An array of { model, usd_per_image }: core's config schema subset has no map type (objects are strict).
  const priceEstimates = new Map<string, number>();
  if (Array.isArray(raw.price_estimates_usd)) {
    for (const e of raw.price_estimates_usd) {
      if (typeof e !== 'object' || e === null) continue;
      const id = str((e as Record<string, unknown>).model);
      const usd = (e as Record<string, unknown>).usd_per_image;
      if (id && typeof usd === 'number' && Number.isFinite(usd) && usd > 0) priceEstimates.set(id, usd);
    }
  }
  return {
    model,
    allowedModels,
    dailyLimitUsd,
    maxImagesPerCall,
    promptGuide: str(raw.prompt_guide),
    allowDataCollection: raw.allow_data_collection === true,
    priceEstimates,
  };
}

/** The default model first (when set), then the other allowed ones. */
export function permittedModels(c: Config): string[] {
  return c.model ? [c.model, ...c.allowedModels] : [...c.allowedModels];
}
