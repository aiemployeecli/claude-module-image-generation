// Module config parsing. Model ids are trimmed but otherwise compared exactly (OpenRouter ids are case-sensitive).

export interface Config {
  model: string | null;
  allowedModels: string[];
  dailyLimitUsd: number;
  maxImagesPerCall: number;
  promptGuide: string;
  allowDataCollection: boolean;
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
  return {
    model,
    allowedModels,
    dailyLimitUsd,
    maxImagesPerCall,
    promptGuide: str(raw.prompt_guide),
    allowDataCollection: raw.allow_data_collection === true,
  };
}

/** The default model first (when set), then the other allowed ones. */
export function permittedModels(c: Config): string[] {
  return c.model ? [c.model, ...c.allowedModels] : [...c.allowedModels];
}
