# nim-proxy

A small proxy that lets OpenAI-style clients (Janitor AI, SillyTavern, Lorebary) talk to NVIDIA NIM.

- **No dependencies.** One `server.js`, Node 18+.
- **You type the real model name** (like `deepseek-ai/deepseek-v4.1-flash`). No secret aliases, so a name always means what it says.
- **The log tells you which names are live.** At startup it asks NVIDIA for its model list and prints a ✓ or ✗ for each recommended model. Every request line shows the exact model used.
- **Reasoning works.** Thinking is requested from the model, and the reasoning is shown in `<think>` tags (or hidden, or passed through, your choice).
- **No silent model swapping.** If a model fails you get an error saying which one. Fallbacks are off unless you turn them on.

## Quick start (Railway)

1. Put these files in a GitHub repo of your own (`server.js`, `package.json`, `models.json`, `README.md`).
2. In Railway, point your service at that repo (Settings → Source). Your public domain and existing variables stay as they are.
3. Add two variables:
   - `NIM_API_KEY`: your key from <https://build.nvidia.com/> (API keys).
   - `CLIENT_AUTH_KEY`: a password you make up, **16+ characters**. The proxy refuses to start without it, so strangers can't spend your NVIDIA quota.
4. Wait for the deploy, then open the logs. You should see the model list with ✓ marks.

## Janitor AI setup

| Field | Value |
|---|---|
| Proxy URL | `https://YOUR-DOMAIN/v1/chat/completions` |
| API key | your `CLIENT_AUTH_KEY` (**not** your NVIDIA key) |
| Model | a real name from the list below, e.g. `deepseek-ai/deepseek-v4.1-flash` |

After changing any of these, reload the Janitor page. It caches the old settings.

## Model names

Chat models with a free API endpoint on NVIDIA as of 2026-11-07:

| Type this in the model field | Model | Checked how |
|---|---|---|
| `deepseek-ai/deepseek-v4.1-flash` | DeepSeek V4.1 Flash | startup log |
| `z-ai/glm-5.3-flash` | GLM 5.3 Flash | startup log |
| `minimaxai/minimax-m3.1-flash` | MiniMax M3.1 Flash | startup log |
| `nvidia/nemotron-3-ultra-550b-a55b` | Nemotron 3 Ultra | startup log |
| `nvidia/nemotron-3.5-lightning-30b-a3b` | Nemotron 3.5 Lightning | startup log |
| `mistralai/mistral-large-4-1t-a52b` | Mistral Large 4 | startup log |
| `openai/gpt-oss-20b` | GPT-OSS 20B | startup log |
| `google/gemma-4-31b-it` | Gemma 4 31B | startup log |
| `nvidia/nemotron-3.5-super-vl-120b-a12b` | Nemotron 3.5 Super VL (124B, reasoning) | NVIDIA model page |
| `stepfun-ai/step-5-preview` | Step 5 Preview (600B, 1M context, reasoning) | NVIDIA model page |
| `meta/muse-glimmer-30b` | Muse Glimmer 30B (reasoning) | NVIDIA model page |
| `nvidia/nemotron-3.5-bolt-e4b` | Nemotron 3.5 Bolt E4B (small and fast, reasoning) | NVIDIA model page |

"Startup log" means the name was confirmed against NVIDIA's live list. "NVIDIA model page" means the name comes from the model's page on build.nvidia.com, which shows API code using that exact name. Your own startup log will mark each one ✓ or ✗, so trust that over this table.

**Known gone:** `mistralai/mistral-nemotron` failed the startup check (NVIDIA no longer lists it).

**Listed but not usable yet:** `moonshotai/kimi-k3.1-pro` appears on NVIDIA's model list, but its page says API access isn't available yet (preview and playground only). Don't expect it to work until NVIDIA opens it up. A "Free Endpoint" label on NVIDIA's list doesn't guarantee API access, so check the model's page for an API code example.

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
| `MIN_MAX_TOKENS` | number, default `8192`, `0` = off | With `THINKING=on`, raises a low `max_tokens` to at least this. Otherwise the thinking can use up the whole budget and you get an empty reply. |
| `REASONING_TAG` | default `think` | Tag name used by `show`. |

**If a model rejects the thinking settings** (a 400 error), the proxy retries once without them. If that works, it remembers that model and sends it plain requests until the proxy restarts. The log says so with a `[NOTE]` line.

**Known limits:**
- Thinking flags are best effort. Models use different switches, and I couldn't test against NVIDIA's live service. A model that ignores the flags will just answer however it normally does.
- `hide` can't remove thinking from a *streamed* reply when the model only sends a closing `</think>` with no opening tag (the text has already gone out). Non-streamed replies handle this case.
- `show` makes every reply start with a `<think>` block, which also becomes part of your chat history in most clients. Use `hide` if that bothers you.

## Other settings

| Variable | Default | Notes |
|---|---|---|
| `PORT` | `8080` | Railway sets this for you. |
| `FALLBACK_MODELS` | none | Comma-separated real model names. Tried in order if the requested model fails (rate limit, server error, not found, or no response). The response header `x-proxy-model` and the log both name the model that actually answered. |
| `UPSTREAM_TIMEOUT_MS` | `300000` | How long to wait for NVIDIA to start answering. |
| `STREAM_STALL_MS` | `120000` | Cuts a stream that goes silent this long. |
| `MAX_BODY_MB` | `25` | Largest request accepted. |
| `NIM_BASE_URL` | `https://integrate.api.nvidia.com/v1` | |
| `SKIP_VALIDATION` | off | Skips the startup model check. |
| `LOG_ALL_MODELS` | off | Prints NVIDIA's whole model list at startup. |
| `MODELS_FILE` | `./models.json` | |

## Endpoints

| Route | Auth | Purpose |
|---|---|---|
| `GET /health` | none | Is it up? Shows version and settings (never keys). |
| `GET /v1/models` | key | NVIDIA's live model list. |
| `POST /v1/chat/completions` | key | The chat endpoint. Streaming and non-streaming both work. |

Send the key as `Authorization: Bearer <CLIENT_AUTH_KEY>`. Your NVIDIA key stays on the server and never reaches the client.

## Reading the logs

| Log line | Meaning |
|---|---|
| `[MODELS] ✓ name` / `✗ name` | That model is / isn't on NVIDIA's list right now. |
| `[REQ 7] model=... stream=... ` | A request came in, and the exact model it will use. |
| `[REQ 7] sending ... with: thinking=on, max_tokens ...` | What the proxy added to the request. |
| `[DONE 7] model=... reply=N chars reasoning=N chars finish=...` | It worked. Shows how much reply text and reasoning came back. |
| `[WARN 7] ... produced no reply text` | The model returned only reasoning. If `finish=length`, it ran out of tokens. |
| `[FAIL 7] ... status=...` | The request failed. The same message is sent back to your client. |
| `[FALLBACK 7]` | A fallback model was used (only if `FALLBACK_MODELS` is set). |
| `[AUTH] rejected` | Someone used a wrong or missing `CLIENT_AUTH_KEY`. |

Prompts and replies are never logged, only names, sizes and timings.

## Troubleshooting

| Problem | Likely cause | Fix |
|---|---|---|
| Deploy keeps crashing, log says "cannot start" | `NIM_API_KEY` or `CLIENT_AUTH_KEY` missing, or the second is under 16 characters | Fix the variable. The log says which one. |
| 401 "Wrong or missing API key" | The key in your client doesn't match `CLIENT_AUTH_KEY` | Paste `CLIENT_AUTH_KEY` into the client's API key field. |
| 404 "model ... was not found" | NVIDIA removed or renamed it | Pick a ✓ name from the startup log. |
| 502 "NVIDIA rejected the NIM_API_KEY" | NVIDIA key expired or wrong | Make a new one at build.nvidia.com and update the variable. |
| 429 | NVIDIA's rate limit | Wait a bit, or set `FALLBACK_MODELS`. |
| Empty replies, `finish=length` in the log | Reasoning used all the tokens | Raise max tokens in your client, or raise `MIN_MAX_TOKENS`. |
| "Failed to fetch" in Janitor | Janitor cached old proxy settings | Reload the Janitor page. |

## Tests

`npm test` runs the proxy against a fake NIM server (no network or API key needed). It checks auth, streaming, all three reasoning modes, thinking-flag retry, fallback and the startup check.

These tests use a mock, so they can't prove how NVIDIA's real models behave. The first real deploy is the real test. If something misbehaves, the `[REQ]`, `[DONE]` and `[FAIL]` lines in your Railway log are the best thing to look at.
