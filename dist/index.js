// Built from src/ by `npm run build`. Do not edit by hand.

// src/index.ts
import { tmpdir as tmpdir2 } from "node:os";

// src/client.ts
var BASE = "https://openrouter.ai/api/v1";
var MAX_RETRIES = 2;
var REQUEST_TIMEOUT_MS = 12e4;
var IN_FLIGHT = "openrouter_in_flight_budget";
var OpenRouterError = class extends Error {
  constructor(message, status, code, limitSource) {
    super(message);
    this.status = status;
    this.code = code;
    this.limitSource = limitSource;
    this.name = "OpenRouterError";
  }
  status;
  code;
  limitSource;
};
var errText = (e) => e instanceof Error ? e.message : String(e);
var isObj = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
function retryDelayMs(h) {
  const MAX_MS = 3e4;
  if (h === null || h.trim() === "") return 1e3;
  const secs = Number(h);
  if (Number.isFinite(secs)) return secs > 0 ? Math.min(secs * 1e3, MAX_MS) : 1e3;
  const at = Date.parse(h);
  if (Number.isNaN(at)) return 1e3;
  return Math.min(Math.max(at - Date.now(), 0), MAX_MS);
}
var OpenRouterClient = class {
  key;
  fetchFn;
  sleep;
  timeoutMs;
  constructor(o) {
    this.key = o.key;
    this.fetchFn = o.fetch ?? globalThis.fetch;
    this.sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.timeoutMs = o.timeoutMs ?? REQUEST_TIMEOUT_MS;
  }
  /** Replace every occurrence of the key in text that might reach a log, an error or Claude. */
  redact(s) {
    return this.key ? s.split(this.key).join("[redacted]") : s;
  }
  async request(method, path, body) {
    for (let attempt = 0; ; attempt++) {
      const fail = (err) => {
        const name = err?.name;
        const why = name === "TimeoutError" || name === "AbortError" ? `timed out after ${this.timeoutMs}ms` : errText(err);
        throw new OpenRouterError(this.redact(`openrouter ${method} ${path}: ${why}`), 0);
      };
      let res;
      try {
        res = await this.fetchFn(BASE + path, {
          method,
          headers: { Authorization: `Bearer ${this.key}`, "Content-Type": "application/json" },
          body: body === void 0 ? void 0 : JSON.stringify(body),
          signal: AbortSignal.timeout(this.timeoutMs)
          // also bounds reading the body
        });
      } catch (err) {
        return fail(err);
      }
      if (res.ok) return res.json().catch(fail);
      let code;
      let message = "";
      let limitSource;
      try {
        const j = await res.json();
        const e = isObj(j) && isObj(j.error) ? j.error : void 0;
        if (e) {
          if (e.code !== void 0 && e.code !== null) code = this.redact(String(e.code));
          if (typeof e.message === "string") message = this.redact(e.message).slice(0, 300);
          if (isObj(e.metadata) && typeof e.metadata.limit_source === "string") limitSource = this.redact(e.metadata.limit_source);
        }
      } catch {
      }
      const retryable = res.status === 429 || res.status === 402 && limitSource === IN_FLIGHT;
      if (retryable && attempt < MAX_RETRIES) {
        await this.sleep(retryDelayMs(res.headers.get("Retry-After")));
        continue;
      }
      throw new OpenRouterError(
        this.redact(`openrouter ${method} ${path}: ${res.status}${message ? ` (${message})` : ""}`),
        res.status,
        code,
        limitSource
      );
    }
  }
  async generate(body) {
    const j = await this.request("POST", "/images", { ...body, response_format: "b64_json" });
    const data = Array.isArray(j?.data) ? j.data.filter(isObj).map((d) => ({
      ...typeof d.b64_json === "string" ? { b64_json: d.b64_json } : {},
      ...typeof d.media_type === "string" ? { media_type: d.media_type } : {}
    })) : [];
    const cost = j?.usage?.cost;
    return { data, cost: typeof cost === "number" && Number.isFinite(cost) ? cost : null };
  }
  async listModels() {
    const j = await this.request("GET", "/images/models");
    const out = [];
    for (const m of Array.isArray(j?.data) ? j.data : []) {
      if (!isObj(m) || typeof m.id !== "string") continue;
      out.push({
        id: m.id,
        ...typeof m.name === "string" ? { name: m.name } : {},
        supported_parameters: isObj(m.supported_parameters) ? m.supported_parameters : {}
      });
    }
    return out;
  }
  /** All endpoints' pricing entries, flattened. */
  async endpointPrices(modelId) {
    const segs = modelId.split("/");
    if (segs.some((x) => x === "" || x === "." || x === "..")) throw new Error(`invalid model id: ${this.redact(modelId)}`);
    const path = segs.map(encodeURIComponent).join("/");
    const j = await this.request("GET", `/images/models/${path}/endpoints`);
    const out = [];
    for (const e of Array.isArray(j?.endpoints) ? j.endpoints : []) {
      for (const p of Array.isArray(e?.pricing) ? e.pricing : []) {
        if (!isObj(p) || typeof p.cost_usd !== "number" || !Number.isFinite(p.cost_usd)) continue;
        out.push({
          billable: String(p.billable ?? ""),
          unit: String(p.unit ?? ""),
          cost_usd: p.cost_usd,
          ...typeof p.variant === "string" ? { variant: p.variant } : {}
        });
      }
    }
    return out;
  }
  /** Validates the key (GET /key): resolves on 2xx, throws OpenRouterError otherwise. */
  async keyInfo() {
    await this.request("GET", "/key");
  }
};

// src/config.ts
var str = (v) => typeof v === "string" ? v.trim() : "";
function parseConfig(raw) {
  const model = str(raw.model) || null;
  const allowedModels = [];
  if (Array.isArray(raw.allowed_models)) {
    for (const v of raw.allowed_models) {
      const id = str(v);
      if (id && id !== model && !allowedModels.includes(id)) allowedModels.push(id);
    }
  }
  const limit = raw.daily_limit_usd;
  const dailyLimitUsd = typeof limit === "number" && Number.isFinite(limit) && limit >= 0 ? limit : 5;
  const n = raw.max_images_per_call;
  const maxImagesPerCall = typeof n === "number" && Number.isFinite(n) ? Math.min(4, Math.max(1, Math.trunc(n))) : 2;
  return {
    model,
    allowedModels,
    dailyLimitUsd,
    maxImagesPerCall,
    promptGuide: str(raw.prompt_guide),
    allowDataCollection: raw.allow_data_collection === true
  };
}
function permittedModels(c) {
  return c.model ? [c.model, ...c.allowedModels] : [...c.allowedModels];
}

// src/output.ts
import { chmod, lstat, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
var MAX_IMAGE_BYTES = 20 * 1024 * 1024;
var PREFIX = "image-generation-";
var EXT = { png: "png", jpeg: "jpg", webp: "webp" };
function sniff(buf) {
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return "png";
  if (buf.length >= 3 && buf[0] === 255 && buf[1] === 216 && buf[2] === 255) return "jpeg";
  if (buf.length >= 12 && buf.toString("latin1", 0, 4) === "RIFF" && buf.toString("latin1", 8, 12) === "WEBP") return "webp";
  return null;
}
function formatOfMediaType(mt) {
  const m = mt.trim().toLowerCase().replace(/^image\//, "");
  if (m === "png") return "png";
  if (m === "jpeg" || m === "jpg") return "jpeg";
  if (m === "webp") return "webp";
  return null;
}
function decode(raw, n) {
  const s = raw.replace(/^\s*data:[^,]*,/i, "").replace(/\s+/g, "");
  if (s === "" || !/^[A-Za-z0-9+/]+={0,2}$/.test(s) || s.replace(/=+$/, "").length % 4 === 1) {
    throw new Error(`Image ${n} is not valid base64.`);
  }
  const approx = Math.floor(s.length * 3 / 4);
  if (approx > MAX_IMAGE_BYTES + 3) throw new Error(`Image ${n} is too large (limit ${MAX_IMAGE_BYTES / 1024 / 1024} MB).`);
  return Buffer.from(s, "base64");
}
function safeName(name) {
  const s = (name ?? "").replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[.-]+/, "").slice(0, 60);
  return s || "image";
}
async function saveImages(items, o) {
  const decoded = items.map((it, i) => {
    const n = i + 1;
    if (typeof it.b64_json !== "string" || it.b64_json === "") throw new Error(`Image ${n} has no image data.`);
    const buf = decode(it.b64_json, n);
    if (buf.length > MAX_IMAGE_BYTES) throw new Error(`Image ${n} is too large (limit ${MAX_IMAGE_BYTES / 1024 / 1024} MB).`);
    const fmt = sniff(buf);
    if (!fmt) throw new Error(`Image ${n} is not an image (not a PNG, JPEG or WEBP file).`);
    if (it.media_type) {
      const declared = formatOfMediaType(it.media_type);
      if (declared !== fmt) throw new Error(`Image ${n} does not match its declared type ${it.media_type} (it is ${fmt}).`);
    }
    return { buf, fmt };
  });
  const dir = await mkdtemp(join(o.tmpDir ?? tmpdir(), PREFIX));
  try {
    await chmod(dir, 493);
    const base = safeName(o.name);
    const files = [];
    for (const [i, { buf, fmt }] of decoded.entries()) {
      const path = join(dir, `${base}-${i + 1}.${EXT[fmt]}`);
      await writeFile(path, buf, { flag: "wx", mode: 420 });
      await chmod(path, 420);
      files.push({ path, media_type: `image/${fmt}`, bytes: buf.length });
    }
    return { dir, files };
  } catch (e) {
    await rm(dir, { recursive: true, force: true });
    throw e;
  }
}
async function cleanOldOutputs(tmpDir, maxAgeMs, now = Date.now()) {
  let names;
  try {
    names = await readdir(tmpDir);
  } catch {
    return 0;
  }
  let removed = 0;
  for (const n of names) {
    if (!n.startsWith(PREFIX)) continue;
    const p = join(tmpDir, n);
    try {
      const st = await lstat(p);
      if (!st.isDirectory() || now - st.mtimeMs <= maxAgeMs) continue;
      await rm(p, { recursive: true, force: true });
      removed++;
    } catch {
    }
  }
  return removed;
}

// src/actions.ts
var JOB_TYPES = ["task", "event"];
var DAY_MS = 864e5;
var ASPECTS = ["1:1", "16:9", "9:16", "4:3", "3:4", "3:2", "2:3", "4:5", "5:4", "21:9", "9:21", "1:2", "2:1", "auto"];
var RESOLUTIONS = ["512", "768", "1K", "1.5K", "2K", "4K"];
var round6 = (x) => Math.round(x * 1e6) / 1e6;
var usd = (x) => `$${round6(x)}`;
var PLAIN_TYPE = /^image\/(png|jpeg|webp)$/;
function buildActions(z, deps) {
  const { config, client, ledger, pricing, tmpDir, now, log } = deps;
  const hasKey = deps.hasKey;
  const generate = {
    name: "image-generation.generate",
    description: "Generate one or more images from a text prompt through OpenRouter. Saves each image as a file in a fresh folder and returns the absolute paths (copy them where you need them right away), the model, the cost and today's spend against the daily limit. Each image costs money. Do not put personal data or confidential details in the prompt.",
    input: z.object({
      prompt: z.string().min(1).max(4e3).describe("Full description of the image"),
      model: z.string().min(1).max(200).optional().describe("Default: the configured default model; see list_models"),
      aspect_ratio: z.enum(ASPECTS).optional().describe("Default 1:1"),
      resolution: z.enum(RESOLUTIONS).optional(),
      output_format: z.enum(["png", "jpeg", "webp"]).optional().describe("Default png"),
      background: z.enum(["auto", "transparent", "opaque"]).optional().describe("transparent needs png or webp"),
      quality: z.enum(["auto", "low", "medium", "high"]).optional(),
      n: z.number().int().min(1).optional().describe("Number of images (default 1, limited by the module config)"),
      name: z.string().regex(/^[a-z0-9-]{1,60}$/).optional().describe("Short slug used in the file names")
    }),
    jobTypes: JOB_TYPES,
    async handler(input, ctx) {
      if (!hasKey) throw new Error("OPENROUTER_API_KEY is not set");
      const model = input.model ?? config.model;
      if (!model) throw new Error('no model is configured: set one with config image-generation model "<id>"');
      const permitted = permittedModels(config);
      if (!permitted.includes(model)) {
        throw new Error(`model ${client.redact(model)} is not permitted; use one of: ${permitted.join(", ") || "(none configured)"}`);
      }
      const n = input.n ?? 1;
      if (n > config.maxImagesPerCall) throw new Error(`n is ${n} but at most ${config.maxImagesPerCall} images are allowed per call`);
      if (input.background === "transparent" && input.output_format === "jpeg") {
        throw new Error("a transparent background needs output_format png or webp (jpeg cannot be transparent)");
      }
      if (config.dailyLimitUsd === 0) throw new Error("image generation is turned off (daily limit is 0)");
      await cleanOldOutputs(tmpDir, DAY_MS, now());
      const estimate = await pricing.perImage(model, input.resolution) ?? ledger.lastPerImage(model);
      if (estimate === null) throw new Error(`no per-image price is known for ${model}, so the daily limit can't be checked; generation is refused`);
      const spent = ledger.spentToday();
      if (round6(spent + estimate * n) > round6(config.dailyLimitUsd)) {
        throw new Error(
          `daily limit would be exceeded: ${usd(spent)} spent today, limit ${usd(config.dailyLimitUsd)}, this request is estimated at ${usd(estimate * n)}; the limit resets at 00:00 UTC`
        );
      }
      const body = {
        model,
        prompt: input.prompt,
        n,
        aspect_ratio: input.aspect_ratio ?? "1:1",
        response_format: "b64_json",
        ...input.resolution ? { resolution: input.resolution } : {},
        ...input.output_format ? { output_format: input.output_format } : {},
        ...input.background ? { background: input.background } : {},
        ...input.quality ? { quality: input.quality } : {},
        ...config.allowDataCollection ? {} : { provider: { data_collection: "deny" } }
      };
      let result;
      try {
        result = await client.generate(body);
      } catch (e) {
        const msg = client.redact(e instanceof Error ? e.message : String(e));
        if (e instanceof OpenRouterError && e.status >= 400 && e.status < 500 && !config.allowDataCollection && /no (allowed |qualifying |available )?(provider|endpoint)|data[ _-]?(policy|collection)/i.test(msg)) {
          throw new Error(`${msg}; no provider qualifies while data collection is denied: set config image-generation allow_data_collection true or choose another model`);
        }
        throw new Error(msg);
      }
      if (result.data.length === 0) {
        if (result.cost !== null && result.cost > 0) {
          ledger.record({ jobId: ctx.job.id, model, images: 0, costUsd: result.cost, estimated: false });
          throw new Error(`OpenRouter returned no image; its reported cost of ${usd(result.cost)} was counted against today's limit`);
        }
        throw new Error("OpenRouter returned no image; nothing was charged to the daily limit");
      }
      const items = result.data.map((d) => ({
        ...d.b64_json !== void 0 ? { b64_json: d.b64_json } : {},
        ...d.media_type && PLAIN_TYPE.test(d.media_type) ? { media_type: d.media_type } : {}
      }));
      let saved;
      try {
        saved = await saveImages(items, { ...input.name ? { name: input.name } : {}, tmpDir });
      } catch (e) {
        const estimatedSave = result.cost === null;
        const billed = result.cost ?? estimate * result.data.length;
        ledger.record({ jobId: ctx.job.id, model, images: 0, costUsd: billed, estimated: estimatedSave });
        throw new Error(
          client.redact(`${e instanceof Error ? e.message : String(e)} The images couldn't be used; their cost (${usd(billed)}${estimatedSave ? ", estimated" : ""}) was counted against today's limit.`)
        );
      }
      const estimated = result.cost === null;
      const cost = result.cost ?? estimate * saved.files.length;
      ledger.record({ jobId: ctx.job.id, model, images: saved.files.length, costUsd: cost, estimated });
      ctx.log(client.redact(`generated ${saved.files.length} image(s) with ${model} for ${usd(cost)}${estimated ? " (estimated)" : ""}: ${input.prompt.slice(0, 200)}`));
      return {
        files: saved.files,
        model,
        cost_usd: cost,
        estimated,
        spent_today_usd: ledger.spentToday(),
        daily_limit_usd: config.dailyLimitUsd
      };
    }
  };
  const listModels = {
    name: "image-generation.list_models",
    description: "List the image models you may use (the default first) with what each supports and its price per image, plus today's spend and the daily limit. Also returns prompt_guide: where the team keeps prompt-writing guidance, if any.",
    input: z.object({}),
    jobTypes: JOB_TYPES,
    async handler() {
      if (!hasKey) throw new Error("OPENROUTER_API_KEY is not set");
      let listing = null;
      try {
        listing = await client.listModels();
      } catch (e) {
        log.warn(`image model listing unavailable: ${client.redact(e instanceof Error ? e.message : String(e))}`);
      }
      const models = [];
      for (const id of permittedModels(config)) {
        const info = listing?.find((m) => m.id === id);
        const price = await pricing.perImage(id) ?? ledger.lastPerImage(id);
        models.push({
          id,
          default: id === config.model,
          ...info ? { supported_parameters: info.supported_parameters } : {},
          price_per_image_usd: price
        });
      }
      return {
        models,
        listing_available: listing !== null,
        prompt_guide: config.promptGuide,
        spent_today_usd: ledger.spentToday(),
        daily_limit_usd: config.dailyLimitUsd
      };
    }
  };
  return [generate, listModels];
}

// src/ledger.ts
var DAY_MS2 = 864e5;
var Ledger = class {
  constructor(db, now = Date.now) {
    this.db = db;
    this.now = now;
    this.t = db.table("ledger");
    db.run(
      `CREATE TABLE IF NOT EXISTS ${this.t} (at INTEGER NOT NULL, job_id TEXT NOT NULL, model TEXT NOT NULL, images INTEGER NOT NULL, cost_usd REAL NOT NULL, estimated INTEGER NOT NULL)`
    );
  }
  db;
  now;
  t;
  record(e) {
    this.db.run(
      `INSERT INTO ${this.t} (at, job_id, model, images, cost_usd, estimated) VALUES (?, ?, ?, ?, ?, ?)`,
      [this.now(), e.jobId, e.model, e.images, e.costUsd, e.estimated ? 1 : 0]
    );
  }
  /** Raw sum of cost_usd since 00:00 UTC today; callers round before comparing against limits. */
  spentToday() {
    const start = Math.floor(this.now() / DAY_MS2) * DAY_MS2;
    const row = this.db.get(`SELECT COALESCE(SUM(cost_usd), 0) AS total FROM ${this.t} WHERE at >= ?`, [start]);
    return Number(row?.total ?? 0);
  }
  /** Per-image cost of the latest non-estimated row for the model, or null. */
  lastPerImage(model) {
    const row = this.db.get(
      `SELECT cost_usd, images FROM ${this.t} WHERE model = ? AND estimated = 0 AND images > 0 ORDER BY at DESC, rowid DESC LIMIT 1`,
      [model]
    );
    return row ? row.cost_usd / row.images : null;
  }
};

// src/pricing.ts
var TTL_MS = 36e5;
var Pricing = class {
  constructor(client, now = Date.now) {
    this.client = client;
    this.now = now;
  }
  client;
  now;
  cache = /* @__PURE__ */ new Map();
  /** Highest per-image output price (preferring the resolution's variant when present), or null. */
  async perImage(model, resolution) {
    let hit = this.cache.get(model);
    if (!hit || this.now() - hit.at >= TTL_MS) {
      try {
        hit = { at: this.now(), value: await this.client.endpointPrices(model) };
        this.cache.set(model, hit);
      } catch {
        return null;
      }
    }
    const imgs = (hit.value ?? []).filter((p) => p.unit === "image" && p.billable === "output_image");
    if (imgs.length === 0) return null;
    const want = resolution?.toLowerCase();
    const matching = want ? imgs.filter((p) => p.variant?.toLowerCase() === want) : [];
    const pool = matching.length > 0 ? matching : imgs;
    return Math.max(...pool.map((p) => p.cost_usd));
  }
};

// src/index.ts
var HEALTH_TTL_MS = 5 * 6e4;
var DAY_MS3 = 864e5;
function setup(ctx, seams = {}) {
  const now = seams.now ?? Date.now;
  const tmpDir = seams.tmpDir ?? tmpdir2();
  const key = ctx.secrets.OPENROUTER_API_KEY ?? "";
  const config = parseConfig(ctx.config ?? {});
  const client = new OpenRouterClient({
    key,
    ...seams.fetch ? { fetch: seams.fetch } : {},
    ...seams.sleep ? { sleep: seams.sleep } : {}
  });
  const ledger = new Ledger(ctx.db, now);
  const pricing = new Pricing(client, now);
  for (const def of buildActions(ctx.z, { config, client, ledger, pricing, tmpDir, now, log: ctx.log, hasKey: !!key })) ctx.action(def);
  void cleanOldOutputs(tmpDir, DAY_MS3, now()).catch(() => {
  });
  let cached = null;
  async function probe() {
    try {
      await client.keyInfo();
    } catch (e) {
      if (e instanceof OpenRouterError && (e.status === 401 || e.status === 403)) return "OpenRouter rejected OPENROUTER_API_KEY";
    }
    try {
      const offered = new Set((await client.listModels()).map((m) => m.id));
      const missing = permittedModels(config).filter((id) => !offered.has(id));
      if (missing.length) return `model not offered by OpenRouter's image API: ${missing.map((m) => client.redact(m)).join(", ")}`;
    } catch (e) {
      if (e instanceof OpenRouterError && (e.status === 401 || e.status === 403)) return "OpenRouter rejected OPENROUTER_API_KEY";
    }
    return null;
  }
  async function health() {
    if (!key) return "OPENROUTER_API_KEY is not set: fly secrets set OPENROUTER_API_KEY=... -a <app>";
    if (!config.model) return 'no model configured: config image-generation model "<id>"';
    if (!cached || now() - cached.at >= HEALTH_TTL_MS) cached = { at: now(), value: await probe() };
    if (cached.value) return cached.value;
    const spent = Math.round(ledger.spentToday() * 1e6) / 1e6;
    if (config.dailyLimitUsd > 0 && spent >= config.dailyLimitUsd) {
      return `daily limit reached ($${spent.toFixed(2)} of $${config.dailyLimitUsd.toFixed(2)} today)`;
    }
    return null;
  }
  ctx.healthCheck(health);
  return { health };
}
async function register(ctx) {
  setup(ctx);
}
export {
  register,
  setup
};
