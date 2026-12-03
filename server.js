'use strict';

/*
 * nim-proxy: a small OpenAI-compatible front door for NVIDIA NIM.
 * No dependencies, just Node 18+ (built-in http + fetch).
 *
 * You type the REAL NIM model name (e.g. minimaxai/minimax-m3.1-flash)
 * into your client. The startup log lists which names are live right now.
 */

const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

let VERSION = '1.0.0';
try {
  VERSION = require('./package.json').version || VERSION;
} catch (_) {
  /* package.json missing: keep the default */
}
const env = process.env;

// ---------------------------------------------------------------- config

const configProblems = [];

// Unset or blank -> default. Set but not a number (or too small) -> a clear startup error,
// instead of silently ignoring a typo.
function intEnv(name, def, min) {
  const raw = (env[name] || '').trim();
  if (raw === '') return def;
  const v = Number(raw);
  if (!Number.isInteger(v) || (min !== undefined && v < min)) {
    configProblems.push(`${name} must be a whole number${min !== undefined ? ' of at least ' + min : ''} (got "${raw}").`);
    return def;
  }
  return v;
}
function boolEnv(name) {
  return /^(1|true|yes|on)$/i.test((env[name] || '').trim());
}

// ---------------------------------------------------------------- reasoning effort levels
//
// One scale for every model: off, low, medium, high, extra, max.
// Each model family spells "how hard to think" differently, so a "style" translates a level
// into whatever that family understands. Which style a model uses is set in models.json
// ("effort_style"). Models without a known style still get on/off plus a max_tokens floor.

const LEVELS = ['low', 'medium', 'high', 'extra', 'max'];
const LEVEL_ALIASES = { min: 'low', minimal: 'low', xhigh: 'extra', 'x-high': 'extra', 'extra-high': 'extra', none: 'off', disabled: 'off', auto: 'default' };

// Returns one of off|low|medium|high|extra|max|default, or null if the text isn't a level.
function parseLevel(v) {
  const t = String(v === undefined || v === null ? '' : v).trim().toLowerCase();
  if (!t) return null;
  if (t === 'off' || t === 'default' || LEVELS.includes(t)) return t;
  return LEVEL_ALIASES[t] || null;
}

// max_tokens floor and (for "budget" style) thinking-token budget per level. Editable via "levels" in models.json.
const LEVEL_CFG = {
  low: { max_tokens: 4096, budget: 1024 },
  medium: { max_tokens: 6144, budget: 2048 },
  high: { max_tokens: 8192, budget: 4096 },
  extra: { max_tokens: 16384, budget: 8192 },
  max: { max_tokens: 32768, budget: 16384 },
};

// A short "think this much" note added to the prompt. It is the fallback for models that have no
// real effort setting (or lack the level you asked for): the model is asked in plain words to think
// less or more. Softer than a real setting, but it works on every model. Editable via "hints" in models.json.
const HINTS = {
  low: 'Reasoning effort: low. Think very briefly before replying (a couple of sentences at most), then answer. Do not mention this note.',
  medium: 'Reasoning effort: medium. Think through the key points concisely, without second-guessing, then answer. Do not mention this note.',
  high: 'Reasoning effort: high. Think carefully and check your reasoning once before answering. Do not mention this note.',
  extra: 'Reasoning effort: extra high. Think very thoroughly: weigh alternatives and double-check details and consistency before answering. Do not mention this note.',
  max: 'Reasoning effort: maximum. Think as deeply and exhaustively as you can: examine every angle and verify your work before answering. Do not mention this note.',
};

// "sets" = where the setting goes (top-level field or inside chat_template_kwargs) and its name.
// "map" = our level -> the model's own word for it. Levels a model lacks round DOWN to the nearest it has.
const STYLES = {
  // No known effort setting. Levels turn thinking on/off, set the max_tokens floor, and add the prompt note.
  none: { canOff: true },
  // DeepSeek V4.x (no DeepSeek model is on NVIDIA's free list right now; kept for when one returns): chat_template_kwargs.reasoning_effort. It has no "medium", so medium rounds down to low.
  deepseek: { canOff: true, sets: [{ where: 'kwargs', key: 'reasoning_effort' }], map: { low: 'low', high: 'high', extra: 'xhigh', max: 'max' } },
  // OpenAI style (Mistral Large 4, Step 5, and gpt-oss if it ever returns): top-level reasoning_effort, low/medium/high. Can't be switched off.
  effort: { canOff: false, sets: [{ where: 'top', key: 'reasoning_effort' }], map: { low: 'low', medium: 'medium', high: 'high' } },
  // Five-level version (MiniMax M3.x): low/medium/high/xhigh/max. Can't be switched off.
  effort5: { canOff: false, sets: [{ where: 'top', key: 'reasoning_effort' }], map: { low: 'low', medium: 'medium', high: 'high', extra: 'xhigh', max: 'max' } },
  // Kimi K3.x: top-level reasoning_effort with only low / high / max (default max). Always thinks, can't be switched off.
  effort3: { canOff: false, sets: [{ where: 'top', key: 'reasoning_effort' }], map: { low: 'low', high: 'high', max: 'max' } },
  // GLM 5.x: chat_template_kwargs.reasoning_effort. Only low, high and max exist; anything else silently means max,
  // so "medium" is deliberately NOT sent (it would become max). Can't be switched off.
  glm: { canOff: false, sets: [{ where: 'kwargs', key: 'reasoning_effort' }], map: { low: 'low', high: 'high', max: 'max' } },
  // Muse Glimmer: chat_template_kwargs.reasoning_strength. Can't be switched off.
  strength: { canOff: false, sets: [{ where: 'kwargs', key: 'reasoning_strength' }], map: { low: 'low', medium: 'medium', high: 'high', extra: 'xhigh' } },
  // Nemotron: a thinking-token budget. Different Nemotron generations spell it differently, so it is sent under the
  // known names (extra fields are ignored by models that don't use them).
  budget: {
    canOff: true,
    budget: true,
    sets: [
      { where: 'top', key: 'reasoning_budget' },
      { where: 'kwargs', key: 'reasoning_budget' },
      { where: 'top', key: 'thinking_token_budget' },
    ],
  },
};

// level -> what to send for this style.
//   level: the level the model's own setting ends up at (after rounding down)
//   asked: the level the user asked for (what the prompt note and the max_tokens floor use)
//   approx: true when the native setting can't express "asked" exactly, so the prompt note should help out
function resolveEffort(styleName, level, canOffOverride) {
  const st = STYLES[styleName] || STYLES.none;
  const canOff = canOffOverride === undefined ? st.canOff : canOffOverride;
  let eff = level;
  let note = '';
  let approx = false;
  if (level === 'off') {
    if (canOff) return { level: 'off', asked: 'off', native: null, note, approx: false };
    eff = 'low';
    approx = true;
    note = 'this model cannot turn reasoning off, so "off" became "low"';
  }
  const make = (value) => (st.sets ? st.sets.map((x) => ({ where: x.where, key: x.key, value })) : null);
  if (st.budget) return { level: eff, asked: eff, native: make(LEVEL_CFG[eff].budget), note, approx };
  if (!st.map) return { level: eff, asked: eff, native: null, note, approx: true };
  let pick = null;
  for (let i = LEVELS.indexOf(eff); i >= 0 && !pick; i--) if (st.map[LEVELS[i]] !== undefined) pick = LEVELS[i];
  if (!pick) pick = LEVELS.find((l) => st.map[l] !== undefined);
  if (pick !== eff) {
    approx = true;
    if (!note) note = `this model has no "${eff}" setting, using "${pick}"`;
  }
  return { level: pick, asked: eff, native: make(st.map[pick]), note, approx };
}

// "reasoning_effort=high, reasoning_budget=4096": what a native setting looks like in logs.
function nativeLabel(native) {
  const seen = new Set();
  for (const n of native) seen.add(`${n.key}=${n.value}`);
  return [...seen].join(', ');
}

const CONFIG = {
  port: intEnv('PORT', 8080),
  nimKey: (env.NIM_API_KEY || '').trim(),
  clientKey: (env.CLIENT_AUTH_KEY || '').trim(),
  baseUrl: (env.NIM_BASE_URL || 'https://integrate.api.nvidia.com/v1').trim().replace(/\/+$/, ''),
  reasoning: (env.REASONING || 'show').trim().toLowerCase(), // show | hide | passthrough
  thinking: (env.THINKING || 'on').trim().toLowerCase(), // on | off | default
  effort: parseLevel(env.REASONING_EFFORT || 'default'), // default | off | low | medium | high | extra | max
  effortHint: (env.EFFORT_HINT || 'auto').trim().toLowerCase(), // auto | on | off
  earlyStreamMs: intEnv('EARLY_STREAM_AFTER_MS', 8000, 0), // 0 disables
  reasoningTag: (env.REASONING_TAG || 'think').trim().replace(/[^a-z0-9_-]/gi, '') || 'think',
  minMaxTokens: intEnv('MIN_MAX_TOKENS', 8192, 0), // 0 disables
  timeoutMs: intEnv('UPSTREAM_TIMEOUT_MS', 300000, 1000),
  stallMs: intEnv('STREAM_STALL_MS', 120000, 1000),
  maxBodyBytes: intEnv('MAX_BODY_MB', 25, 1) * 1024 * 1024,
  rateLimitRetries: intEnv('RATE_LIMIT_RETRIES', 2, 0), // retries of the SAME model after an HTTP 429; 0 disables
  rateLimitMaxWaitMs: intEnv('RATE_LIMIT_MAX_WAIT_MS', 10000, 0), // longest single wait before a retry
  skipValidation: boolEnv('SKIP_VALIDATION'),
  logAllModels: boolEnv('LOG_ALL_MODELS'),
  modelsFile: env.MODELS_FILE || path.join(__dirname, 'models.json'),
};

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
if (!['auto', 'on', 'off'].includes(CONFIG.effortHint)) {
  configProblems.push(`EFFORT_HINT must be auto, on or off (got "${CONFIG.effortHint}").`);
}
if (CONFIG.effort === null) {
  configProblems.push(`REASONING_EFFORT must be default, off, low, medium, high, extra or max (got "${env.REASONING_EFFORT}").`);
}
if (configProblems.length) {
  console.error(`[PROXY] nim-proxy v${VERSION} cannot start:`);
  for (const p of configProblems) console.error(`[PROXY]  - ${p}`);
  process.exit(1);
}

// ---------------------------------------------------------------- models.json

let RECOMMENDED = [];
let ALIASES = {};
const STYLE_OF = {}; // model id -> effort style name
const CAN_OFF_OF = {}; // model id -> true/false when models.json overrides the style's default
const HINT_OF = {}; // model id -> 'on' | 'off' when models.json overrides EFFORT_HINT
const DEFAULT_OF = {}; // model id -> default effort level for that model
try {
  const m = JSON.parse(fs.readFileSync(CONFIG.modelsFile, 'utf8'));
  if (Array.isArray(m.recommended)) RECOMMENDED = m.recommended.filter((x) => x && typeof x.id === 'string');
  if (m.aliases && typeof m.aliases === 'object') ALIASES = m.aliases;
  if (m.levels && typeof m.levels === 'object') {
    for (const l of LEVELS) {
      const o = m.levels[l];
      if (!o || typeof o !== 'object') continue;
      if (Number.isInteger(o.max_tokens) && o.max_tokens > 0) LEVEL_CFG[l].max_tokens = o.max_tokens;
      if (Number.isInteger(o.budget) && o.budget > 0) LEVEL_CFG[l].budget = o.budget;
    }
  }
  if (m.hints && typeof m.hints === 'object') {
    for (const l of LEVELS) if (typeof m.hints[l] === 'string' && m.hints[l].trim()) HINTS[l] = m.hints[l].trim();
  }
} catch (e) {
  console.error(`[MODELS] Could not read ${CONFIG.modelsFile}: ${e.message} (continuing without it)`);
}
for (const m of RECOMMENDED) {
  if (m.effort_style !== undefined) {
    if (STYLES[m.effort_style]) STYLE_OF[m.id] = m.effort_style;
    else console.error(`[MODELS] ${m.id}: unknown effort_style "${m.effort_style}" (use ${Object.keys(STYLES).join(', ')}). Ignoring it.`);
  }
  if (typeof m.can_off === 'boolean') CAN_OFF_OF[m.id] = m.can_off;
  if (m.effort_hint === true) HINT_OF[m.id] = 'on';
  else if (m.effort_hint === false) HINT_OF[m.id] = 'off';
  if (m.default_effort !== undefined) {
    const d = parseLevel(m.default_effort);
    if (d === null) console.error(`[MODELS] ${m.id}: unknown default_effort "${m.default_effort}" (use off, low, medium, high, extra, max). Ignoring it.`);
    else if (d !== 'default') DEFAULT_OF[m.id] = d;
  }
}
const styleFor = (model) => STYLE_OF[model] || 'none';
const canOffFor = (model) => CAN_OFF_OF[model];

// "name:level" -> { name, level }. Only a real level counts as a suffix, so a model name that
// happens to contain a colon is left alone.
function splitSuffix(text) {
  const t = String(text || '').trim();
  const m = /^(.+):([A-Za-z-]+)$/.exec(t);
  if (m && parseLevel(m[2]) !== null) return { name: m[1].trim(), level: parseLevel(m[2]) };
  return { name: t, level: null };
}

// An alias target may carry its own level ("fast": "minimaxai/minimax-m3.1-flash:low").
function lookupAlias(name) {
  const n = String(name || '').trim();
  if (!n) return { model: '', level: null };
  const key = Object.keys(ALIASES).find((k) => k.toLowerCase() === n.toLowerCase());
  if (!key) return { model: n, level: null };
  const t = splitSuffix(ALIASES[key]);
  return { model: t.name, level: t.level };
}
const resolveModel = (name) => lookupAlias(name).model;

const FALLBACKS = (env.FALLBACK_MODELS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean)
  .map((s) => resolveModel(splitSuffix(s).name));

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
  res.setHeader('Access-Control-Expose-Headers', 'x-proxy-model, x-proxy-fallback, x-proxy-effort');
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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Retry-After is either a number of seconds or an HTTP date. Returns ms, or null if absent/unreadable.
function parseRetryAfter(v) {
  if (v === null || v === undefined || String(v).trim() === '') return null;
  const n = Number(v);
  if (Number.isFinite(n)) return Math.max(0, Math.round(n * 1000));
  const t = Date.parse(v);
  return Number.isFinite(t) ? Math.max(0, t - Date.now()) : null;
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
      console.log(`[MODELS]  ✓ ${m.id}${m.name ? '  (' + m.name + ')' : ''}  [effort: ${styleFor(m.id)}]`);
    } else {
      console.error(`[MODELS]  ✗ ${m.id}  - NOT on NVIDIA's list right now (removed or renamed). Don't use it.`);
    }
  }
  if (good.length) {
    console.log('[MODELS] Type one of the ✓ names above into your client\'s model field.');
  }
  for (const [alias, target] of Object.entries(ALIASES)) {
    const ok = data.ids.has(splitSuffix(target).name);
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
    if (ch.finish_reason) {
      stats.finish = ch.finish_reason;
      st.done = true;
    }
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
const noThinkingFlags = new Set(); // models that rejected our thinking flags (remembered until restart)
const noEffort = new Set(); // "model|key=value" combos the model rejected (remembered until restart)
const noHint = new Set(); // models that rejected the prompt note (remembered until restart)
const warnedNoStyle = new Set();

// Adds the effort note to the prompt: appended to the last system message (so the conversation's shape
// doesn't change), or as a new system message when there is none.
function withHint(messages, text) {
  const note = `[${text}]`;
  const out = messages.slice();
  let i = -1;
  for (let k = out.length - 1; k >= 0; k--) {
    if (out[k] && out[k].role === 'system') {
      i = k;
      break;
    }
  }
  if (i < 0) {
    out.unshift({ role: 'system', content: note });
    return out;
  }
  const m = Object.assign({}, out[i]);
  if (typeof m.content === 'string') m.content = m.content ? `${m.content}\n\n${note}` : note;
  else if (Array.isArray(m.content)) m.content = m.content.concat([{ type: 'text', text: note }]);
  else m.content = note;
  out[i] = m;
  return out;
}

// Should the prompt note be added? auto: only when the model's own setting can't say it exactly
// (no setting, a missing level, or a setting the model rejected). on: always. off: never.
function useHint(model, eff, sentNative) {
  if (!eff || eff.level === 'off') return false;
  const mode = HINT_OF[model] || CONFIG.effortHint;
  if (mode === 'off') return false;
  if (mode === 'on') return true;
  return !sentNative || eff.approx;
}

// opts.flags: add the thinking on/off flags. opts.effort: add the model's own effort setting.
// opts.hint: allow the prompt note. opts.bump: raise a low max_tokens. level: a requested effort level,
// or 'default' for none.
function buildPayload(body, model, opts, level) {
  const payload = Object.assign({}, body, { model });
  const tweaks = [];
  const eff = level && level !== 'default' ? resolveEffort(styleFor(model), level, canOffFor(model)) : null;
  const mode = eff ? (eff.level === 'off' ? 'off' : 'on') : CONFIG.thinking;
  const clientKwargs = payload.chat_template_kwargs !== undefined; // if the client set its own, leave them alone
  let sentNative = false;

  if (opts.flags && mode !== 'default' && !clientKwargs) {
    const on = mode === 'on';
    payload.chat_template_kwargs = { thinking: on, enable_thinking: on };
    tweaks.push(`thinking=${mode}`);
  }
  if (opts.effort && eff && eff.native && !clientKwargs) {
    const labels = [];
    for (const n of eff.native) {
      if (n.where === 'kwargs') {
        payload.chat_template_kwargs = Object.assign({}, payload.chat_template_kwargs, { [n.key]: n.value });
        labels.push(`${n.key}=${n.value}`);
        sentNative = true;
      } else if (payload[n.key] === undefined) {
        payload[n.key] = n.value;
        labels.push(`${n.key}=${n.value}`);
        sentNative = true;
      }
    }
    for (const l of new Set(labels)) tweaks.push(l);
  }
  if (opts.hint && useHint(model, eff, sentNative)) {
    payload.messages = withHint(Array.isArray(payload.messages) ? payload.messages : [], HINTS[eff.asked]);
    tweaks.push('effort_hint');
  }
  if (opts.bump && mode === 'on' && CONFIG.minMaxTokens > 0) {
    let floor = eff ? LEVEL_CFG[eff.asked].max_tokens : CONFIG.minMaxTokens;
    if (eff && eff.native && STYLES[styleFor(model)].budget) floor = Math.max(floor, eff.native[0].value + 2048); // leave room for the answer
    const cur = Number(payload.max_tokens);
    if (!Number.isFinite(cur) || cur < floor) {
      payload.max_tokens = floor;
      tweaks.push(`max_tokens ${Number.isFinite(cur) ? cur : 'unset'}->${floor}`);
    }
  }
  return { payload, tweaks, eff };
}

// What each level sends for each recommended model (GET /v1/effort).
function effortTable() {
  const models = RECOMMENDED.map((m) => {
    const style = styleFor(m.id);
    const levels = {};
    for (const l of ['off'].concat(LEVELS)) {
      const e = resolveEffort(style, l, canOffFor(m.id));
      levels[l] = {
        sends: e.level === 'off' ? 'thinking off' : e.native ? nativeLabel(e.native) : 'thinking on',
        max_tokens_floor: e.level === 'off' ? null : LEVEL_CFG[e.asked].max_tokens,
        prompt_note: useHint(m.id, e, !!e.native),
        note: e.note || undefined,
      };
    }
    return { model: m.id, style, can_off: canOffFor(m.id) === undefined ? STYLES[style].canOff : canOffFor(m.id), default_effort: DEFAULT_OF[m.id] || null, prompt_note: HINT_OF[m.id] || CONFIG.effortHint, levels };
  });
  return { default_effort: CONFIG.effort, models };
}

const SSE_HEADERS = {
  'Content-Type': 'text/event-stream; charset=utf-8',
  'Cache-Control': 'no-cache, no-transform',
  Connection: 'keep-alive',
  'X-Accel-Buffering': 'no',
};

// Ends an already-started event stream with one visible message (used when we started streaming early
// and the request then fails, so the problem shows up in the chat instead of as a dead connection).
function endSseWithText(res, model, text) {
  if (res.writableEnded) return;
  const chunk = {
    id: 'chatcmpl-nim-proxy',
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: 'stop' }],
  };
  res.write(`data: ${JSON.stringify(chunk)}\n\n`);
  res.write('data: [DONE]\n\n');
  res.end();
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

  // Effort level, strongest first: ":level" on the end of the model name, a level baked into an alias,
  // the client's own reasoning_effort field, the model's default_effort in models.json, then the
  // REASONING_EFFORT setting.
  let requested = String(body.model || '').trim();
  let level = null;
  const suffix = splitSuffix(requested);
  if (suffix.level !== null) {
    level = suffix.level;
    requested = suffix.name;
  }
  body = Object.assign({}, body);
  const clientEffort = body.reasoning_effort !== undefined ? body.reasoning_effort : body.reasoning && typeof body.reasoning === 'object' ? body.reasoning.effort : undefined;
  const clientLevel = parseLevel(clientEffort);
  if (clientLevel !== null) {
    // We translate it for the model ourselves, so don't also forward the client's spelling.
    delete body.reasoning_effort;
    if (body.reasoning && typeof body.reasoning === 'object') {
      const rest = Object.assign({}, body.reasoning);
      delete rest.effort;
      if (Object.keys(rest).length) body.reasoning = rest;
      else delete body.reasoning;
    }
  }
  const alias = lookupAlias(requested);
  const primary = alias.model;
  if (level === null && alias.level !== null) level = alias.level;
  if (level === null && clientLevel !== null && clientLevel !== 'default') level = clientLevel;
  if (level === null && primary && DEFAULT_OF[primary]) level = DEFAULT_OF[primary];
  if (level === null) level = CONFIG.effort;
  if (!primary) {
    const example = RECOMMENDED[0] ? RECOMMENDED[0].id : 'minimaxai/minimax-m3.1-flash';
    return sendError(res, 400, `No model name was sent. Put a real NVIDIA NIM model name in your client's model field, for example "${example}".${goodNamesHint()}`);
  }

  const wantStream = body.stream === true;
  const ctx = { abortCtl: null, clientGone: false, stalled: false };

  // If NVIDIA is slow to answer a streamed request, open the event stream anyway and send keep-alive
  // comments, so the client (or a proxy in between) doesn't give up on a silent connection.
  // Quick failures (wrong model, bad key...) still come back as real HTTP errors.
  let early = null;
  const stopEarly = () => {
    if (!early) return;
    clearTimeout(early.timer);
    clearInterval(early.ping);
    early = null;
  };
  res.on('close', () => {
    stopEarly();
    if (!res.writableEnded) {
      ctx.clientGone = true;
      if (ctx.abortCtl) ctx.abortCtl.abort();
    }
  });
  if (wantStream && CONFIG.earlyStreamMs > 0) {
    early = { timer: null, ping: null };
    early.timer = setTimeout(() => {
      if (ctx.clientGone || res.headersSent || !early) return;
      res.writeHead(200, SSE_HEADERS);
      if (typeof res.flushHeaders === 'function') res.flushHeaders();
      res.write(': waiting for NVIDIA\n\n');
      console.log(`[WAIT ${id}] NVIDIA has not answered after ${secs(CONFIG.earlyStreamMs)}; stream opened early with keep-alives.`);
      early.ping = setInterval(() => {
        if (!ctx.clientGone && !res.writableEnded) res.write(': waiting\n\n');
      }, 5000);
    }, CONFIG.earlyStreamMs);
  }

  console.log(
    `[REQ ${id}] model=${primary}${requested !== primary ? ` (alias "${requested}")` : ''} stream=${wantStream} ${level !== 'default' ? `effort=${level}` : `thinking=${CONFIG.thinking}`} reasoning=${CONFIG.reasoning} messages=${body.messages.length}`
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
        retryable: r.status === 429 || r.status === 404 || r.status === 408 || r.status === 410 || r.status >= 500,
        retryAfterMs: parseRetryAfter(r.headers.get('retry-after')),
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

  // Waits, but gives up early if the client hangs up.
  async function pause(ms) {
    const end = Date.now() + ms;
    while (!ctx.clientGone && Date.now() < end) await sleep(Math.min(250, end - Date.now()));
  }

  // One upstream call, plus a few polite retries of the SAME model when NVIDIA says 429 (rate limit).
  async function send(model, payload) {
    for (let n = 0; ; n++) {
      const r = await sendUpstream(model, payload);
      if (r.ok || r.status !== 429 || n >= CONFIG.rateLimitRetries || ctx.clientGone) return r;
      const wait = r.retryAfterMs !== null ? r.retryAfterMs : 2000 * (n + 1);
      if (wait > CONFIG.rateLimitMaxWaitMs) return r; // asked to wait too long: fail fast (or let a fallback take over)
      console.error(`[RETRY ${id}] ${model} is rate limited (429). Waiting ${secs(wait)} then trying again (${n + 1}/${CONFIG.rateLimitRetries}).`);
      await pause(wait);
    }
  }

  async function attempt(model) {
    const result = await attemptInner(model);
    const info = level !== 'default' ? resolveEffort(styleFor(model), level, canOffFor(model)) : null;
    result.effort = info ? info.level : null;
    return result;
  }

  async function attemptInner(model) {
    const flags = !noThinkingFlags.has(model);
    const info = level !== 'default' ? resolveEffort(styleFor(model), level, canOffFor(model)) : null;
    if (info && info.note) console.log(`[NOTE ${id}] ${model}: ${info.note}.`);
    if (info && !STYLE_OF[model] && info.level !== 'off' && !warnedNoStyle.has(model)) {
      warnedNoStyle.add(model);
      console.log(`[NOTE ${id}] ${model} has no effort_style in models.json, so "${level}" turns thinking on, sets a max_tokens floor and adds a short "think this much" note to the prompt (EFFORT_HINT=off removes the note).`);
    }
    const effKey = info && info.native ? `${model}|${nativeLabel(info.native)}` : null;
    const effort = !(effKey && noEffort.has(effKey));
    const hint = !noHint.has(model);
    const { payload, tweaks } = buildPayload(body, model, { flags, effort, hint, bump: flags }, level);
    if (tweaks.length) console.log(`[REQ ${id}] sending ${model} with: ${tweaks.join(', ')}`);
    const first = await send(model, payload);
    if (first.ok || first.status !== 400 || !tweaks.length) return first;

    // A 400 might be the max_tokens bump not fitting, the effort setting, the prompt note, or the thinking flags.
    // Peel the tweaks off one at a time so one odd request can't switch a feature off for good.
    console.error(`[WARN ${id}] ${model} answered 400 ("${first.message}"); retrying with fewer tweaks.`);
    const hintUsed = tweaks.includes('effort_hint');
    const steps = [
      { flags, effort, hint, bump: false },
      { flags, effort: false, hint, bump: false },
      { flags, effort: false, hint: false, bump: false },
      { flags: false, effort: false, hint: false, bump: false },
    ];
    let seen = tweaks.join('|');
    let last = first;
    for (const step of steps) {
      const next = buildPayload(body, model, step, level);
      const sig = next.tweaks.join('|');
      if (sig === seen) continue; // this step would send the same thing again
      seen = sig;
      last = await send(model, next.payload);
      if (last.ok) {
        if (flags && !step.flags) {
          noThinkingFlags.add(model);
          console.log(`[NOTE ${id}] ${model} works without the thinking flags. Sending it plain requests from now on (until the proxy restarts).`);
        } else if (hintUsed && !step.hint) {
          noHint.add(model);
          console.log(`[NOTE ${id}] ${model} rejected the "think this much" prompt note. Leaving it out from now on (until the proxy restarts).`);
        } else if (effort && effKey && !step.effort) {
          noEffort.add(effKey);
          console.log(`[NOTE ${id}] ${model} rejected ${nativeLabel(info.native)}. Leaving that setting out from now on (until the proxy restarts); the prompt note covers the level instead.`);
        } else {
          console.log(`[NOTE ${id}] ${model} did not accept the raised max_tokens for this request, so it was sent with your original value. Everything else stays on.`);
        }
        return last;
      }
      if (last.status !== 400) return last;
    }
    return last;
  }

  const candidates = [primary, ...FALLBACKS.filter((m) => m !== primary)];
  let result = null;
  for (let i = 0; i < candidates.length; i++) {
    if (i > 0) console.error(`[FALLBACK ${id}] ${candidates[i - 1]} failed (${result.status || 'no response'}: ${result.message}). Trying ${candidates[i]}.`);
    result = await attempt(candidates[i]);
    if (result.ok || ctx.clientGone || !result.retryable) break;
  }
  stopEarly();

  // Once the stream has been opened early, an error can't be an HTTP status any more: show it in the chat.
  const failOut = (status, message, code) => {
    if (res.headersSent) return endSseWithText(res, primary, `⚠️ ${message}`);
    return sendError(res, status, message, code);
  };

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
    } else if (s === 404 || s === 410) {
      status = 404;
      message = `NVIDIA says model "${result.model}" was not found or is no longer available (${s}): ${result.message}.${goodNamesHint()}`;
    } else if (s === 400 || s === 422 || s === 429) {
      status = s === 422 ? 400 : s;
      message = `${result.model}: NVIDIA returned ${s}: ${result.message}`;
    } else {
      status = 502;
      message = `${result.model}: ${s ? 'NVIDIA returned ' + s + ': ' : ''}${result.message}`;
    }
    console.error(`[FAIL ${id}] model=${result.model} status=${s || 'none'} after ${secs(Date.now() - t0)}: ${result.message}`);
    return failOut(status, `[nim-proxy] ${message}`, 'upstream_error');
  }

  const { upstream, model } = result;
  const headers = { 'x-proxy-model': model };
  if (model !== primary) headers['x-proxy-fallback'] = 'true';
  if (result.effort) headers['x-proxy-effort'] = result.effort;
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
        if (res.headersSent) endSseWithText(res, model, text.slice(0, 2000));
        else {
          res.writeHead(200, Object.assign({ 'Content-Type': ct || 'text/plain' }, headers));
          res.end(text);
        }
      } else {
        transformFull(obj, stats);
        if (res.headersSent) {
          const msg = obj.choices && obj.choices[0] && obj.choices[0].message;
          endSseWithText(res, model, (msg && typeof msg.content === 'string' && msg.content) || '(empty reply)');
        } else sendJson(res, 200, obj, headers);
      }
    }
  } catch (e) {
    if (!ctx.clientGone) {
      console.error(`[FAIL ${id}] model=${model} broke while reading the reply: ${e.message}`);
      if (!res.headersSent) sendError(res, 502, `[nim-proxy] ${model}: connection to NVIDIA broke (${e.message})`, 'upstream_error');
      else endSseWithText(res, model, `⚠️ [nim-proxy] ${model}: connection to NVIDIA broke (${e.message})`);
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
  if (!res.headersSent) {
    res.writeHead(200, Object.assign({}, SSE_HEADERS, extraHeaders));
    if (typeof res.flushHeaders === 'function') res.flushHeaders();
  }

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

  // If NVIDIA ended the stream without a finish_reason, don't leave a <think> block open
  // or swallow text the hide-mode filter was holding back.
  let meta = null;
  const flushStates = () => {
    if (!meta || CONFIG.reasoning === 'passthrough') return;
    for (const [idx, st] of states) {
      if (st.done) continue;
      st.done = true;
      let text = '';
      if (st.stripper) text = st.stripper.flush();
      else if (st.open) text = `\n</${CONFIG.reasoningTag}>`;
      if (text) {
        write(`data: ${JSON.stringify(Object.assign({}, meta, { choices: [{ index: idx, delta: { content: text }, finish_reason: null }] }))}\n\n`);
        stats.content += st.stripper ? text.length : 0;
      }
    }
  };

  const handleEvent = (event) => {
    for (const line of event.split('\n')) {
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (!payload) continue;
      if (payload === '[DONE]') {
        flushStates();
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
      if (obj && obj.id) meta = { id: obj.id, object: obj.object, created: obj.created, model: obj.model };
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
    if (!sawDone) {
      flushStates();
      write('data: [DONE]\n\n');
    }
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

// Public URLs get scanned by bots; don't let rejected requests flood the log.
let lastAuthLog = 0;
let authSuppressed = 0;
function logAuthReject(req, url) {
  const now = Date.now();
  if (now - lastAuthLog < 30000) {
    authSuppressed++;
    return;
  }
  console.error(`[AUTH] rejected ${req.method} ${url.pathname}: missing or wrong key${authSuppressed ? ` (+${authSuppressed} more since the last [AUTH] line)` : ''}`);
  lastAuthLog = now;
  authSuppressed = 0;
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
      effort: CONFIG.effort,
      effort_hint: CONFIG.effortHint,
      early_stream_after_ms: CONFIG.earlyStreamMs,
      fallback_models: FALLBACKS.length,
      rate_limit_retries: CONFIG.rateLimitRetries,
    });
  }

  if (!isAuthorized(req)) {
    logAuthReject(req, url);
    return sendError(res, 401, 'Wrong or missing API key. In your client, set the API key to the proxy\'s CLIENT_AUTH_KEY value (not your NVIDIA key).', 'invalid_api_key');
  }

  if (req.method === 'GET' && p === '/models') return handleModels(res);
  if (req.method === 'GET' && p === '/effort') return sendJson(res, 200, effortTable());
  if (req.method === 'POST' && p === '/chat/completions') return handleChat(req, res);
  return sendError(res, 404, `Unknown route ${req.method} ${url.pathname}. Use POST /v1/chat/completions (also GET /v1/models and GET /v1/effort).`, 'not_found');
}

const server = http.createServer((req, res) => {
  route(req, res).catch((e) => {
    console.error('[ERROR] unhandled:', (e && e.stack) || e);
    if (!res.headersSent) sendError(res, 500, 'Internal proxy error', 'proxy_error');
    else if (!res.writableEnded) res.end();
  });
});
server.keepAliveTimeout = 65000;
server.headersTimeout = 66000; // must be longer than keepAliveTimeout or idle connections get cut mid-request

process.on('unhandledRejection', (e) => console.error('[ERROR] unhandled rejection:', (e && e.stack) || e));
process.on('SIGTERM', () => {
  console.log('[PROXY] SIGTERM received: finishing requests already in progress (up to 25s), then exiting.');
  server.close(() => process.exit(0));
  if (typeof server.closeIdleConnections === 'function') server.closeIdleConnections();
  setTimeout(() => process.exit(0), 25000).unref();
});

server.listen(CONFIG.port, '0.0.0.0', () => {
  console.log(`[PROXY] nim-proxy v${VERSION} listening on port ${CONFIG.port}`);
  console.log(`[PROXY] NVIDIA endpoint: ${CONFIG.baseUrl}`);
  console.log(`[PROXY] Reasoning output: ${CONFIG.reasoning} | thinking requests: ${CONFIG.thinking}${CONFIG.thinking === 'on' && CONFIG.minMaxTokens > 0 ? ` (max_tokens raised to at least ${CONFIG.minMaxTokens})` : ''}`);
  console.log(`[PROXY] Reasoning effort: ${CONFIG.effort === 'default' ? 'not set (add ":low", ":high", ":max"... to the model name, or set REASONING_EFFORT)' : `${CONFIG.effort} unless the model name or client says otherwise`} | prompt note: ${CONFIG.effortHint}`);
  console.log(`[PROXY] Slow-start keep-alive: ${CONFIG.earlyStreamMs > 0 ? `streams open early if NVIDIA takes over ${secs(CONFIG.earlyStreamMs)} to answer` : 'off'}`);
  console.log(`[PROXY] Fallback models: ${FALLBACKS.length ? FALLBACKS.join(', ') : 'none (a failing model returns an error)'}`);
  console.log(`[PROXY] Rate limit (429): ${CONFIG.rateLimitRetries > 0 ? `retries the same model up to ${CONFIG.rateLimitRetries}x, waiting at most ${secs(CONFIG.rateLimitMaxWaitMs)} each time` : 'no retries'}`);
  console.log('[PROXY] Auth: required on everything except /health');
  startupCheck().catch((e) => console.error('[MODELS] check failed:', e.message));
});
