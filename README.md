# nim-proxy

A small proxy that lets OpenAI-style clients (Janitor AI, SillyTavern, Lorebary) talk to NVIDIA NIM.

- **No dependencies.** One `server.js`, Node 20+.
- **You type the real model name** (like `minimaxai/minimax-m3.1-flash`). No secret aliases, so a name always means what it says.
- **The log tells you which names are live.** At startup it asks NVIDIA for its model list and prints a ✓ or ✗ for each recommended model. Every request line shows the exact model used.
- **Reasoning works.** Thinking is requested from the model, and the reasoning is shown in `<think>` tags (or hidden, or passed through, your choice).
- **No silent model swapping.** If a model fails you get an error saying which one. Fallbacks are off unless you turn them on.
- **Reasoning effort is a dial, for every model.** Add `:low`, `:medium`, `:high`, `:extra`, `:max` (or `:off`) to the model name. Models with a real effort setting get it; models without one get the closest thing (a short "think this much" note in the prompt). `GET /v1/effort` shows exactly what each level sends for each model.
- **Slow starts don't drop the chat.** If NVIDIA takes more than a few seconds to begin answering, the stream is opened early with keep-alives, so the client doesn't give up on a silent connection.
- **Rate limits are handled.** On a 429 the proxy waits a few seconds and retries the *same* model before giving up.

## Quick start (Railway)

1. Put these files in a GitHub repo of your own, keeping the folder layout: `server.js`, `package.json`, `models.json`, `railway.json`, `README.md`, `.gitignore`, and `test/run-tests.js`.
2. In Railway, point your service at that repo (Settings → Source). Your public domain and existing variables stay as they are.
3. Add two variables:
   - `NIM_API_KEY`: your key from <https://build.nvidia.com/> (API keys).
   - `CLIENT_AUTH_KEY`: a password you make up, **16+ characters**. The proxy refuses to start without it, so strangers can't spend your NVIDIA quota.
4. Wait for the deploy, then open the logs. You should see the model list with ✓ marks.
5. `railway.json` already tells Railway to use `/health` as the healthcheck and to restart the service if it crashes, so a bad deploy (for example a mistyped variable) never replaces the working one. Nothing to set up. (If you ever set a Healthcheck Path in the Railway dashboard, `railway.json` takes priority.)

## Janitor AI setup

| Field | Value |
|---|---|
| Proxy URL | `https://YOUR-DOMAIN/v1/chat/completions` |
| API key | your `CLIENT_AUTH_KEY` (**not** your NVIDIA key) |
| Model | a real name from the list below, e.g. `minimaxai/minimax-m3.1-flash`. Add `:low`, `:medium`, `:high`, `:extra`, `:max` or `:off` on the end to set reasoning effort (see below). |

After changing any of these, reload the Janitor page. It caches the old settings.

## Model names

Chat models with a free API endpoint on NVIDIA as of 2026-12-03 (roleplay picks first):

| Type this in the model field | Model | Checked how |
|---|---|---|
| `minimaxai/minimax-m3.1-flash` | MiniMax M3.1 Flash | startup log |
| `z-ai/glm-5.3-flash` | GLM 5.3 Flash | startup log |
| `nvidia/nemotron-3-ultra-550b-a55b` | Nemotron 3 Ultra | startup log |
| `nvidia/nemotron-3.5-lightning-30b-a3b` | Nemotron 3.5 Lightning | startup log |
| `mistralai/mistral-large-4-1t-a52b` | Mistral Large 4 | startup log |
| `stepfun-ai/step-5-preview` | Step 5 Preview (600B, 1M context, reasoning) | NVIDIA model page |
| `moonshotai/kimi-k3.1-pro` | Kimi K3.1 Pro (2.8T, 1M context, reasoning) | NVIDIA model page |
| `nvidia/nemotron-3.5-super-vl-120b-a12b` | Nemotron 3.5 Super VL (124B, reasoning) | NVIDIA model page |
| `poolside/laguna-xs-2.1` | Laguna XS 2.1 (33B MoE, 3B active, 262K context, built for agentic coding, reasoning on/off) | NVIDIA model page |
| `meta/muse-glimmer-30b` | Muse Glimmer 30B (reasoning) | NVIDIA model page |
| `nvidia/nemotron-3.5-bolt-e4b` | Nemotron 3.5 Bolt E4B (small and fast, reasoning) | NVIDIA model page |

"Startup log" means the name was confirmed against NVIDIA's live list. "NVIDIA model page" means the name comes from the model's page on build.nvidia.com, which shows API code using that exact name. Your own startup log will mark each one ✓ or ✗, so trust that over this table.

**Known gone** (NVIDIA answers `410 Gone`, so they were removed from `models.json`):

| Model | Retired |
|---|---|
| `deepseek-ai/deepseek-v4.1-flash` | 2026-11-16 (NVIDIA now lists no DeepSeek chat model) |
| `openai/gpt-oss-20b` | 2026-11-18 |
| `google/gemma-4-31b-it` | 2026-11-24 |
| `mistralai/mistral-nemotron` | earlier, failed the startup check |

Also retired earlier: `z-ai/glm-5.3` (2026-10-28, only the `-flash` version remains), `moonshotai/kimi-k3` (2026-10-15, replaced by K3.1 Pro) and `moonshotai/kimi-k2.6` (2026-11-15).

**Newly usable:** `moonshotai/kimi-k3.1-pro` was preview-only for a while. As of 2026-11-21 its NVIDIA page has a free API endpoint with a code example, so it's in `models.json` now. Kimi always thinks, and its default effort is `max`, which can mean a minute or more of thinking before the first word, so type `:low` or `:high` on it. A "Free Endpoint" label on NVIDIA's list doesn't guarantee API access, so check a model's page for an API code example.

NVIDIA adds and removes models all the time, so treat the table as a snapshot and trust your own log:

- The startup log prints ✓ / ✗ for every model in `models.json`.
- `GET /v1/models` (with your key) returns NVIDIA's full live list, with the recommended ones first.
- Set `LOG_ALL_MODELS=true` to print the entire list in the startup log.
- If you request a name that isn't on NVIDIA's list, the log prints a warning and a 404 error tells you which names were live at startup.

To change the recommended list, edit `models.json` (`recommended`). You can also add `aliases` there (short name → real name) if a client only accepts certain names. It's empty by default.

## Reasoning

Reasoning models "think" before answering, and NVIDIA's models don't all report it the same way. This proxy handles the common cases:

- Models that send thinking in a separate `reasoning_content` / `reasoning` field.
- Models that put `<think>...</think>` inside the reply text.

Three settings control it:

| Variable | Values | What it does |
|---|---|---|
| `REASONING` | `show` (default), `hide`, `passthrough` | `show` puts the thinking at the top of the reply inside `<think>` tags. `hide` removes it. `passthrough` leaves the fields untouched (for clients like SillyTavern that read `reasoning_content` themselves). |
| `THINKING` | `on` (default), `off`, `default` | `on` asks the model to think (sends `chat_template_kwargs` with `thinking` and `enable_thinking` set to true). `off` asks it not to. `default` sends nothing and lets each model do its own thing. |
| `REASONING_EFFORT` | `default` (default), `off`, `low`, `medium`, `high`, `extra`, `max` | Effort level used when the model name has no `:level` and the client doesn't send one. See the section above. |
| `MIN_MAX_TOKENS` | number, default `8192`, `0` = off | With thinking on and no effort level, raises a low `max_tokens` to at least this. With an effort level, the level's own floor is used instead. `0` turns all raising off. Without this the thinking can use up the whole budget and you get an empty reply. |
| `REASONING_TAG` | default `think` | Tag name used by `show`. |

## Reasoning effort (off / low / medium / high / extra / max)

Thinking tokens count against `max_tokens` and take time, so a model on full effort can spend most of its budget thinking. You can dial it down (or up) per request, **from any client**, by adding a level to the end of the model name:

| Type this | Meaning |
|---|---|
| `minimaxai/minimax-m3.1-flash:low` | think a little |
| `minimaxai/minimax-m3.1-flash:medium` | in between |
| `minimaxai/minimax-m3.1-flash:high` | think properly |
| `minimaxai/minimax-m3.1-flash:extra` | think harder ("extra high") |
| `minimaxai/minimax-m3.1-flash:max` | think as hard as the model allows |
| `minimaxai/minimax-m3.1-flash:off` | don't think at all (where the model allows it) |
| `minimaxai/minimax-m3.1-flash:default` | ignore any default level, behave as before |

The suffix is removed before the request goes to NVIDIA.

### How every model gets a level

Every level goes through two layers:

1. **The model's own setting**, when it has one (`reasoning_effort`, a thinking-token budget, and so on). This is the accurate one.
2. **A short prompt note** ("Reasoning effort: low. Think very briefly before replying..."), added to the last system message. It is softer, because the model decides how much to obey it, but it works on any model. In the default `EFFORT_HINT=auto` mode it is only added when layer 1 can't say it exactly: the model has no setting at all (Laguna), is missing that level (for example `:medium` on DeepSeek or GLM), or rejected its setting earlier. With a model's own setting that matches the level, your prompt is not touched.

Where the level comes from, strongest first:

1. **The model-name suffix** (above). This is the one that works in Janitor AI, where the model field is the only thing you can type.
2. **A level baked into an alias**: in `models.json`, `"aliases": { "fast": "minimaxai/minimax-m3.1-flash:low" }` lets you type just `fast`.
3. **The client's own `reasoning_effort` field.** SillyTavern's "Reasoning Effort" dropdown sends this. `min` counts as `low`, `auto` means "no preference".
4. **`default_effort` for that model** in `models.json`, e.g. `{ "id": "z-ai/glm-5.3-flash", "effort_style": "glm", "default_effort": "low" }`. Good for a model that thinks far too long when left alone.
5. **The `REASONING_EFFORT` variable** on Railway: `default` (nothing changes), `off`, `low`, `medium`, `high`, `extra` or `max`.

Every response carries an `x-proxy-effort` header with the level the model's own setting ended up at, and each `[REQ]` log line shows what was added.

### What each level sends

Models don't agree on how to ask for this, so each one in `models.json` has an `effort_style`:

| Level | `deepseek` | `effort` | `effort5` | `glm` | `strength` | `budget` | `none` |
|---|---|---|---|---|---|---|---|
| `off` | thinking off | can't switch off, uses `low` | can't switch off, uses `low` | can't switch off, uses `low` | can't switch off, uses `low` | thinking off | thinking off |
| `low` | `low` | `low` | `low` | `low` | `low` | 1024 thinking tokens | note |
| `medium` | `low` + note | `medium` | `medium` | `low` + note | `medium` | 2048 tokens | note |
| `high` | `high` | `high` | `high` | `high` | `high` | 4096 tokens | note |
| `extra` | `xhigh` | `high` + note | `xhigh` | `high` + note | `xhigh` | 8192 tokens | note |
| `max` | `max` | `high` + note | `max` | `max` | `xhigh` + note | 16384 tokens | note |

"+ note" means the model's own setting rounds **down** to the nearest level it has, and the prompt note says what you actually asked for. `GLM` never gets `medium` sent, because its template treats any unknown value as `max`. Every level also raises a too-low `max_tokens` to that level's floor (4096 / 6144 / 8192 / 16384 / 32768), so thinking can't eat the whole reply.

`effort3` (Kimi) is like `glm` but sends a top-level `reasoning_effort`: `low` is `low`, `medium` is `low` + note, `high` is `high`, `extra` is `high` + note, `max` is `max`, and `:off` becomes `low`.

You can see the exact table for your own setup at `GET /v1/effort` (send your key like for `/v1/models`).

### Which model uses which style

I looked these up in vendor docs and model pages, but I could not test against NVIDIA's hosted service, so treat the confidence column honestly:

| Model | Style | Confidence |
|---|---|---|
| `z-ai/glm-5.3-flash` | `glm` | Good. The model's docs list `reasoning_effort` low / high / max (default max), say anything else counts as max, and say thinking can't be turned off. |
| `minimaxai/minimax-m3.1-flash` | `effort5` | Good for MiniMax's own API (low / medium / high / xhigh / max, can't be turned off). Not confirmed that NVIDIA's copy reads a top-level `reasoning_effort`; if it doesn't, the prompt note is a fallback you can force with `"effort_hint": true`. |
| `mistralai/mistral-large-4-1t-a52b` | `effort` | Good. Docs list low / medium / high, and reject `none`. |
| `stepfun-ai/step-5-preview` | `effort` | Fair. The model page lists low / medium / high. |
| `moonshotai/kimi-k3.1-pro` | `effort3` | Good. NVIDIA's page example sends a top-level `reasoning_effort`, and Moonshot's docs list low / high / max (default max), always thinking. Some third-party pages mention a `medium`, so if `:medium` matters to you, compare `reasoning=` chars in the log. |
| `meta/muse-glimmer-30b` | `strength` | Good. `reasoning_strength` low / medium / high / xhigh, can't be turned off. |
| `poolside/laguna-xs-2.1` | `none` | Good. Poolside's template only has `enable_thinking` on or off (off by default in the template, so the proxy's default `THINKING=on` matters here). Levels use `:off` plus the prompt note. Laguna is tuned for coding and tool use, so for roleplay prefer MiniMax or GLM. |
| `nvidia/nemotron-3.5-lightning-30b-a3b`, `...-super-vl-120b-a12b`, `...-bolt-e4b` | `budget` | Fair. A thinking-token budget; NVIDIA documents `thinking_token_budget` for Lightning, and older Nemotron 3 models used `reasoning_budget`, so the proxy sends the budget under both names. Super VL and Bolt are assumed to behave the same. |
| `nvidia/nemotron-3-ultra-550b-a55b` | `budget` + note always on | Unsure. One integration lists it as a thinking on/off switch only, so the prompt note is kept on as a backup. |

**Check a model yourself:** send the same message with `:low` and `:max` and compare `reasoning=... chars` in the `[DONE]` log lines. If they come out the same, that model ignores its setting: set `"effort_hint": true` for it in `models.json` (always add the note), or change its `effort_style`.

### `models.json` options per model

| Field | What it does |
|---|---|
| `effort_style` | `deepseek`, `effort`, `effort5`, `effort3`, `glm`, `strength`, `budget` or `none`. (`deepseek` is kept in the code for when a DeepSeek model comes back; no model uses it today.) |
| `default_effort` | Level used when you type no `:level` (`off`, `low`, `medium`, `high`, `extra`, `max`). |
| `can_off` | `true` / `false`: override whether `:off` really switches thinking off. If `:off` doesn't save tokens on some model, set `false`. |
| `effort_hint` | `true`: always add the prompt note. `false`: never. Leave out for automatic. |

Top level: `levels` (max_tokens floor and thinking budget per level) and `hints` (the prompt note per level, in your own words) are editable too.

**If a model rejects its effort setting** (a 400), the proxy retries without just that setting, keeps thinking on, remembers that until restart, and from then on the prompt note covers the level. If a model rejects the note (for example a template with no system role), only the note is dropped.

**What this can't do:** it can't force a model to stop thinking part-way. Effort and budget are requests the model follows, and the prompt note is a polite suggestion.

## Reasoning basics

**If a model answers 400 to the extra settings**, the proxy peels them off one step at a time:

1. First it retries with the thinking flags but *without* the raised `max_tokens`. (A long chat plus a big `max_tokens` can simply not fit the model's context. That is a one-off, so thinking stays on for the next request.)
2. If that still fails, it retries plain. If plain works, the model is remembered as "doesn't take the thinking flags" and gets plain requests until the proxy restarts.

The same step-by-step peeling covers the other additions: the order is raised `max_tokens`, then the model's effort setting, then the prompt note, then the thinking flags. The log says what happened with a `[NOTE]` line.

**Known limits:**
- Thinking flags and effort settings are best effort. Models use different switches, and I couldn't test against NVIDIA's live service. A model that ignores the flags will just answer however it normally does.
- `hide` can't remove thinking from a *streamed* reply when the model only sends a closing `</think>` with no opening tag (the text has already gone out). Non-streamed replies handle this case.
- `show` makes every reply start with a `<think>` block, which also becomes part of your chat history in most clients. Use `hide` if that bothers you.

## Other settings

| Variable | Default | Notes |
|---|---|---|
| `PORT` | `8080` | Railway sets this for you. |
| `FALLBACK_MODELS` | none | Comma-separated real model names. Tried in order if the requested model fails (rate limit, server error, not found or retired (404/410), or no response). The response header `x-proxy-model` and the log both name the model that actually answered. |
| `EFFORT_HINT` | `auto` | The "think this much" prompt note. `auto`: only where a model's own setting can't express the level. `on`: always (alongside the model's setting). `off`: never. A model's own `effort_hint` in `models.json` beats this. |
| `EARLY_STREAM_AFTER_MS` | `8000` | For streamed chats: if NVIDIA hasn't answered after this long, open the stream anyway and send keep-alives (`0` = off). Quick failures stay normal HTTP errors; a failure after the stream opened is shown as a message in the chat. The `x-proxy-model` / `x-proxy-effort` headers are missing on streams that opened early (the log still has them). |
| `RATE_LIMIT_RETRIES` | `2` | After a 429 from NVIDIA, retry the same model this many times (`0` = off). Uses NVIDIA's `Retry-After` when it sends one, otherwise waits 2s, then 4s. |
| `RATE_LIMIT_MAX_WAIT_MS` | `10000` | Longest single wait before a retry. If NVIDIA asks for longer, the proxy doesn't wait and returns the 429 (or moves to a fallback model, if you set one). |
| `UPSTREAM_TIMEOUT_MS` | `300000` | How long to wait for NVIDIA to start answering. |
| `STREAM_STALL_MS` | `120000` | Cuts a stream that goes silent this long. |
| `MAX_BODY_MB` | `25` | Largest request accepted. |
| `NIM_BASE_URL` | `https://integrate.api.nvidia.com/v1` | |
| `SKIP_VALIDATION` | off | Skips the startup model check. |
| `LOG_ALL_MODELS` | off | Prints NVIDIA's whole model list at startup. |
| `MODELS_FILE` | `./models.json` | |

Number settings must be whole numbers. A typo like `UPSTREAM_TIMEOUT_MS=ten` stops the proxy at startup with a message instead of being quietly ignored.

## Endpoints

| Route | Auth | Purpose |
|---|---|---|
| `GET /health` | none | Is it up? Shows version and settings (never keys). Point Railway's Healthcheck Path here. |
| `GET /v1/models` | key | NVIDIA's live model list. |
| `GET /v1/effort` | key | What every level sends for every recommended model, whether the prompt note is used, and each model's defaults. |
| `POST /v1/chat/completions` | key | The chat endpoint. Streaming and non-streaming both work. |

Send the key as `Authorization: Bearer <CLIENT_AUTH_KEY>`. Your NVIDIA key stays on the server and never reaches the client.

## Reading the logs

| Log line | Meaning |
|---|---|
| `[MODELS] ✓ name` / `✗ name` | That model is / isn't on NVIDIA's list right now. |
| `[REQ 7] model=... stream=... ` | A request came in, and the exact model it will use. |
| `[REQ 7] sending ... with: thinking=on, reasoning_effort=high, effort_hint, max_tokens ...` | What the proxy added to the request (`effort_hint` = the prompt note). |
| `[DONE 7] model=... reply=N chars reasoning=N chars finish=...` | It worked. Shows how much reply text and reasoning came back. |
| `[WARN 7] ... produced no reply text` | The model returned only reasoning. If `finish=length`, it ran out of tokens. |
| `[FAIL 7] ... status=...` | The request failed. The same message is sent back to your client. |
| `[WAIT 7]` | NVIDIA was slow, so the stream was opened early with keep-alives. |
| `[RETRY 7]` | NVIDIA said 429, the proxy is waiting and will retry the same model. |
| `[FALLBACK 7]` | A fallback model was used (only if `FALLBACK_MODELS` is set). |
| `[AUTH] rejected` | Someone used a wrong or missing `CLIENT_AUTH_KEY`. Shown at most every 30 seconds, with a count of the ones skipped, so bots can't flood your log. |

Prompts and replies are never logged, only names, sizes and timings.

## Troubleshooting

| Problem | Likely cause | Fix |
|---|---|---|
| Deploy keeps crashing, log says "cannot start" | `NIM_API_KEY` or `CLIENT_AUTH_KEY` missing, or the second is under 16 characters | Fix the variable. The log says which one. |
| 401 "Wrong or missing API key" | The key in your client doesn't match `CLIENT_AUTH_KEY` | Paste `CLIENT_AUTH_KEY` into the client's API key field. |
| 404 "model ... was not found" | NVIDIA removed or renamed it | Pick a ✓ name from the startup log. |
| 502 "NVIDIA rejected the NIM_API_KEY" | NVIDIA key expired or wrong | Make a new one at build.nvidia.com and update the variable. |
| 429 | NVIDIA's rate limit, and the automatic retries didn't clear it | Wait a bit, raise `RATE_LIMIT_RETRIES`, or set `FALLBACK_MODELS`. |
| Empty replies, `finish=length` in the log | Reasoning used all the tokens | Use a lower level (`:low`, or `:off`), raise max tokens in your client, or raise `MIN_MAX_TOKENS`. |
| `Client disconnected before NVIDIA answered` in the log, mostly on one model | The model was slow to start (queue or long thinking) and Janitor or your browser gave up first | Use a lower level (`:low`, or `:off` where possible) so it starts answering sooner. `EARLY_STREAM_AFTER_MS` keeps the connection alive meanwhile, but can't help if the client itself has a short timeout. |
| `:low` and `:max` feel the same | The model ignores its effort setting | Compare `reasoning=` in the `[DONE]` lines; if equal, set `"effort_hint": true` for the model (see above) or check `GET /v1/effort`. |
| "Failed to fetch" in Janitor | Janitor cached old proxy settings | Reload the Janitor page. |

## Tests

`npm test` runs the proxy against a fake NIM server (no network or API key needed). It checks auth, streaming, all three reasoning modes, every effort style and level, the prompt note, per-model options, alias levels, the early-stream keep-alive, the thinking-flag / effort / note / `max_tokens` retries, 429 retries, fallback, the startup check and bad settings. The test file lives in `test/`, because `npm test` and the test itself both expect it there.

These tests use a mock, so they can't prove how NVIDIA's real models behave. The first real deploy is the real test. If something misbehaves, the `[REQ]`, `[DONE]` and `[FAIL]` lines in your Railway log are the best thing to look at.
