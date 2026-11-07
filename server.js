'use strict';

/*
 * nim-proxy: a small OpenAI-compatible front door for NVIDIA NIM.
 * No dependencies, just Node 18+ (built-in http + fetch).
 *
 * You type the REAL NIM model name (e.g. deepseek-ai/deepseek-v4.1-flash)
 * into your client. The startup log lists which names are live right now.
 */

const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const VERSION = '1.0.0';
const env = process.env;

// ---------------------------------------------------------------- config

function intEnv(name, def) {
  const v = parseInt(env[name], 10);
  return Number.isFinite(v) ? v : def;
}
function boolEnv(name) {
  return /^(1|true|yes|on)$/i.test((env[name] || '').trim());
}

const CONFIG = {
  port: intEnv('PORT', 8080),
  nimKey: (env.NIM_API_KEY || '').trim(),
  clientKey: (env.CLIENT_AUTH_KEY || '').trim(),
  baseUrl: (env.NIM_BASE_URL || 'https://integrate.api.nvidia.com/v1').trim().replace(/\/+$/, ''),
  reasoning: (env.REASONING || 'show').trim().toLowerCase(), // show | hide | passthrough
  thinking: (env.THINKING || 'on').trim().toLowerCase(), // on | off | default
  reasoningTag: (env.REASONING_TAG || 'think').trim().replace(/[^a-z0-9_-]/gi, '') || 'think',
  minMaxTokens: intEnv('MIN_MAX_TOKENS', 8192), // 0 disables
  timeoutMs: intEnv('UPSTREAM_TIMEOUT_MS', 300000),
  stallMs: intEnv('STREAM_STALL_MS', 120000),
  maxBodyBytes: intEnv('MAX_BODY_MB', 25) * 1024 * 1024,
  skipValidation: boolEnv('SKIP_VALIDATION'),
  logAllModels: boolEnv('LOG_ALL_MODELS'),
  modelsFile: env.MODELS_FILE || path.join(__dirname, 'models.json'),
};

const configProblems = [];
if (!CONFIG.nimKey) {
  configProblems.push('NIM_API_KEY is not set. Add it in your host\'s variables (your key from build.nvidia.com).');
}
if (!CONFIG.clientKey) {
  configProblems.push('CLIENT_AUTH_KEY is not set. Make up a password of 16+ characters, add it as a variable, and paste the same value into your client\'s API key field.');
} else if (CONFIG.clientKey.length < 16) {
  configProblems.push('CLIENT_AUTH_KEY is too short (needs 16+ characters). Anyone who guesses it can spend your NVIDIA quota.');
}
if (!['show', 'hide', 'passthrough'].includes(CONFIG.reasoning)) {
  configProblems.push(`REASONING must be show, hide or passthrough (got "${CONFIG.reasoning}").`);
}
if (!['on', 'off', 'default'].includes(CONFIG.thinking)) {
  configProblems.push(`THINKING must be on, off or default (got "${CONFIG.thinking}").`);
}
if (configProblems.length) {
  console.error(`[PROXY] nim-proxy v${VERSION} cannot start:`);
  for (const p of configProblems) console.error(`[PROXY]  - ${p}`);
  process.exit(1);
}

// ---------------------------------------------------------------- models.json

let RECOMMENDED = [];
let ALIASES = {};
try {
  const m = JSON.parse(fs.readFileSync(CONFIG.modelsFile, 'utf8'));
  if (Array.isArray(m.recommended)) RECOMMENDED = m.recommended.filter((x) => x && typeof x.id === 'string');
  if (m.aliases && typeof m.aliases === 'object') ALIASES = m.aliases;
} catch (e) {
  console.error(`[MODELS] Could not read ${CONFIG.modelsFile}: ${e.message} (continuing without it)`);
}

function resolveModel(name) {
  const n = String(name || '').trim();
  if (!n) return '';
  const key = Object.keys(ALIASES).find((k) => k.toLowerCase() === n.toLowerCase());
  return key ? String(ALIASES[key]) : n;
}

const FALLBACKS = (env.FALLBACK_MODELS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean)
  .map(resolveModel);

// ---------------------------------------------------------------- small helpers

const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest();
const CLIENT_KEY_HASH = sha256(CONFIG.clientKey);

function isAuthorized(req) {
  const h = String(req.headers['authorization'] || '');
  let token = '';
  if (/^bearer\s+/i.test(h)) token = h.replace(/^bearer\s+/i, '').trim();
  else token = String(req.headers['x-api-key'] || '').trim();
  if (!token) return false;
  return crypto.timingSafeEqual(sha256(token), CLIENT_KEY_HASH);
}

function setCors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'authorization, content-type, x-api-key');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Expose-Headers', 'x-proxy-model, x-proxy-fallback');
}

function sendJson(res, status, obj, extraHeaders) {
  const body = JSON.stringify(obj);
  res.writeHead(status, Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, extraHeaders || {}));
  res.end(body);
}

function sendError(res, status, message, code) {
  sendJson(res, status, {
    error: { message, type: status >= 500 ? 'proxy_error' : 'invalid_request_error', code: code || String(status) },
  });
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let tooBig = false;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        tooBig = true;
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (tooBig) reject(Object.assign(new Error(`Request body is larger than ${Math.round(limit / 1048576)} MB`), { status: 413 }));
      else resolve(Buffer.concat(chunks));
    });
    req.on('error', reject);
  });
}

function secs(ms) {
  return (ms / 1000).toFixed(1) + 's';
}

// ---------------------------------------------------------------- live model list

let live = null; // { ids:Set, list:[], at:number }
const LIVE_TTL_MS = 10 * 60 * 1000;

async function fetchLiveModels(force) {
  if (!force && live && Date.now() - live.at < LIVE_TTL_MS) return live;
  const r = await fetch(`${CONFIG.baseUrl}/models`, {
    headers: { Authorization: `Bearer ${CONFIG.nimKey}` },
    signal: AbortSignal.timeout(20000),
  });
  if (!r.ok) throw new Error(`NVIDIA answered HTTP ${r.status}`);
  const j = await r.json();
  const list = (j.data || []).map((m) => m && m.id).filter(Boolean);
  live = { ids: new Set(list), list, at: Date.now() };
  return live;
}

async function startupCheck() {
  if (CONFIG.skipValidation) {
    console.log('[MODELS] Startup check skipped (SKIP_VALIDATION is set).');
    return;
  }
  console.log('[MODELS] Asking NVIDIA which models are live right now...');
  let data;
  try {
    data = await fetchLiveModels(true);
  } catch (e) {
    console.error(`[MODELS] Could not fetch NVIDIA's model list: ${e.message}`);
    console.error('[MODELS] The proxy still works; the check will retry on the next /v1/models request.');
    return;
  }
  console.log(`[MODELS] NVIDIA lists ${data.ids.size} models in total.`);
  const good = [];
  for (const m of RECOMMENDED) {
    if (data.ids.has(m.id)) {
      good.push(m.id);
      console.log(`[MODELS]  ✓ ${m.id}${m.name ? '  (' + m.name + ')' : ''}`);
    } else {
      console.error(`[MODELS]  ✗ ${m.id}  - NOT on NVIDIA's list right now (removed or renamed). Don't use it.`);
    }
  }
  if (good.length) {
    console.log('[MODELS] Type one of the ✓ names above into your client\'s model field.');
  }
  for (const [alias, target] of Object.entries(ALIASES)) {
    const ok = data.ids.has(target);
    console.log(`[MODELS]  alias "${alias}" -> ${target} ${ok ? '✓' : '✗ (target not live)'}`);
  }
  if (CONFIG.logAllModels) {
    console.log('[MODELS] Everything NVIDIA lists:');
    for (const id of [...data.list].sort()) console.log(`[MODELS]   ${id}`);
  } else {
    console.log('[MODELS] To see all of them, open /v1/models on this proxy, or set LOG_ALL_MODELS=true.');
  }
}

// ---------------------------------------------------------------- reasoning handling

const OPEN_RE = /<think(?:ing)?>/i;
const CLOSE_RE = /<\/think(?:ing)?>/i;

// Streaming remover for inline <think>...</think> blocks (tags may be split across chunks).
function makeThinkStripper() {
  let inside = false;
  let buf = '';
  let trimLead = false;

  function partialLen(text, tags) {
    const lt = text.lastIndexOf('<');
    if (lt < 0) return 0;
    const tail = text.slice(lt).toLowerCase();
    return tags.some((t) => t.length > tail.length && t.startsWith(tail)) ? tail.length : 0;
  }

  return {
    push(text) {
      buf += text;
      let out = '';
      for (;;) {
        if (!inside) {
          if (trimLead) {
            buf = buf.replace(/^\s+/, '');
            if (buf) trimLead = false;
          }
          const m = OPEN_RE.exec(buf);
          if (m) {
            out += buf.slice(0, m.index);
            buf = buf.slice(m.index + m[0].length);
            inside = true;
            continue;
          }
          const keep = partialLen(buf, ['<think>', '<thinking>']);
          out += buf.slice(0, buf.length - keep);
          buf = buf.slice(buf.length - keep);
          break;
        } else {
          const m = CLOSE_RE.exec(buf);
          if (m) {
            buf = buf.slice(m.index + m[0].length);
            inside = false;
            trimLead = true;
            continue;
          }
          const keep = partialLen(buf, ['</think>', '</thinking>']);
          buf = buf.slice(buf.length - keep);
          break;
        }
      }
      return out;
    },
    flush() {
      const out = inside ? '' : buf;
      buf = '';
      return out;
    },
  };
}

// Whole-message version for non-streaming replies.
function stripThinkFull(text) {
  let t = String(text);
  t = t.replace(/<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>\s*/gi, '');
  if (!OPEN_RE.test(t) && CLOSE_RE.test(t)) t = t.replace(/^[\s\S]*?<\/think(?:ing)?>\s*/i, '');
  t = t.replace(/<think(?:ing)?>[\s\S]*$/i, '');
  return t;
}

function pickReasoning(obj) {
  const r = obj.reasoning_content !== undefined && obj.reasoning_content !== null ? obj.reasoning_content : obj.reasoning;
  return typeof r === 'string' ? r : '';
}

function isEmptyChoice(ch) {
  const d = ch.delta || {};
  const noText = d.content === undefined || d.content === null || d.content === '';
  return !ch.finish_reason && !d.role && !d.tool_calls && !d.function_call && noText;
}

function transformStreamChunk(obj, states, stats) {
  if (obj && obj.usage && obj.usage.completion_tokens) stats.completionTokens = obj.usage.completion_tokens;
  if (!obj || !Array.isArray(obj.choices)) return obj;
  const mode = CONFIG.reasoning;
  const open = `<${CONFIG.reasoningTag}>\n`;
  const close = `</${CONFIG.reasoningTag}>`;

  for (const ch of obj.choices) {
    const idx = ch.index || 0;
    let st = states.get(idx);
    if (!st) {
      st = { open: false, stripper: mode === 'hide' ? makeThinkStripper() : null };
      states.set(idx, st);
    }
    if (ch.finish_reason) stats.finish = ch.finish_reason;
    const d = ch.delta;
    if (!d) continue;

    const r = pickReasoning(d);
    if (r) stats.reasoning += r.length;
    const c = typeof d.content === 'string' ? d.content : '';

    if (mode === 'passthrough') {
      stats.content += c.length;
      continue;
    }

    delete d.reasoning_content;
    delete d.reasoning;

    if (mode === 'hide') {
      let visible = c ? st.stripper.push(c) : '';
      if (ch.finish_reason) visible += st.stripper.flush();
      if (typeof d.content === 'string' || visible) d.content = visible;
      stats.content += visible.length;
    } else {
      // show: fold reasoning into the content, wrapped in <think> tags
      let out = '';
      if (r) {
        if (!st.open) {
          out += open;
          st.open = true;
        }
        out += r;
      }
      if (c) {
        if (st.open) {
          out += `\n${close}\n\n`;
          st.open = false;
        }
        out += c;
        stats.content += c.length;
      }
      if (ch.finish_reason && st.open) {
        out += `\n${close}`;
        st.open = false;
      }
      if (r || c || out) d.content = out;
    }
  }

  if (mode === 'hide' && obj.choices.length > 0 && !obj.usage && obj.choices.every(isEmptyChoice)) return null;
  return obj;
}

function transformFull(obj, stats) {
  if (obj && obj.usage && obj.usage.completion_tokens) stats.completionTokens = obj.usage.completion_tokens;
  if (!obj || !Array.isArray(obj.choices)) return obj;
  const mode = CONFIG.reasoning;
  for (const ch of obj.choices) {
    if (ch.finish_reason) stats.finish = ch.finish_reason;
    const m = ch.message;
    if (!m) continue;
    const r = pickReasoning(m);
    if (r) stats.reasoning += r.length;
    if (mode === 'passthrough') {
      stats.content += typeof m.content === 'string' ? m.content.length : 0;
      continue;
    }
    delete m.reasoning_content;
    delete m.reasoning;
    let content = typeof m.content === 'string' ? m.content : '';
    if (mode === 'hide') content = stripThinkFull(content);
    stats.content += content.length; // the model's own reply text, without our <think> wrapper
    if (mode === 'show' && r.trim()) {
      content = `<${CONFIG.reasoningTag}>\n${r.trim()}\n</${CONFIG.reasoningTag}>\n\n${content}`;
    }
    if (typeof m.content === 'string' || content) m.content = content;
  }
  return obj;
}

// ---------------------------------------------------------------- upstream error text

function extractMessage(text) {
  let msg = String(text || '').trim();
  try {
    const j = JSON.parse(msg);
    const cand =
      (j && j.error && (j.error.message || (typeof j.error === 'string' ? j.error : null))) ||
      (j && (j.detail || j.message || j.title));
    if (cand) msg = typeof cand === 'string' ? cand : JSON.stringify(cand);
  } catch (_) {
    /* not JSON, keep raw text */
  }
  return msg.replace(/\s+/g, ' ').slice(0, 400) || '(empty response)';
}

function goodNamesHint() {
  const names = live ? RECOMMENDED.filter((m) => live.ids.has(m.id)).map((m) => m.id) : RECOMMENDED.map((m) => m.id);
  return names.length ? ` Names that were live at startup: ${names.join(', ')}.` : '';
}

// ---------------------------------------------------------------- chat handler

let reqCounter = 0;
const plainModels = new Set(); // models that rejected our thinking / max_tokens tweaks

function buildPayload(body, model, withTweaks) {
  const payload = Object.assign({}, body, { model });
  const tweaks = [];
  if (withTweaks) {
    if (CONFIG.thinking !== 'default' && payload.chat_template_kwargs === undefined) {
      const on = CONFIG.thinking === 'on';
      payload.chat_template_kwargs = { thinking: on, enable_thinking: on };
      tweaks.push(`thinking=${CONFIG.thinking}`);
    }
    if (CONFIG.thinking === 'on' && CONFIG.minMaxTokens > 0) {
      const cur = Number(payload.max_tokens);
      if (!Number.isFinite(cur) || cur < CONFIG.minMaxTokens) {
        payload.max_tokens = CONFIG.minMaxTokens;
        tweaks.push(`max_tokens ${Number.isFinite(cur) ? cur : 'unset'}->${CONFIG.minMaxTokens}`);
      }
    }
  }
  return { payload, tweaks };
}

async function handleChat(req, res) {
  const id = ++reqCounter;
  const t0 = Date.now();

  let raw;
  try {
    raw = await readBody(req, CONFIG.maxBodyBytes);
  } catch (e) {
    return sendError(res, e.status || 400, e.message || 'Could not read request body');
  }
  let body;
  try {
    body = JSON.parse(raw.toString('utf8'));
  } catch (_) {
    return sendError(res, 400, 'Request body is not valid JSON.');
  }
  if (!body || typeof body !== 'object' || !Array.isArray(body.messages)) {
    return sendError(res, 400, 'Request must include a "messages" array.');
  }

  const requested = String(body.model || '').trim();
  const primary = resolveModel(requested);
  if (!primary) {
    const example = RECOMMENDED[0] ? RECOMMENDED[0].id : 'deepseek-ai/deepseek-v4.1-flash';
    return sendError(res, 400, `No model name was sent. Put a real NVIDIA NIM model name in your client's model field, for example "${example}".${goodNamesHint()}`);
  }

  const wantStream = body.stream === true;
  const ctx = { abortCtl: null, clientGone: false, stalled: false };
  res.on('close', () => {
    if (!res.writableEnded) {
      ctx.clientGone = true;
      if (ctx.abortCtl) ctx.abortCtl.abort();
    }
  });

  console.log(
    `[REQ ${id}] model=${primary}${requested !== primary ? ` (alias "${requested}")` : ''} stream=${wantStream} thinking=${CONFIG.thinking} reasoning=${CONFIG.reasoning} messages=${body.messages.length}`
  );
  if (live && !live.ids.has(primary)) {
    console.error(`[WARN ${id}] "${primary}" is not on NVIDIA's model list as of the last check; it will probably fail.`);
  }

  async function sendUpstream(model, payload) {
    const ctl = new AbortController();
    ctx.abortCtl = ctl;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      ctl.abort();
    }, CONFIG.timeoutMs);
    try {
      const r = await fetch(`${CONFIG.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${CONFIG.nimKey}`,
          'Content-Type': 'application/json',
          Accept: payload.stream ? 'text/event-stream' : 'application/json',
        },
        body: JSON.stringify(payload),
        signal: ctl.signal,
      });
      clearTimeout(timer);
      if (r.ok) return { ok: true, upstream: r, model };
      const text = await r.text().catch(() => '');
      return {
        ok: false,
        status: r.status,
        message: extractMessage(text),
        model,
        retryable: r.status === 429 || r.status === 404 || r.status >= 500,
      };
    } catch (e) {
      clearTimeout(timer);
      if (ctx.clientGone) return { ok: false, status: 0, message: 'client disconnected', model, retryable: false };
      const why = timedOut
        ? `NVIDIA did not answer within ${Math.round(CONFIG.timeoutMs / 1000)}s`
        : `could not reach NVIDIA (${(e.cause && e.cause.code) || e.message})`;
      return { ok: false, status: 0, message: why, model, retryable: true };
    }
  }

  async function attempt(model) {
    const withTweaks = !plainModels.has(model);
    const { payload, tweaks } = buildPayload(body, model, withTweaks);
    if (tweaks.length) console.log(`[REQ ${id}] sending ${model} with: ${tweaks.join(', ')}`);
    const first = await sendUpstream(model, payload);
    if (!first.ok && first.status === 400 && tweaks.length) {
      console.error(`[WARN ${id}] ${model} answered 400 ("${first.message}"); retrying without the thinking/max_tokens tweaks.`);
      const plain = buildPayload(body, model, false).payload;
      const second = await sendUpstream(model, plain);
      if (second.ok) {
        plainModels.add(model);
        console.log(`[NOTE ${id}] ${model} works without the tweaks. Sending it plain requests from now on (until the proxy restarts).`);
      }
      return second;
    }
    return first;
  }

  const candidates = [primary, ...FALLBACKS.filter((m) => m !== primary)];
  let result = null;
  for (let i = 0; i < candidates.length; i++) {
    if (i > 0) console.error(`[FALLBACK ${id}] ${candidates[i - 1]} failed (${result.status || 'no response'}: ${result.message}). Trying ${candidates[i]}.`);
    result = await attempt(candidates[i]);
    if (result.ok || ctx.clientGone || !result.retryable) break;
  }

  if (!result.ok) {
    if (ctx.clientGone) {
      console.log(`[GONE ${id}] client disconnected before ${result.model} answered.`);
      return;
    }
    let status;
    let message;
    const s = result.status;
    if (s === 401 || s === 403) {
      status = 502;
      message = `NVIDIA rejected the NIM_API_KEY stored on the proxy (HTTP ${s}). Generate a fresh key at build.nvidia.com and update the variable.`;
    } else if (s === 404) {
      status = 404;
      message = `NVIDIA says model "${result.model}" was not found: ${result.message}.${goodNamesHint()}`;
    } else if (s === 400 || s === 422 || s === 429) {
      status = s === 422 ? 400 : s;
      message = `${result.model}: NVIDIA returned ${s}: ${result.message}`;
    } else {
      status = 502;
      message = `${result.model}: ${s ? 'NVIDIA returned ' + s + ': ' : ''}${result.message}`;
    }
    console.error(`[FAIL ${id}] model=${result.model} status=${s || 'none'} after ${secs(Date.now() - t0)}: ${result.message}`);
    return sendError(res, status, `[nim-proxy] ${message}`, 'upstream_error');
  }

  const { upstream, model } = result;
  const headers = { 'x-proxy-model': model };
  if (model !== primary) headers['x-proxy-fallback'] = 'true';
  const ct = String(upstream.headers.get('content-type') || '');
  const stats = { content: 0, reasoning: 0, finish: null, completionTokens: null };

  try {
    if (wantStream && ct.includes('text/event-stream')) {
      await pipeStream(ctx, upstream, res, headers, stats, id);
    } else {
      const text = await upstream.text();
      let obj = null;
      try {
        obj = JSON.parse(text);
      } catch (_) {
        /* pass through below */
      }
      if (!obj) {
        res.writeHead(200, Object.assign({ 'Content-Type': ct || 'text/plain' }, headers));
        res.end(text);
      } else {
        transformFull(obj, stats);
        sendJson(res, 200, obj, headers);
      }
    }
  } catch (e) {
    if (!ctx.clientGone) {
      console.error(`[FAIL ${id}] model=${model} broke while reading the reply: ${e.message}`);
      if (!res.headersSent) sendError(res, 502, `[nim-proxy] ${model}: connection to NVIDIA broke (${e.message})`, 'upstream_error');
      else res.end();
    }
    return;
  }

  if (ctx.clientGone) {
    console.log(`[GONE ${id}] model=${model} client disconnected after ${secs(Date.now() - t0)}.`);
    return;
  }
  console.log(
    `[DONE ${id}] model=${model} ${secs(Date.now() - t0)} reply=${stats.content} chars reasoning=${stats.reasoning} chars finish=${stats.finish || '?'}${stats.completionTokens ? ' tokens=' + stats.completionTokens : ''}`
  );
  if (stats.content === 0 && CONFIG.reasoning !== 'passthrough') {
    console.error(
      `[WARN ${id}] ${model} produced no reply text.${stats.finish === 'length' ? ' It ran out of max_tokens (probably spent on reasoning). Raise max tokens in your client or MIN_MAX_TOKENS here.' : ''}`
    );
  }
}

async function pipeStream(ctx, upstream, res, extraHeaders, stats, id) {
  res.writeHead(
    200,
    Object.assign(
      {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      },
      extraHeaders
    )
  );
  if (typeof res.flushHeaders === 'function') res.flushHeaders();

  const reader = upstream.body.getReader();
  const decoder = new TextDecoder();
  const states = new Map();
  let buf = '';
  let lastWrite = Date.now();
  let sawDone = false;
  let stallTimer = null;

  const write = (s) => {
    if (ctx.clientGone || res.writableEnded) return;
    lastWrite = Date.now();
    res.write(s);
  };
  const armStall = () => {
    clearTimeout(stallTimer);
    stallTimer = setTimeout(() => {
      ctx.stalled = true;
      if (ctx.abortCtl) ctx.abortCtl.abort();
    }, CONFIG.stallMs);
  };
  const keepalive = setInterval(() => {
    if (Date.now() - lastWrite > 10000) write(': keepalive\n\n');
  }, 5000);

  const handleEvent = (event) => {
    for (const line of event.split('\n')) {
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (!payload) continue;
      if (payload === '[DONE]') {
        sawDone = true;
        write('data: [DONE]\n\n');
        continue;
      }
      let obj;
      try {
        obj = JSON.parse(payload);
      } catch (_) {
        write(`${line}\n\n`);
        continue;
      }
      const out = transformStreamChunk(obj, states, stats);
      if (out) write(`data: ${JSON.stringify(out)}\n\n`);
    }
  };

  armStall();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      armStall();
      buf += decoder.decode(value, { stream: true }).replace(/\r/g, '');
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const event = buf.slice(0, i);
        buf = buf.slice(i + 2);
        handleEvent(event);
      }
    }
    if (buf.trim()) handleEvent(buf);
    if (!sawDone) write('data: [DONE]\n\n');
  } catch (e) {
    if (!ctx.clientGone) {
      const msg = ctx.stalled ? `no data from NVIDIA for ${Math.round(CONFIG.stallMs / 1000)}s` : e.message;
      console.error(`[FAIL ${id}] stream broke: ${msg}`);
      write(`data: ${JSON.stringify({ error: { message: `[nim-proxy] stream from NVIDIA broke: ${msg}`, type: 'upstream_error' } })}\n\n`);
      write('data: [DONE]\n\n');
    }
  } finally {
    clearInterval(keepalive);
    clearTimeout(stallTimer);
    if (!res.writableEnded) res.end();
  }
}

// ---------------------------------------------------------------- other routes

async function handleModels(res) {
  let ids = [];
  try {
    ids = (await fetchLiveModels(false)).list;
  } catch (e) {
    if (live) ids = live.list;
    else ids = RECOMMENDED.map((m) => m.id);
  }
  const first = RECOMMENDED.map((m) => m.id).filter((m) => ids.includes(m));
  const rest = ids.filter((m) => !first.includes(m)).sort();
  const all = [...first, ...rest, ...Object.keys(ALIASES)];
  sendJson(res, 200, {
    object: 'list',
    data: all.map((mid) => ({ id: mid, object: 'model', created: 0, owned_by: mid.split('/')[0] || 'nvidia' })),
  });
}

async function route(req, res) {
  setCors(res);
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    return res.end();
  }
  const url = new URL(req.url, 'http://localhost');
  let p = url.pathname.replace(/\/+$/, '') || '/';
  if (p === '/v1') p = '/';
  else if (p.startsWith('/v1/')) p = p.slice(3);

  if (req.method === 'GET' && (p === '/' || p === '/health')) {
    return sendJson(res, 200, {
      status: 'ok',
      name: 'nim-proxy',
      version: VERSION,
      uptime_seconds: Math.round(process.uptime()),
      reasoning: CONFIG.reasoning,
      thinking: CONFIG.thinking,
    });
  }

  if (!isAuthorized(req)) {
    console.error(`[AUTH] rejected ${req.method} ${url.pathname}: missing or wrong key`);
    return sendError(res, 401, 'Wrong or missing API key. In your client, set the API key to the proxy\'s CLIENT_AUTH_KEY value (not your NVIDIA key).', 'invalid_api_key');
  }

  if (req.method === 'GET' && p === '/models') return handleModels(res);
  if (req.method === 'POST' && p === '/chat/completions') return handleChat(req, res);
  return sendError(res, 404, `Unknown route ${req.method} ${url.pathname}. Use POST /v1/chat/completions.`, 'not_found');
}

const server = http.createServer((req, res) => {
  route(req, res).catch((e) => {
    console.error('[ERROR] unhandled:', (e && e.stack) || e);
    if (!res.headersSent) sendError(res, 500, 'Internal proxy error', 'proxy_error');
    else if (!res.writableEnded) res.end();
  });
});
server.keepAliveTimeout = 65000;

process.on('unhandledRejection', (e) => console.error('[ERROR] unhandled rejection:', (e && e.stack) || e));
process.on('SIGTERM', () => {
  console.log('[PROXY] SIGTERM received, shutting down.');
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000).unref();
});

server.listen(CONFIG.port, '0.0.0.0', () => {
  console.log(`[PROXY] nim-proxy v${VERSION} listening on port ${CONFIG.port}`);
  console.log(`[PROXY] NVIDIA endpoint: ${CONFIG.baseUrl}`);
  console.log(`[PROXY] Reasoning output: ${CONFIG.reasoning} | thinking requests: ${CONFIG.thinking}${CONFIG.thinking === 'on' && CONFIG.minMaxTokens > 0 ? ` (max_tokens raised to at least ${CONFIG.minMaxTokens})` : ''}`);
  console.log(`[PROXY] Fallback models: ${FALLBACKS.length ? FALLBACKS.join(', ') : 'none (a failing model returns an error)'}`);
  console.log('[PROXY] Auth: required on everything except /health');
  startupCheck().catch((e) => console.error('[MODELS] check failed:', e.message));
});
