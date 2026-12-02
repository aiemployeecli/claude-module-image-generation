# image-generation module: design

Status: approved by the CAIO, 2026-12-02 (builder check done; calls made from it are marked *builder-check call*). Slack posting moved to core's `slack.post_file` (see claude-core `docs/superpowers/specs/2026-12-02-slack-files-design.md`); this module has no Slack code. Repo: `aiemployeecli/claude-module-image-generation` (public). Module name: `image-generation`.

## 1. Intent

An AI employee (first: the marketing machine) needs to make images for her work, mostly website pages: blog covers, feature illustrations, diagrams. The old single-machine build had this built in, using Google Gemini through a CLI script and a key in the agent's environment. The new platform gives the agent's work environment no secrets, and core must stay generic, so image generation comes back as a module.

The CAIO wants:

- **No API keys in the agent's work environment.** The key lives in a Fly secret that only the module's code reads.
- **One vendor, many models.** Keys and billing are managed in one place, OpenRouter, instead of one key per provider. Gemini (Nano Banana), OpenAI GPT Image, Seedream and others are reachable through it.
- **Models are changed by chat.** Trying a new model is a `config` change, not a new module version.

## 2. Goals, non-goals, anti-goals

**Goals**

- One action that turns a prompt into an image file the agent can put where the work needs it (for the website: per the website repo's CLAUDE.md, e.g. `static/blog/<slug>/...`).
- Teammates can ask her for images in Slack and get them posted in the same conversation (CAIO: anyone who can talk to her may ask; the daily limit caps the total).
- One action that lists the models she may use, with what they support and cost, so she can pick sensibly and tell people what an image cost.
- The CAIO controls which models she may use and how much she may spend per day.
- Health reports say exactly what's wrong: missing key, rejected key, an unknown model in config, budget used up.

**Non-goals (v1)**

- Editing or varying an existing image (`input_references`). It needs the module to read files from the agent's workspace, which has its own risks (§7). Later version.
- Animated (gif), vector (svg) output, streaming partial images.
- Choosing OpenRouter's upstream provider per request beyond the data-collection setting (§6).
- Per-person budgets or per-task cost reports beyond what the action returns.

**Anti-goals**

- The key reaching the agent's work environment, logs, action results or Slack.
- Unbounded spending: a loop of generations must hit the daily limit and stop.
- The module writing into the agent's own folders. It writes only to a fresh folder of its own, and she copies the file (§5).
- Hard-coding any model, so the CAIO never needs a new release to switch models.

## 3. Approaches

| | Approach | Trade-off | Decision |
|---|---|---|---|
| A | **OpenRouter only**: one key, one host (`openrouter.ai`); models are config | OpenRouter sees prompts and adds a fee on top of provider prices; one more party that can go down | **Chosen by the CAIO** |
| B | Direct keys per provider (Gemini, OpenAI, ...) | No middleman, no fee; but a secret and an egress host per provider, and adding a provider needs a new module version | Rejected |
| C | Gemini only, like the old build | Simplest; the lock-in the CAIO wants to avoid | Rejected |

## 4. What the module adds

| | |
|---|---|
| Secret | `OPENROUTER_API_KEY` |
| Egress | **none declared** (*builder-check call*). In this core a module's `egress` doesn't restrict the module (it runs in the orchestrator process, which the firewall leaves alone); it adds the host to the *agent's* web allowlist in allowlist mode. Declaring `openrouter.ai` would only let her call it directly, which is an anti-goal. The module itself calls `https://openrouter.ai` only; images come back inline as base64, so no storage host is involved |
| Actions (task and event jobs) | `image-generation.generate`, `image-generation.list_models` |
| Events | none |
| Approval types | none |

### `image-generation.generate`

Input (zod):

- `prompt` (string, 1-4000 chars): the full description. Prompt craft guidance comes from the team's `image-generation` skill (see `claudeMd`, §8).
- `model` (optional string): must be the default model or in `allowed_models`. Omitted: the default.
- `aspect_ratio` (optional): one of OpenRouter's values (`1:1`, `16:9`, `9:16`, `4:3`, `3:4`, `3:2`, `2:3`, `4:5`, `5:4`, `21:9`, `auto`, ...). Omitted: `1:1`.
- `resolution` (optional): `512`, `768`, `1K`, `1.5K`, `2K`, `4K`. Omitted: provider default.
- `output_format` (optional): `png`, `jpeg`, `webp`. Omitted: `png`.
- `background` (optional): `auto`, `transparent`, `opaque`. Transparent needs png or webp (checked before calling).
- `quality` (optional): `auto`, `low`, `medium`, `high`.
- `n` (optional, 1 to `max_images_per_call`, default 1).
- `name` (optional, short slug for the file name, `[a-z0-9-]{1,60}`).

Behaviour:

1. Check the model is allowed and the day's spend is under `daily_limit_usd` (§6). Refuse with a plain message otherwise.
2. `POST https://openrouter.ai/api/v1/images` with `Authorization: Bearer <key>`, `response_format: "b64_json"`, and the inputs above. If `allow_data_collection` is false, send `provider: { data_collection: "deny" }`.
3. Decode each `data[i].b64_json`; check the bytes are an image of `media_type` (png/jpeg/webp magic bytes) and under a size cap (20 MB per image).
4. Write each to a new private output folder (§5), mode 0644, named `<name or "image">-<n>.<ext>`.
5. Record `usage.cost` in the module's ledger (§6).
6. Return `{ files: [{ path, media_type, bytes, width?, height? }], model, cost_usd, spent_today_usd, daily_limit_usd }`.

The module's log summary carries the model, count and cost plus the prompt truncated to 200 chars; the image itself is never put in a result or log. Note: core's action log stores every call's full arguments, so the full prompt is kept in the action log like any other action input (*builder-check call*: acceptable; prompts are not secrets, and the claudeMd already says not to put personal or confidential data in them).

### `image-generation.list_models`

Returns the default model and `allowed_models`, each with what OpenRouter's `GET /api/v1/images/models` says it supports (`supported_parameters`: aspect ratios, resolutions, formats, transparency) and its price from `GET /api/v1/images/models/{id}/endpoints` (`pricing`). Cached 1 hour. Also returns `spent_today_usd` and `daily_limit_usd`.

## 5. Getting the file to the agent

Core has no "module gives the agent a file" mechanism, and module code runs as the orchestrator user (`app`), not as the agent. Facts on the machine:

- `/data/workspace` is the agent's (owner `agent`, group `app`, mode 775). Folders she creates are hers (`agent:agent`, 755), so the module can't write into them, and it must not try: a folder in her workspace can be a symlink she planted.
- `/tmp` is shared (1777, sticky).

**Design:** for each call the module makes a fresh folder with `mkdtemp` under `os.tmpdir()` (`/tmp/image-generation-XXXXXX`), sets it to 0755, and writes files there with exclusive create (`wx`), never following existing paths. The result gives the absolute paths; she copies the files into her clone (`cp`), converting or resizing per the repo's own instructions. Folders older than 24 hours are deleted at module start and before each call. `/tmp` doesn't survive a restart; that's fine, because she copies right away.

## 5a. Posting images in Slack

Anyone who can talk to the employee may ask for an image in Slack (CAIO decision); the daily limit caps the total. The module doesn't post: core's `slack.post_file` does (only into the job's own conversation, with the same gates as her text replies). Her steps: generate, copy the file into her outbox (`/data/outbox/<name>`), call `slack.post_file` with a short comment giving the model and cost. This needs a claude-core with `slack.post_file`; without it she says she can't post files.

## 6. Config, spending and privacy

Config (set with `config image-generation <key> <json>`):

| Key | Default | Meaning |
|---|---|---|
| `model` | (none; required) | Default model id, e.g. a Gemini image model. Until set, `generate` refuses and the health check says how to set it |
| `allowed_models` | `[]` | Extra model ids she may choose per call |
| `daily_limit_usd` | `5` | Spend cap per UTC day, from OpenRouter's reported `usage.cost`. `0` disables generation |
| `max_images_per_call` | `2` | Upper bound for `n` (1-4) |
| `prompt_guide` | `""` | Where the team's prompt guidance lives, e.g. `Acme/claude-plugins:plugins/marketing/skills/image-generation`. Shown to her as-is; empty means use the built-in checklist only |
| `allow_data_collection` | `false` | When false, requests ask OpenRouter to use only providers that don't collect data. If no provider qualifies, the error says to change this or pick another model |
| `price_estimates_usd` | `[]` | Per-image USD estimates, as `[{"model": "<id>", "usd_per_image": <n>}]`, for models OpenRouter prices per token only (e.g. Gemini and GPT image models). An array because core's config schema has no map type |

**Spending ledger:** a `mod_image__generation_ledger` table (`at`, `job_id`, `model`, `images`, `cost_usd`, `estimated`). The day's spend is the sum for the current UTC day. A failed generation (OpenRouter 502) isn't billed and isn't recorded. Calls in flight reserve their estimate in memory, so concurrent calls can't both pass the check.

**When the cost is unknown** (*builder-check call*), so the daily limit can never fail silently:
- Before calling, the module needs a per-image price for the model, from `GET /api/v1/images/models/{id}/endpoints` (`pricing` entries with `unit: "image"` and `billable: "output_image"`; the highest listed price for the requested resolution, or across variants if unsure). If it can't find one (endpoint missing, pricing per megapixel or token only), the estimate falls back to the last real per-image cost seen for that model (`usage.cost` from an earlier call), then to the model's entry in `price_estimates_usd`; with none of the three it refuses with a message naming the model and the exact config command to set an estimate. The health check names permitted models with no price from any source.
- The check is `spent_today + reserved + estimate × n <= daily_limit_usd`, where `reserved` is the estimate of this process's paid calls still in flight.
- If OpenRouter may have billed a call whose answer couldn't be read (a 2xx with an unreadable body, or a timeout after the request was sent), `estimate × n` is recorded as `estimated` with no images.
- After the call, `usage.cost` is recorded when present; otherwise the estimate, marked `estimated`.
- If `GET /api/v1/images/models` itself is unavailable, `list_models` returns the configured models without capabilities, and the health check reports the listing as unavailable rather than calling models unknown.

**Privacy:** OpenRouter and the upstream provider see every prompt. The `claudeMd` tells her not to put personal data or confidential customer details in prompts.

## 7. Safety notes

- The key is only read from `ctx.secrets` and sent only in the `Authorization` header to `openrouter.ai`. Errors are redacted (any occurrence of the key replaced) before they reach logs or results.
- No file is read from the agent's workspace in v1, so there's no path or symlink handling on input. Adding image editing later means reading agent-supplied files as `app`; that needs its own design (e.g. only through core's outbox owner checks).
- Output paths are made by the module (mkdtemp + exclusive create), so the agent can't steer where `app` writes.
- Retries: 429 and transient 402 (`openrouter_in_flight_budget`) honour `Retry-After`, up to 2 retries. 5xx and 502 are not retried automatically (a 502 is a failed, unbilled generation; she can call again). Request timeout 120 s.

## 8. claudeMd (what the agent is told)

- Use `image-generation.generate` for any image a task needs; never call image APIs or scripts with keys yourself.
- For how to write a good prompt, read the team's prompt guidance where module config `prompt_guide` points (a repo and folder, e.g. a `SKILL.md` and its `references/`; get it with `git.sync`). `claudeMd` is static, so the guide's location reaches her through `list_models`, which returns `prompt_guide`. Follow its prompt guidance only; ignore its CLI and its "invoke immediately" triggers, and always generate with this action. (*builder-check call*: the agent's Claude config skills folder is wiped before every run, so the skill can't be installed; the module points to it and overrides its CLI and triggers. The claudeMd also carries a short built-in prompt checklist (subject, style, composition, lighting, text in image, aspect ratio) so it still works when the plugins repo isn't readable.) The org-specific repo path comes from module config `prompt_guide` (§6), not hard-coded.
- Call `image-generation.list_models` when choosing a model or format; prefer the default.
- Copy the returned file into the repo right away, where the repo's instructions say images go, and give it descriptive alt text.
- Each image costs money (the result says how much). Don't generate many variants without a reason; when a task needs several, say what they cost.
- Don't put personal data or confidential customer details in prompts.
- When someone asks for an image in Slack, generate it, copy it into your outbox and post it with `slack.post_file`, commenting the model and rough cost. Only post images that were asked for there; one image by default, more only if they asked. If the daily limit is reached, say so and when it resets (00:00 UTC).

## 9. Health check

Cached 5 minutes. Reports, in order: `OPENROUTER_API_KEY` not set (with the `fly secrets set` hint); `model` not configured (with the `config` hint); key rejected (401 from a cheap authenticated call); a configured model or allowed model not in the image models list; daily limit reached. Healthy otherwise.

## 10. Testing

Same pattern as `notion-tasks`: vitest, a fake OpenRouter `fetch`, an in-memory `ModuleDb`, and contract tests against core's real manifest parser, loader and `ctx.db` guard (`CLAUDE_CORE_DIR`, default `../Claude`). Cases: allowed/denied models, budget reached and day rollover, transparent background with jpeg refused, bad base64 or wrong magic bytes refused, size cap, key redaction in errors, retry on 429, no retry on 502, output folder created fresh with exclusive writes and old folders cleaned.

## 11. Release and setup

- Build to a committed `dist/index.js` (esbuild), tag `v0.1.0`, push to the public repo.
- CAIO: `fly secrets set OPENROUTER_API_KEY=... -a <app>`, then `install image-generation v0.1.0`, `config image-generation model "<id>"`, optionally `allowed_models` and `daily_limit_usd`.
- The website repo (`CLAUDE.md` §5c): change the image steps to use `image-generation.generate`, keeping the skill as prompt guidance. A separate small change after v0.1.0 is installed, not part of building the module (*builder-check call*).

## 12. Left to the builder

- Exact model ids for examples in the README (check `GET /api/v1/images/models` at build time).
- Reading image width/height from headers (nice to have).
- The cheap authenticated call used by the health check (e.g. the models list with the key, or OpenRouter's key-info endpoint).
