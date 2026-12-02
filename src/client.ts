// OpenRouter Image API client. Retries/timeouts/redaction patterned on the sibling notion-tasks client.

const BASE = 'https://openrouter.ai/api/v1';
const MAX_RETRIES = 2;
const REQUEST_TIMEOUT_MS = 120_000;
const IN_FLIGHT = 'openrouter_in_flight_budget';

export class OpenRouterError extends Error {
  constructor(message: string, public status: number, public code?: string, public limitSource?: string) {
    super(message);
    this.name = 'OpenRouterError';
  }
}

export interface ImageItem { b64_json?: string; media_type?: string }
export interface GenerateResult { data: ImageItem[]; cost: number | null }
export interface ModelInfo { id: string; name?: string; supported_parameters: Record<string, unknown> }
export interface PriceEntry { billable: string; unit: string; cost_usd: number; variant?: string }

export interface ClientOpts {
  key: string;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
}

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const isObj = (v: unknown): v is Record<string, any> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Retry-After as seconds or an HTTP-date, clamped to [0, 30 s]; 1 s when absent or unparseable. */
function retryDelayMs(h: string | null): number {
  const MAX_MS = 30_000;
  if (h === null || h.trim() === '') return 1000;
  const secs = Number(h);
  if (Number.isFinite(secs)) return secs > 0 ? Math.min(secs * 1000, MAX_MS) : 1000;
  const at = Date.parse(h);
  if (Number.isNaN(at)) return 1000;
  return Math.min(Math.max(at - Date.now(), 0), MAX_MS);
}

export class OpenRouterClient {
  private readonly key: string;
  private readonly fetchFn: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly timeoutMs: number;

  constructor(o: ClientOpts) {
    this.key = o.key;
    this.fetchFn = o.fetch ?? globalThis.fetch;
    this.sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.timeoutMs = o.timeoutMs ?? REQUEST_TIMEOUT_MS;
  }

  /** Replace every occurrence of the key in text that might reach a log, an error or Claude. */
  redact(s: string): string {
    return this.key ? s.split(this.key).join('[redacted]') : s;
  }

  private async request(method: 'GET' | 'POST', path: string, body?: unknown): Promise<any> {
    for (let attempt = 0; ; attempt++) {
      const fail = (err: unknown): never => {
        const name = (err as { name?: unknown } | null)?.name;
        const why = name === 'TimeoutError' || name === 'AbortError' ? `timed out after ${this.timeoutMs}ms` : errText(err);
        throw new OpenRouterError(this.redact(`openrouter ${method} ${path}: ${why}`), 0);
      };
      let res: Response;
      try {
        res = await this.fetchFn(BASE + path, {
          method,
          headers: { Authorization: `Bearer ${this.key}`, 'Content-Type': 'application/json' },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(this.timeoutMs), // also bounds reading the body
        });
      } catch (err) {
        return fail(err);
      }
      if (res.ok) return res.json().catch(fail);

      let code: string | undefined;
      let message = '';
      let limitSource: string | undefined;
      try {
        const j: unknown = await res.json();
        const e = isObj(j) && isObj(j.error) ? j.error : undefined;
        if (e) {
          if (e.code !== undefined && e.code !== null) code = this.redact(String(e.code));
          if (typeof e.message === 'string') message = this.redact(e.message).slice(0, 300); // redact first: a key straddling the cut must not leak
          if (isObj(e.metadata) && typeof e.metadata.limit_source === 'string') limitSource = this.redact(e.metadata.limit_source);
        }
      } catch { /* body not JSON, or reading it timed out */ }

      const retryable = res.status === 429 || (res.status === 402 && limitSource === IN_FLIGHT);
      if (retryable && attempt < MAX_RETRIES) {
        await this.sleep(retryDelayMs(res.headers.get('Retry-After')));
        continue;
      }
      throw new OpenRouterError(
        this.redact(`openrouter ${method} ${path}: ${res.status}${message ? ` (${message})` : ''}`),
        res.status,
        code,
        limitSource,
      );
    }
  }

  async generate(body: Record<string, unknown>): Promise<GenerateResult> {
    const j = await this.request('POST', '/images', { ...body, response_format: 'b64_json' });
    const data: ImageItem[] = Array.isArray(j?.data)
      ? j.data.filter(isObj).map((d: Record<string, unknown>) => ({
          ...(typeof d.b64_json === 'string' ? { b64_json: d.b64_json } : {}),
          ...(typeof d.media_type === 'string' ? { media_type: d.media_type } : {}),
        }))
      : [];
    const cost = j?.usage?.cost;
    return { data, cost: typeof cost === 'number' && Number.isFinite(cost) ? cost : null };
  }

  async listModels(): Promise<ModelInfo[]> {
    const j = await this.request('GET', '/images/models');
    const out: ModelInfo[] = [];
    for (const m of Array.isArray(j?.data) ? j.data : []) {
      if (!isObj(m) || typeof m.id !== 'string') continue;
      out.push({
        id: m.id,
        ...(typeof m.name === 'string' ? { name: m.name } : {}),
        supported_parameters: isObj(m.supported_parameters) ? m.supported_parameters : {},
      });
    }
    return out;
  }

  /** All endpoints' pricing entries, flattened. */
  async endpointPrices(modelId: string): Promise<PriceEntry[]> {
    const segs = modelId.split('/');
    if (segs.some((x) => x === '' || x === '.' || x === '..')) throw new Error(`invalid model id: ${this.redact(modelId)}`);
    const path = segs.map(encodeURIComponent).join('/');
    const j = await this.request('GET', `/images/models/${path}/endpoints`);
    const out: PriceEntry[] = [];
    for (const e of Array.isArray(j?.endpoints) ? j.endpoints : []) {
      for (const p of Array.isArray(e?.pricing) ? e.pricing : []) {
        if (!isObj(p) || typeof p.cost_usd !== 'number' || !Number.isFinite(p.cost_usd)) continue;
        out.push({
          billable: String(p.billable ?? ''),
          unit: String(p.unit ?? ''),
          cost_usd: p.cost_usd,
          ...(typeof p.variant === 'string' ? { variant: p.variant } : {}),
        });
      }
    }
    return out;
  }

  /** Validates the key (GET /key): resolves on 2xx, throws OpenRouterError otherwise. */
  async keyInfo(): Promise<void> {
    await this.request('GET', '/key');
  }
}
