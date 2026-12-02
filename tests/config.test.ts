import { describe, expect, it } from 'vitest';
import { parseConfig, permittedModels } from '../src/config.js';

describe('parseConfig', () => {
  it('has defaults', () => {
    expect(parseConfig({})).toEqual({ model: null, allowedModels: [], dailyLimitUsd: 5, maxImagesPerCall: 2, promptGuide: '', allowDataCollection: false });
  });

  it('trims and dedupes models', () => {
    const c = parseConfig({ model: ' a/b ', allowed_models: ['a/b', ' c/d ', 'c/d', ''] });
    expect(c.model).toBe('a/b');
    expect(c.allowedModels).toEqual(['c/d']);
  });

  it('treats an empty or non-string model as none', () => {
    expect(parseConfig({ model: '   ' }).model).toBeNull();
    expect(parseConfig({ model: 7 }).model).toBeNull();
  });

  it('compares model ids exactly: case is kept, only whitespace is trimmed', () => {
    const c = parseConfig({ model: ' Google/Gemini ', allowed_models: ['google/gemini', 'Google/Gemini'] });
    expect(c.model).toBe('Google/Gemini');
    expect(c.allowedModels).toEqual(['google/gemini']);
    expect(permittedModels(c)).toEqual(['Google/Gemini', 'google/gemini']);
  });

  it('ignores a non-array allowed_models and non-string entries', () => {
    expect(parseConfig({ allowed_models: 'x/y' }).allowedModels).toEqual([]);
    expect(parseConfig({ allowed_models: ['x/y', 3, null] }).allowedModels).toEqual(['x/y']);
  });

  it('clamps max_images_per_call to 1-4', () => {
    expect(parseConfig({ max_images_per_call: 9 }).maxImagesPerCall).toBe(4);
    expect(parseConfig({ max_images_per_call: 0 }).maxImagesPerCall).toBe(1);
    expect(parseConfig({ max_images_per_call: 3 }).maxImagesPerCall).toBe(3);
    expect(parseConfig({ max_images_per_call: 'x' }).maxImagesPerCall).toBe(2);
  });

  it('daily_limit_usd: negative or non-number is 5, zero stays 0', () => {
    expect(parseConfig({ daily_limit_usd: -1 }).dailyLimitUsd).toBe(5);
    expect(parseConfig({ daily_limit_usd: 0 }).dailyLimitUsd).toBe(0);
    expect(parseConfig({ daily_limit_usd: '3' }).dailyLimitUsd).toBe(5);
    expect(parseConfig({ daily_limit_usd: Number.NaN }).dailyLimitUsd).toBe(5);
    expect(parseConfig({ daily_limit_usd: 2.5 }).dailyLimitUsd).toBe(2.5);
  });

  it('reads prompt_guide and allow_data_collection', () => {
    const c = parseConfig({ prompt_guide: '  flat vector style  ', allow_data_collection: true });
    expect(c.promptGuide).toBe('flat vector style');
    expect(c.allowDataCollection).toBe(true);
    expect(parseConfig({ allow_data_collection: 'yes' }).allowDataCollection).toBe(false);
  });
});

describe('permittedModels', () => {
  it('lists the default first, then allowed', () => {
    expect(permittedModels(parseConfig({ model: 'a/b', allowed_models: ['c/d', 'e/f'] }))).toEqual(['a/b', 'c/d', 'e/f']);
  });
  it('is just the allowed list when there is no default', () => {
    expect(permittedModels(parseConfig({ allowed_models: ['c/d'] }))).toEqual(['c/d']);
  });
});
