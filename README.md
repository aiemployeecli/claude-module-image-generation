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
- **`list_models`** shows her the permitted models, what each supports (aspect ratios, resolutions, formats) and the price per image.
- **Price check first.** Before each call the module looks up the per-image price. If it can't find one and has no earlier cost for that model, it refuses.
- **Daily limit.** Spend is counted per UTC day, from the cost OpenRouter reports for each call. A call that would pass `daily_limit_usd` is refused. A limit of `0` turns generation off. The limit resets at 00:00 UTC.
- **Billed but unusable still counts.** If OpenRouter bills a call but no image comes back, or the images can't be saved, the cost still counts against the limit. A failed call that OpenRouter didn't bill costs nothing.
- **Output folder.** Each call saves its images in a new folder in the system temp dir (`image-generation-XXXX`). The result lists the file paths. She copies the file into her repo, or into her outbox. Folders older than 24 hours are deleted.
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
3. **Pick a model.** In the bot DM, each command shows a diff to confirm. Public model ids are at `GET https://openrouter.ai/api/v1/images/models` (no key needed). For example:
   ```text
   config image-generation model "google/gemini-3.1-flash-image"
   ```
   Optional:
   ```text
   config image-generation allowed_models ["openai/gpt-image-2","black-forest-labs/flux-3-image"]
   config image-generation daily_limit_usd 3
   config image-generation max_images_per_call 1
   config image-generation prompt_guide "Acme/claude-plugins:plugins/marketing/skills/image-generation"
   ```
4. **Check.** Send `modules` (or `status`). The module reports healthy, or says what's wrong.

### Config

| Key | Default | Meaning |
|---|---|---|
| `model` | (none) | Default model id. `generate` refuses until it is set |
| `allowed_models` | `[]` | Extra model ids she may choose per call |
| `daily_limit_usd` | `5` | Spend cap per UTC day. `0` disables generation |
| `max_images_per_call` | `2` | Most images in one call, 1-4 |
| `prompt_guide` | `""` | Repo and folder with your team's prompt-writing advice. `list_models` gives it to her, and she reads it with `git.sync`. Empty means she uses the built-in checklist |
| `allow_data_collection` | `false` | When false, requests only go to providers that don't collect data. If none qualifies for a model, the error says so |

## Costs and privacy

- Every image costs money. The result says what the call cost and how much of the day's limit is spent.
- Cost is OpenRouter's reported cost. If it is missing, the module records its price estimate and marks it as estimated.
- The prompts go to OpenRouter and to the model's provider. Her instructions tell her not to put personal data or confidential customer details in prompts.
- By default OpenRouter is asked to use only providers that don't collect data (`allow_data_collection` is `false`). Some models may not be available under that rule. Set it to `true` only if your team accepts that.
- The key is only used in the `Authorization` header to `openrouter.ai`. It is removed from errors and logs.

## Health messages

The health check is cached for 5 minutes. It reports the first of these that applies:

- `OPENROUTER_API_KEY is not set: fly secrets set OPENROUTER_API_KEY=... -a <app>`
- `no model configured: config image-generation model "<id>"`
- `OpenRouter rejected OPENROUTER_API_KEY`
- `model not offered by OpenRouter's image API: <ids>` (a configured `model` or `allowed_models` id is not in the list)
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
