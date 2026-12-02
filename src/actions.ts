// The two actions the agent calls: generate (guarded by model allow-list, daily limit and price estimate) and list_models.
import type { z as Z } from 'zod';
import { OpenRouterClient, OpenRouterError, type ImageItem, type ModelInfo } from './client.js';
import { permittedModels, type Config } from './config.js';
import type { Ledger } from './ledger.js';
import { cleanOldOutputs, saveImages } from './output.js';
import type { Pricing } from './pricing.js';

export type PriceSource = 'openrouter' | 'last_cost' | 'config';
export interface PriceEstimate { usd: number; source: PriceSource }

/**
 * The per-image price used to check the daily limit: OpenRouter's per-image price, else the last real
 * cost seen for the model, else the configured estimate (for models OpenRouter prices per token).
 */
export async function estimatePerImage(
  d: { pricing: Pricing; ledger: Ledger; config: Config },
  model: string,
  resolution?: string,
): Promise<PriceEstimate | null> {
  return (await estimatePerImageDetailed(d, model, resolution)).estimate;
}

/** Like estimatePerImage, plus whether OpenRouter's price lookup failed (so a missing estimate may be temporary). */
export async function estimatePerImageDetailed(
  d: { pricing: Pricing; ledger: Ledger; config: Config },
  model: string,
  resolution?: string,
): Promise<{ estimate: PriceEstimate | null; lookupFailed: boolean }> {
  const listed = await d.pricing.lookup(model, resolution);
  if (listed.usd !== null) return { estimate: { usd: listed.usd, source: 'openrouter' }, lookupFailed: false };
  const last = d.ledger.lastPerImage(model);
  if (last !== null) return { estimate: { usd: last, source: 'last_cost' }, lookupFailed: listed.failed };
  const conf = d.config.priceEstimates.get(model);
  if (conf !== undefined) return { estimate: { usd: conf, source: 'config' }, lookupFailed: listed.failed };
  return { estimate: null, lookupFailed: listed.failed };
}

/** The exact config command that adds an estimate for `model`, keeping the estimates already set. */
export function setEstimateCommand(config: Config, model: string): string {
  const keep = [...config.priceEstimates].filter(([m]) => m !== model).map(([m, usd]) => JSON.stringify({ model: m, usd_per_image: usd }));
  return `config image-generation price_estimates_usd [${[...keep, `{"model":${JSON.stringify(model)},"usd_per_image":<USD per image>}`].join(',')}]`;
}
import type { ActionDef, ModuleLog } from './sdk.js';

const JOB_TYPES: ActionDef['jobTypes'] = ['task', 'event'];
const DAY_MS = 86_400_000;
const ASPECTS = ['1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3', '4:5', '5:4', '21:9', '9:21', '1:2', '2:1', 'auto'] as const;
const RESOLUTIONS = ['512', '768', '1K', '1.5K', '2K', '4K'] as const;

export interface ActionDeps {
  config: Config;
  client: OpenRouterClient;
  ledger: Ledger;
  pricing: Pricing;
  tmpDir: string;
  now: () => number;
  log: ModuleLog;
  /** True when OPENROUTER_API_KEY is present. */
  hasKey: boolean;
}

interface GenerateInput {
  prompt: string;
  model?: string;
  aspect_ratio?: (typeof ASPECTS)[number];
  resolution?: (typeof RESOLUTIONS)[number];
  output_format?: 'png' | 'jpeg' | 'webp';
  background?: 'auto' | 'transparent' | 'opaque';
  quality?: 'auto' | 'low' | 'medium' | 'high';
  n?: number;
  name?: string;
}

const round6 = (x: number): number => Math.round(x * 1e6) / 1e6;
const usd = (x: number): string => `$${round6(x)}`;
const PLAIN_TYPE = /^image\/(png|jpeg|webp)$/;

export function buildActions(z: typeof Z, deps: ActionDeps): ActionDef[] {
  const { config, client, ledger, pricing, tmpDir, now, log } = deps;
  const hasKey = deps.hasKey;
  /** Estimated cost of paid calls in flight in this process, counted against the limit until they settle. */
  let reserved = 0;

  const generate: ActionDef<GenerateInput> = {
    name: 'image-generation.generate',
    description:
      'Generate one or more images from a text prompt through OpenRouter. Saves each image as a file in a fresh folder and returns the absolute paths ' +
      '(copy them where you need them right away), the model, the cost and today\'s spend against the daily limit. Each image costs money. ' +
      'Do not put personal data or confidential details in the prompt.',
    input: z.object({
      prompt: z.string().min(1).max(4000).describe('Full description of the image'),
      model: z.string().min(1).max(200).optional().describe('Default: the configured default model; see list_models'),
      aspect_ratio: z.enum(ASPECTS).optional().describe('Default 1:1'),
      resolution: z.enum(RESOLUTIONS).optional(),
      output_format: z.enum(['png', 'jpeg', 'webp']).optional().describe('Default png'),
      background: z.enum(['auto', 'transparent', 'opaque']).optional().describe('transparent needs png or webp'),
      quality: z.enum(['auto', 'low', 'medium', 'high']).optional(),
      n: z.number().int().min(1).optional().describe('Number of images (default 1, limited by the module config)'),
      name: z.string().regex(/^[a-z0-9-]{1,60}$/).optional().describe('Short slug used in the file names'),
    }),
    jobTypes: JOB_TYPES,
    async handler(input, ctx) {
      if (!hasKey) throw new Error('OPENROUTER_API_KEY is not set');
      const model = input.model ?? config.model;
      if (!model) throw new Error('no model is configured: set one with config image-generation model "<id>"');
      const permitted = permittedModels(config);
      if (!permitted.includes(model)) {
        throw new Error(`model ${client.redact(model)} is not permitted; use one of: ${permitted.join(', ') || '(none configured)'}`);
      }
      const n = input.n ?? 1;
      if (n > config.maxImagesPerCall) throw new Error(`n is ${n} but at most ${config.maxImagesPerCall} images are allowed per call`);
      if (input.background === 'transparent' && input.output_format === 'jpeg') {
        throw new Error('a transparent background needs output_format png or webp (jpeg cannot be transparent)');
      }
      if (config.dailyLimitUsd === 0) throw new Error('image generation is turned off (daily limit is 0)');

      await cleanOldOutputs(tmpDir, DAY_MS, now());

      const est = await estimatePerImage({ pricing, ledger, config }, model, input.resolution);
      if (est === null) {
        throw new Error(
          `no price is known for ${client.redact(model)} (OpenRouter lists no per-image price and there is no earlier cost or configured estimate), ` +
            `so the daily limit can't be checked; generation is refused. Ask your team to set an estimate: ${client.redact(setEstimateCommand(config, model))}`,
        );
      }
      const estimate = est.usd;
      const spent = ledger.spentToday();
      if (round6(spent + reserved + estimate * n) > round6(config.dailyLimitUsd)) {
        throw new Error(
          `daily limit would be exceeded: ${usd(spent)} spent today${reserved > 0 ? ` (plus ${usd(reserved)} in calls still running)` : ''}, limit ${usd(config.dailyLimitUsd)}, ` +
            `this request is estimated at ${usd(estimate * n)}; the limit resets at 00:00 UTC`,
        );
      }

      const body: Record<string, unknown> = {
        model,
        prompt: input.prompt,
        n,
        aspect_ratio: input.aspect_ratio ?? '1:1',
        response_format: 'b64_json',
        ...(input.resolution ? { resolution: input.resolution } : {}),
        ...(input.output_format ? { output_format: input.output_format } : {}),
        ...(input.background ? { background: input.background } : {}),
        ...(input.quality ? { quality: input.quality } : {}),
        ...(config.allowDataCollection ? {} : { provider: { data_collection: 'deny' } }),
      };

      const hold = estimate * n;
      reserved += hold; // synchronously after the check, so concurrent calls see each other
      // The hold stays until the cost is in the ledger (or nothing was billed), on every path.
      try {
        let result;
        try {
          if (!ctx.isLive()) throw new Error('this job is no longer live, so no image was generated and nothing was charged');
          result = await client.generate(body);
        } catch (e) {
          const msg = client.redact(e instanceof Error ? e.message : String(e));
          if (e instanceof OpenRouterError && e.maybeBilled) {
            // The request reached OpenRouter but its answer couldn't be read: assume it was billed.
            ledger.record({ jobId: ctx.job.id, model, images: 0, costUsd: hold, estimated: true });
            throw new Error(
              client.redact(`${msg}. OpenRouter may have billed this request, so an estimated cost of ${usd(hold)} was counted against today's limit.`),
            );
          }
          if (
            e instanceof OpenRouterError && e.status >= 400 && e.status < 500 && !config.allowDataCollection &&
            /no (allowed |qualifying |available )?(provider|endpoint)|data[ _-]?(policy|collection)/i.test(msg)
          ) {
            throw new Error(`${msg}; no provider qualifies while data collection is denied: set config image-generation allow_data_collection true or choose another model`);
          }
          throw new Error(msg);
        }
        if (result.data.length === 0) {
          if (result.cost !== null && result.cost > 0) {
            ledger.record({ jobId: ctx.job.id, model, images: 0, costUsd: result.cost, estimated: false });
            throw new Error(`OpenRouter returned no image; its reported cost of ${usd(result.cost)} was counted against today's limit`);
          }
          throw new Error('OpenRouter returned no image; nothing was charged to the daily limit');
        }

        const items: ImageItem[] = result.data.map((d) => ({
          ...(d.b64_json !== undefined ? { b64_json: d.b64_json } : {}),
          ...(d.media_type && PLAIN_TYPE.test(d.media_type) ? { media_type: d.media_type } : {}),
        }));
        let saved;
        try {
          saved = await saveImages(items, { ...(input.name ? { name: input.name } : {}), tmpDir });
        } catch (e) {
          // OpenRouter already billed for these images, so the spend still counts.
          const estimatedSave = result.cost === null;
          const billed = result.cost ?? estimate * result.data.length;
          ledger.record({ jobId: ctx.job.id, model, images: 0, costUsd: billed, estimated: estimatedSave });
          throw new Error(
            client.redact(`${e instanceof Error ? e.message : String(e)} The images couldn't be used; their cost (${usd(billed)}${estimatedSave ? ', estimated' : ''}) was counted against today's limit.`),
          );
        }

        const estimated = result.cost === null;
        const cost = result.cost ?? estimate * saved.files.length;
        ledger.record({ jobId: ctx.job.id, model, images: saved.files.length, costUsd: cost, estimated });
        ctx.log(client.redact(`generated ${saved.files.length} image(s) with ${model} for ${usd(cost)}${estimated ? ' (estimated)' : ''}: ${input.prompt.slice(0, 200)}`));
        return {
          files: saved.files,
          model,
          cost_usd: cost,
          estimated,
          spent_today_usd: ledger.spentToday(),
          daily_limit_usd: config.dailyLimitUsd,
        };
      } finally {
        reserved = Math.max(0, reserved - hold);
      }
    },
  };

  const listModels: ActionDef<Record<string, never>> = {
    name: 'image-generation.list_models',
    description:
      'List the image models you may use (the default first) with what each supports and its price per image (price_per_image_usd_max is the highest price OpenRouter lists across resolutions when price_source is openrouter, otherwise the last real cost or the configured estimate; ' +
      'prices, when present, gives the price per resolution variant), plus today\'s spend and the daily limit. ' +
      'Also returns prompt_guide: where the team keeps prompt-writing guidance, if any.',
    input: z.object({}),
    jobTypes: JOB_TYPES,
    async handler() {
      if (!hasKey) throw new Error('OPENROUTER_API_KEY is not set');
      let listing: ModelInfo[] | null = null;
      try {
        listing = await client.listModels();
      } catch (e) {
        log.warn(`image model listing unavailable: ${client.redact(e instanceof Error ? e.message : String(e))}`);
      }
      const models = [];
      for (const id of permittedModels(config)) {
        const info = listing?.find((m) => m.id === id);
        const est = await estimatePerImage({ pricing, ledger, config }, id);
        const variants = est?.source === 'openrouter' ? await pricing.variants(id) : [];
        models.push({
          id,
          default: id === config.model,
          ...(info ? { supported_parameters: info.supported_parameters } : {}),
          // The highest listed price across resolutions (openrouter), or the last cost / configured estimate (not a strict maximum).
          price_per_image_usd_max: est?.usd ?? null,
          price_source: est?.source ?? null,
          ...(variants.length > 0 ? { prices: variants } : {}),
        });
      }
      return {
        models,
        listing_available: listing !== null,
        prompt_guide: config.promptGuide,
        spent_today_usd: ledger.spentToday(),
        daily_limit_usd: config.dailyLimitUsd,
      };
    },
  };

  return [generate, listModels];
}
