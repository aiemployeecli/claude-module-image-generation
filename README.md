# claude-module-image-generation

A CAIO platform module (`claude-core`, `coreApi ^1.0.0`) that lets an AI employee generate images through [OpenRouter](https://openrouter.ai). Your team sets the models and a daily spending limit.

Design: [docs/specs/2026-12-02-image-generation-design.md](docs/specs/2026-12-02-image-generation-design.md).

## What it adds

| | |
|---|---|
| Actions (task and event jobs) | `image-generation.generate`, `image-generation.list_models` |
| Events | none |
| Secret | `OPENROUTER_API_KEY` |
| Egress | none |
| Approval types | none |

## How it works

- **OpenRouter.** Images come from OpenRouter's image API. One key covers many models.
- **Models come from config.** `model` is the default. `allowed_models` lists extra ids she may pick per call. She can't use any other model.
- **`list_models`** shows her the permitted models, what each supports (aspect ratios, resolutions, formats) and the price per image. `price_per_image_usd_max` is the highest price OpenRouter lists across resolutions when `price_source` is `openrouter`; for `last_cost` and `config` it is the last real cost or your configured estimate, not a strict maximum. When OpenRouter lists a price per resolution, `prices` gives each one. `price_source` says where the figure came from: `openrouter`, `last_cost`, `config` or `null`.
- **Price check first.** Before each call the module needs a per-image price, in this order: OpenRouter's per-image price, the last real cost seen for that model, then your configured estimate (`price_estimates_usd`). With none of these it refuses, and the error gives the config command to set an estimate.
- **Daily limit.** Spend is counted per UTC day, from the cost OpenRouter reports for each call. A call that would pass `daily_limit_usd` is refused; calls still running count with their estimate. A limit of `0` turns generation off. The limit resets at 00:00 UTC.
- **Billed but unusable still counts.** If OpenRouter bills a call but no image comes back, or the images can't be saved, the cost still counts against the limit. If the answer can't be read at all (a successful response with a broken or stalled body, or a timeout after the request was sent), OpenRouter may still have billed it, so the estimate is counted and marked as estimated. A call that fails before reaching OpenRouter, or that OpenRouter rejects, costs nothing.
- **Which method she uses.** Her instructions tell her to generate only what generators are good at (photos, illustrations, hero art, backgrounds, textures), to author charts, diagrams and anything with real numbers or labels as HTML/SVG rendered to PNG, to draw simple icons and badges as SVG, and to composite logos, text and several images with a script. Logos are real files, never generated: she looks in the repo and request attachments first, then asks the requester to attach one or let her fetch it from the organisation's own website, and shows it before it is published.
- **Output folder.** Each call saves its images in a new folder in the system temp dir (`image-generation-XXXX`). The result lists the file paths. She copies the file into her repo, or into her outbox. Folders older than 24 hours are deleted, but only real folders (not symlinks) owned by the module's own user.
- **Slack.** The module doesn't post. She copies the image into her outbox and posts it with core's `slack.post_file`. This needs a core that has `slack.post_file`.

## Install (CAIO)

1. **Key.** Create an OpenRouter key. Give it a credit limit as a second safety net. In your own terminal, never in Slack:
   ```sh
   fly secrets set OPENROUTER_API_KEY=... -a <app>
   ```
2. **Install.** In the machine's bot DM:
   ```text
   install image-generation v0.1.0
   ```
   Check the summary (no egress, the two actions, secret `OPENROUTER_API_KEY`), then confirm. The machine restarts.
3. **Pick a model.** In the bot DM, each command shows a diff to confirm. Public model ids are at `GET https://openrouter.ai/api/v1/images/models` (no key needed). Pick one OpenRouter prices per image, for example:
   ```text
   config image-generation model "black-forest-labs/flux-3-image"
   ```
   Optional:
   ```text
   config image-generation allowed_models ["google/gemini-3.1-flash-image","openai/gpt-image-2"]
   config image-generation price_estimates_usd [{"model":"google/gemini-3.1-flash-image","usd_per_image":0.04},{"model":"openai/gpt-image-2","usd_per_image":0.2}]
   config image-generation daily_limit_usd 3
   config image-generation max_images_per_call 1
   config image-generation prompt_guide "Acme/claude-plugins:plugins/marketing/skills/image-generation"
   ```
4. **Check.** Send `modules` (or `status`). The module reports healthy, or says what's wrong.

### Token-priced models (Gemini, GPT image)

OpenRouter lists some image models, such as `google/gemini-3.1-flash-image` and `openai/gpt-image-2`, with per-token prices only. The module can't turn those into a price per image, so it can't check the daily limit before the first call and refuses them. Give each one an estimate in USD per image with `price_estimates_usd`, as in the example above. Pick a figure at or above what an image really costs at the resolution she'll use (check the model's page on OpenRouter); a higher estimate is safer.

- The estimate is only used until a call reports a real cost. After that, the last real per-image cost is used.
- `price_estimates_usd` is an array of `{"model", "usd_per_image"}` objects, not a map: core's config schema has no map type. The `config` command replaces the whole value, so include the estimates already set when you add one.
- The health check names permitted models with no price from any source.

### Config

| Key | Default | Meaning |
|---|---|---|
| `model` | (none) | Default model id. `generate` refuses until it is set |
| `allowed_models` | `[]` | Extra model ids she may choose per call |
| `daily_limit_usd` | `5` | Spend cap per UTC day. `0` disables generation |
| `max_images_per_call` | `2` | Most images in one call, 1-4 |
| `prompt_guide` | `""` | Repo and folder with your team's prompt-writing advice. `list_models` gives it to her, and she reads it with `git.sync`. Empty means she uses the built-in checklist |
| `allow_data_collection` | `false` | When false, requests only go to providers that don't collect data. If none qualifies for a model, the error says so |
| `price_estimates_usd` | `[]` | Price per image estimates for token-priced models: `[{"model":"<id>","usd_per_image":0.04}]`. Used only when OpenRouter lists no per-image price and no real cost has been seen yet |

## Costs and privacy

- Every image costs money. The result says what the call cost and how much of the day's limit is spent.
- Cost is OpenRouter's reported cost. If it is missing (or negative), the module records its price estimate and marks it as estimated.
- The prompts go to OpenRouter and to the model's provider. Her instructions tell her not to put personal data or confidential customer details in prompts.
- By default OpenRouter is asked to use only providers that don't collect data (`allow_data_collection` is `false`). Some models may not be available under that rule. Set it to `true` only if your team accepts that.
- The key is only used in the `Authorization` header to `openrouter.ai`. It is removed from errors and logs. Whitespace around the secret is ignored.

## Health messages

The health check is cached for 5 minutes. Its calls to OpenRouter time out after 10 seconds and aren't retried, and per-model price lookups run in parallel. It reports the first of these that applies:

- `OPENROUTER_API_KEY is not set: fly secrets set OPENROUTER_API_KEY=... -a <app>`
- `no model configured: config image-generation model "<id>"`
- `image generation is turned off (daily_limit_usd is 0)`
- `OpenRouter rejected OPENROUTER_API_KEY`
- `OpenRouter is unreachable (<HTTP status, timeout or network error>)`: the key check failed in two health checks in a row (one failure alone is ignored as a blip)
- `OpenRouter image model listing unavailable (<reason>)`: the key check passed but the model list failed, in two health checks in a row
- `model not offered by OpenRouter's image API: <ids>` (a configured `model` or `allowed_models` id is not in the list)
- `no price known for <ids>: generate will refuse until you set config image-generation price_estimates_usd ...`
- `OpenRouter's price lookup is temporarily unavailable for <ids> ...`: the price lookup failed (network, 5xx, timeout) for models with no earlier cost or configured estimate; retried at the next health check
- `OpenRouter health check timed out after 20 s`: the whole probe has a 20 s deadline, and simultaneous health calls share one probe
- `daily limit reached ($X of $Y today)`

## Develop

```sh
npm install
npm test           # unit tests, plus contract tests against claude-core
npm run typecheck
npm run build      # writes dist/index.js, which core loads
```

The contract tests need a claude-core checkout with `node_modules`: set `CLAUDE_CORE_DIR`, default `../Claude`. They are skipped without one. They check that `dist/index.js` is identical to a fresh build of `src/`, so run `npm run build` and commit `dist/` with every source change.

## Release

1. Change `version` in both `module.json` and `package.json`. A contract test checks they match.
2. Run `npm test`, `npm run typecheck` and `npm run build`.
3. Commit, then tag: `git tag -a vX.Y.Z -m vX.Y.Z`.
4. Push the branch and the tag.
