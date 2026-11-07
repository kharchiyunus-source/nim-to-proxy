'use strict';

// Runs the proxy against a fake NIM server. No network or API key needed.
// Usage: npm test

const http = require('http');
const net = require('net');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const KEY = 'test-client-key-1234567890';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let passed = 0;
let failed = 0;
function check(name, cond, detail) {
  if (cond) {
    passed++;
    console.log(`  ok   ${name}`);
  } else {
    failed++;
    console.log(`  FAIL ${name}${detail ? '\n       ' + detail : ''}`);
  }
}

function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
}

// ------------------------------------------------------------ mock NIM

const SCRIPTS = {
  'mock/reasoner': [
    { role: 'assistant', content: '' },
    { reasoning_content: 'Let me ' },
    { reasoning_content: 'think.' },
    { content: 'Hello' },
    { content: ' there' },
  ],
  'mock/inline': [
    { role: 'assistant', content: '' },
    { content: '<thi' },
    { content: 'nk>secret' },
    { content: ' stuff</th' },
    { content: 'ink>\n\nVisible' },
    { content: ' text' },
  ],
  'mock/picky': [
    { role: 'assistant', content: '' },
    { content: 'plain ok' },
  ],
  // streams that end without a finish_reason chunk
  'mock/nofinish': [
    { role: 'assistant', content: '' },
    { content: 'abc<' },
  ],
  'mock/nofinish-r': [
    { role: 'assistant', content: '' },
    { reasoning_content: 'hm' },
  ],
};
const NO_FINISH = new Set(['mock/nofinish', 'mock/nofinish-r']);

const mockLog = [];

function mockHandler(req, res) {
  let data = '';
  req.on('data', (c) => (data += c));
  req.on('end', async () => {
    const json = (status, obj, headers) => {
      res.writeHead(status, Object.assign({ 'Content-Type': 'application/json' }, headers || {}));
      res.end(JSON.stringify(obj));
    };
    if (req.url === '/_log') return json(200, mockLog);
    if (req.url === '/v1/models') {
      return json(200, { data: [{ id: 'mock/reasoner' }, { id: 'mock/inline' }, { id: 'mock/picky' }, { id: 'other/model' }] });
    }
    const body = data ? JSON.parse(data) : {};
    mockLog.push({ model: body.model, kwargs: body.chat_template_kwargs, max_tokens: body.max_tokens, effort: body.reasoning_effort, budget: body.reasoning_budget, tokenBudget: body.thinking_token_budget, reasoning: body.reasoning, messages: body.messages });
    const m = body.model;
    if (m === 'mock/slow' || m === 'mock/slow500') await sleep(1200);
    if (m === 'mock/slow500') return json(500, { error: { message: 'boom' } });
    if (m === 'mock/gone410') return json(410, { detail: 'gone' });
    // rejects any system message (like models whose chat template has no system role)
    if (m === 'mock/nosys' && (body.messages || []).some((x) => x.role === 'system')) {
      return json(400, { error: { message: 'system role not supported' } });
    }
    if (m === 'mock/gone') return json(404, { detail: 'Function not found for account' });
    if (m === 'mock/error500') return json(500, { error: { message: 'boom' } });
    if (m === 'mock/picky' && (body.chat_template_kwargs || body.max_tokens > 4096)) {
      return json(400, { error: { message: 'unknown field' } });
    }
    // accepts thinking flags, but the raised max_tokens does not fit its context
    if (m === 'mock/ctxlimit' && body.max_tokens > 4096) {
      return json(400, { error: { message: 'max_tokens is too large for this context' } });
    }
    // rejects any reasoning_effort inside chat_template_kwargs
    if (m === 'mock/noeffort' && body.chat_template_kwargs && body.chat_template_kwargs.reasoning_effort) {
      return json(400, { error: { message: 'unknown reasoning_effort' } });
    }
    const nthCall = mockLog.filter((e) => e.model === m).length; // 1 = first call for this model
    if (m === 'mock/ratelimit-once' && nthCall === 1) return json(429, { detail: 'Too Many Requests' }, { 'Retry-After': '0' });
    if (m === 'mock/alwaysrl') return json(429, { detail: 'Too Many Requests' }, { 'Retry-After': '0' });
    if (m === 'mock/longrl') return json(429, { detail: 'Too Many Requests' }, { 'Retry-After': '3600' });
    const script = SCRIPTS[m] || SCRIPTS['mock/reasoner'];

    if (!body.stream) {
      const content = script.map((d) => d.content || '').join('');
      const reasoning = script.map((d) => d.reasoning_content || '').join('');
      const message = { role: 'assistant', content };
      if (reasoning) message.reasoning_content = reasoning;
      return json(200, { id: 'x', object: 'chat.completion', model: m, choices: [{ index: 0, message, finish_reason: 'stop' }] });
    }

    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const events = script.map((delta) => ({ id: 'x', object: 'chat.completion.chunk', model: m, choices: [{ index: 0, delta, finish_reason: null }] }));
    if (!NO_FINISH.has(m)) events.push({ id: 'x', object: 'chat.completion.chunk', model: m, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
    (async () => {
      for (const ev of events) {
        const s = `data: ${JSON.stringify(ev)}\n\n`;
        const half = Math.floor(s.length / 2);
        res.write(s.slice(0, half)); // split events across writes on purpose
        await sleep(4);
        res.write(s.slice(half));
        await sleep(4);
      }
      res.write('data: [DONE]\n\n');
      res.end();
    })();
  });
}

// ------------------------------------------------------------ proxy launcher

async function startProxy(extraEnv) {
  const port = await freePort();
  const modelsFile = path.join(os.tmpdir(), `nim-proxy-test-models-${port}.json`);
  fs.writeFileSync(
    modelsFile,
    JSON.stringify({
      recommended: [
        { id: 'mock/reasoner', name: 'Mock Reasoner', effort_style: 'deepseek' },
        { id: 'mock/missing' },
        { id: 'mock/gptoss', effort_style: 'effort' },
        { id: 'mock/muse', effort_style: 'strength' },
        { id: 'mock/nemo', effort_style: 'budget' },
        { id: 'mock/noeffort', effort_style: 'deepseek' },
        { id: 'mock/glm', effort_style: 'glm' },
        { id: 'mock/eff5', effort_style: 'effort5' },
        { id: 'mock/hintoff', effort_style: 'none', effort_hint: false },
        { id: 'mock/hinton', effort_style: 'deepseek', effort_hint: true },
        { id: 'mock/defmed', effort_style: 'effort', default_effort: 'medium' },
        { id: 'mock/sticky', effort_style: 'deepseek', can_off: false },
        { id: 'mock/nosys' },
      ],
      hints: { max: 'CUSTOM MAX NOTE' },
      aliases: { short: 'mock/reasoner', quick: 'mock/reasoner:low' },
    })
  );
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: Object.assign({}, process.env, {
      PORT: String(port),
      NIM_API_KEY: 'fake-nim-key',
      CLIENT_AUTH_KEY: KEY,
      NIM_BASE_URL: `http://127.0.0.1:${mockPort}/v1`,
      MODELS_FILE: modelsFile,
    }, extraEnv || {}),
  });
  let logs = '';
  child.stdout.on('data', (d) => (logs += d));
  child.stderr.on('data', (d) => (logs += d));
  for (let i = 0; i < 50; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/health`);
      if (r.ok) break;
    } catch (_) {
      /* not up yet */
    }
    await sleep(100);
  }
  await sleep(200); // let the startup model check print
  return { port, logs: () => logs, kill: () => child.kill() };
}

function chat(proxy, body, opts) {
  const headers = { 'Content-Type': 'application/json' };
  if (!opts || opts.auth !== false) headers.Authorization = `Bearer ${KEY}`;
  return fetch(`http://127.0.0.1:${proxy.port}/v1/chat/completions`, {
    method: 'POST',
    headers,
    body: JSON.stringify(Object.assign({ messages: [{ role: 'user', content: 'hi' }] }, body)),
  });
}

async function readStream(r) {
  const text = await r.text();
  let content = '';
  let sawReasoningField = false;
  let sawDone = false;
  for (const line of text.split('\n')) {
    if (!line.startsWith('data:')) continue;
    const p = line.slice(5).trim();
    if (p === '[DONE]') {
      sawDone = true;
      continue;
    }
    const obj = JSON.parse(p);
    for (const ch of obj.choices || []) {
      const d = ch.delta || {};
      if (d.reasoning_content || d.reasoning) sawReasoningField = true;
      if (typeof d.content === 'string') content += d.content;
    }
  }
  return { content, sawReasoningField, sawDone };
}

// ------------------------------------------------------------ tests

let mockPort;

async function main() {
  const mock = http.createServer(mockHandler);
  await new Promise((r) => mock.listen(0, '127.0.0.1', r));
  mockPort = mock.address().port;

  console.log('\nDefault settings (reasoning shown, thinking on)');
  let p = await startProxy();
  try {
    const logs = p.logs();
    check('startup log lists live model with a tick', logs.includes('✓ mock/reasoner'), logs);
    check('startup log flags missing model', logs.includes('✗ mock/missing'));

    let r = await fetch(`http://127.0.0.1:${p.port}/health`);
    check('/health is open', r.status === 200);

    r = await fetch(`http://127.0.0.1:${p.port}/v1/models`);
    check('/v1/models without key is 401', r.status === 401);
    r = await fetch(`http://127.0.0.1:${p.port}/v1/models`, { headers: { Authorization: `Bearer ${KEY}` } });
    const models = await r.json();
    check('/v1/models with key lists models, known ones first', r.status === 200 && models.data[0].id === 'mock/reasoner' && models.data.some((m) => m.id === 'other/model'));

    r = await chat(p, { model: 'mock/reasoner' }, { auth: false });
    check('chat without key is 401', r.status === 401);
    r = await chat(p, {});
    const e = await r.json();
    check('chat with no model is 400 with a helpful message', r.status === 400 && /model name/i.test(e.error.message));

    r = await chat(p, { model: 'mock/reasoner', stream: true, max_tokens: 300 });
    let s = await readStream(r);
    check('stream: reasoning folded into <think> block', s.content === '<think>\nLet me think.\n</think>\n\nHello there', JSON.stringify(s.content));
    check('stream: no reasoning_content field left', !s.sawReasoningField);
    check('stream: ends with [DONE]', s.sawDone);
    check('response names the model', r.headers.get('x-proxy-model') === 'mock/reasoner');

    const last = (await (await fetch(`http://127.0.0.1:${mockPort}/_log`)).json()).pop();
    check('thinking flags sent upstream', last.kwargs && last.kwargs.thinking === true && last.kwargs.enable_thinking === true, JSON.stringify(last));
    check('low max_tokens raised so reasoning cannot eat it all', last.max_tokens === 8192, JSON.stringify(last));

    r = await chat(p, { model: 'mock/reasoner' });
    const full = await r.json();
    check('non-stream: reasoning folded into <think> block', full.choices[0].message.content === '<think>\nLet me think.\n</think>\n\nHello there', JSON.stringify(full.choices[0].message));

    r = await chat(p, { model: 'short', stream: true });
    s = await readStream(r);
    check('alias resolves to the real model', r.status === 200 && s.content.endsWith('Hello there'));

    r = await chat(p, { model: 'mock/gone' });
    const g = await r.json();
    check('unknown model -> 404 naming the model', r.status === 404 && g.error.message.includes('mock/gone'), JSON.stringify(g));

    r = await chat(p, { model: 'mock/error500' });
    check('upstream 500 -> 502 and no silent fallback', r.status === 502);

    // picky model: rejects thinking flags, should be retried plain, then remembered
    const before = (await (await fetch(`http://127.0.0.1:${mockPort}/_log`)).json()).length;
    r = await chat(p, { model: 'mock/picky', stream: true });
    s = await readStream(r);
    check('picky model recovers by retrying without tweaks', r.status === 200 && s.content === 'plain ok', s.content);
    let log = await (await fetch(`http://127.0.0.1:${mockPort}/_log`)).json();
    check('picky: tried tweaked, then fewer tweaks, then plain (3 upstream calls)', log.length - before === 3, String(log.length - before));
    r = await chat(p, { model: 'mock/picky', stream: true });
    await readStream(r);
    log = await (await fetch(`http://127.0.0.1:${mockPort}/_log`)).json();
    check('picky: next request goes straight to plain (1 call)', log.length - before === 4, String(log.length - before));

    // context-limited model: the raised max_tokens is what fails, thinking flags are fine
    const before2 = log.length;
    r = await chat(p, { model: 'mock/ctxlimit', stream: true });
    s = await readStream(r);
    log = await (await fetch(`http://127.0.0.1:${mockPort}/_log`)).json();
    check('ctxlimit: recovers (flags kept, max_tokens not raised) in 2 calls', r.status === 200 && s.content.endsWith('Hello there') && log.length - before2 === 2, String(log.length - before2));
    check('ctxlimit: second call still has thinking flags', log[log.length - 1].kwargs && log[log.length - 1].kwargs.thinking === true, JSON.stringify(log[log.length - 1]));
    check('ctxlimit: second call has the original (unset) max_tokens', log[log.length - 1].max_tokens === undefined, JSON.stringify(log[log.length - 1]));
    r = await chat(p, { model: 'mock/ctxlimit', stream: true });
    await readStream(r);
    log = await (await fetch(`http://127.0.0.1:${mockPort}/_log`)).json();
    check('ctxlimit: thinking flags are NOT switched off for good (next request tries them again, 2 more calls)', log.length - before2 === 4 && log[log.length - 1].kwargs && log[log.length - 1].kwargs.thinking === true, String(log.length - before2));

    // rate limits
    const before3 = log.length;
    r = await chat(p, { model: 'mock/ratelimit-once', stream: true });
    s = await readStream(r);
    log = await (await fetch(`http://127.0.0.1:${mockPort}/_log`)).json();
    check('429 once: same model is retried and succeeds', r.status === 200 && s.content.endsWith('Hello there') && log.length - before3 === 2, String(log.length - before3));
    check('429 retry is logged', p.logs().includes('[RETRY'));

    const before4 = log.length;
    r = await chat(p, { model: 'mock/alwaysrl' });
    log = await (await fetch(`http://127.0.0.1:${mockPort}/_log`)).json();
    check('429 forever: gives up with 429 after 1 + 2 retries', r.status === 429 && log.length - before4 === 3, `${r.status} ${log.length - before4}`);

    const before5 = log.length;
    r = await chat(p, { model: 'mock/longrl' });
    log = await (await fetch(`http://127.0.0.1:${mockPort}/_log`)).json();
    check('429 with a huge Retry-After: fails fast, no waiting', r.status === 429 && log.length - before5 === 1, `${r.status} ${log.length - before5}`);

    // bots / wrong keys should not flood the log
    for (let i = 0; i < 5; i++) await fetch(`http://127.0.0.1:${p.port}/v1/models`);
    const authLines = p.logs().split('\n').filter((l) => l.includes('[AUTH] rejected'));
    check('repeated rejected requests are collapsed into few log lines', authLines.length <= 2, String(authLines.length));

    r = await fetch(`http://127.0.0.1:${p.port}/health`);
    const h = await r.json();
    check('/health reports the version from package.json', h.version === require('../package.json').version, JSON.stringify(h));


    // ---- reasoning effort levels
    const lastCall = async () => (await (await fetch(`http://127.0.0.1:${mockPort}/_log`)).json()).pop();

    r = await chat(p, { model: 'mock/reasoner:max', max_tokens: 300 });
    await r.json();
    let c = await lastCall();
    check('deepseek style: ":max" -> reasoning_effort max, thinking on', c.kwargs.reasoning_effort === 'max' && c.kwargs.thinking === true, JSON.stringify(c));
    check('max level raises max_tokens to its floor', c.max_tokens === 32768, JSON.stringify(c));
    check('suffix is not sent upstream as part of the model name', c.model === 'mock/reasoner', JSON.stringify(c));
    check('response says which effort was used', r.headers.get('x-proxy-effort') === 'max' && r.headers.get('x-proxy-model') === 'mock/reasoner');

    r = await chat(p, { model: 'mock/reasoner:extra' });
    await r.json();
    c = await lastCall();
    check('deepseek style: ":extra" -> xhigh', c.kwargs.reasoning_effort === 'xhigh', JSON.stringify(c));

    r = await chat(p, { model: 'mock/reasoner:low', max_tokens: 300 });
    await r.json();
    c = await lastCall();
    check('deepseek style: ":low" -> low, smaller floor', c.kwargs.reasoning_effort === 'low' && c.max_tokens === 4096, JSON.stringify(c));

    r = await chat(p, { model: 'mock/reasoner:medium' });
    await r.json();
    c = await lastCall();
    check('deepseek has no medium: rounds down to low and says so', c.kwargs.reasoning_effort === 'low' && r.headers.get('x-proxy-effort') === 'low', JSON.stringify(c));

    r = await chat(p, { model: 'mock/reasoner:off', max_tokens: 300 });
    await r.json();
    c = await lastCall();
    check('":off" turns thinking off, no effort, max_tokens untouched', c.kwargs.thinking === false && c.kwargs.reasoning_effort === undefined && c.max_tokens === 300, JSON.stringify(c));

    r = await chat(p, { model: 'mock/gptoss:max' });
    await r.json();
    c = await lastCall();
    check('effort style: top-level reasoning_effort, max clamps to high', c.effort === 'high' && c.kwargs.reasoning_effort === undefined && r.headers.get('x-proxy-effort') === 'high', JSON.stringify(c));
    r = await chat(p, { model: 'mock/gptoss:off' });
    await r.json();
    c = await lastCall();
    check('model that cannot turn off: ":off" becomes low', c.effort === 'low', JSON.stringify(c));

    r = await chat(p, { model: 'mock/muse:max' });
    await r.json();
    c = await lastCall();
    check('strength style: max -> reasoning_strength xhigh', c.kwargs.reasoning_strength === 'xhigh', JSON.stringify(c));

    r = await chat(p, { model: 'mock/nemo:high', max_tokens: 300 });
    await r.json();
    c = await lastCall();
    check('budget style: high -> reasoning_budget 4096 with room left for the answer', c.budget === 4096 && c.max_tokens >= 6144, JSON.stringify(c));

    r = await chat(p, { model: 'mock/unlisted:high', max_tokens: 300 });
    await r.json();
    c = await lastCall();
    check('model with no style: thinking on + token floor only', c.kwargs.thinking === true && c.kwargs.reasoning_effort === undefined && c.effort === undefined && c.max_tokens === 8192, JSON.stringify(c));

    r = await chat(p, { model: 'mock/reasoner', reasoning_effort: 'high' });
    await r.json();
    c = await lastCall();
    check("client's own reasoning_effort is used, and translated for the model", c.kwargs.reasoning_effort === 'high' && c.effort === undefined, JSON.stringify(c));
    r = await chat(p, { model: 'mock/reasoner', reasoning_effort: 'min' });
    await r.json();
    c = await lastCall();
    check('client value "min" means low', c.kwargs.reasoning_effort === 'low', JSON.stringify(c));
    r = await chat(p, { model: 'mock/reasoner', reasoning: { effort: 'max' } });
    await r.json();
    c = await lastCall();
    check('client reasoning.effort object form works too', c.kwargs.reasoning_effort === 'max' && c.reasoning === undefined, JSON.stringify(c));
    r = await chat(p, { model: 'mock/reasoner:low', reasoning_effort: 'max' });
    await r.json();
    c = await lastCall();
    check('model-name suffix beats the client field', c.kwargs.reasoning_effort === 'low', JSON.stringify(c));
    r = await chat(p, { model: 'short:high' });
    await r.json();
    c = await lastCall();
    check('alias + suffix works', c.model === 'mock/reasoner' && c.kwargs.reasoning_effort === 'high', JSON.stringify(c));
    r = await chat(p, { model: 'mock/reasoner', reasoning_effort: 'auto' });
    await r.json();
    c = await lastCall();
    check('client "auto" means no preference (nothing forwarded, normal behaviour)', c.kwargs.reasoning_effort === undefined && c.effort === undefined && c.kwargs.thinking === true, JSON.stringify(c));

    // a model that rejects one effort value: drop just that setting, keep thinking on
    let beforeE = (await (await fetch(`http://127.0.0.1:${mockPort}/_log`)).json()).length;
    r = await chat(p, { model: 'mock/noeffort:high' });
    await r.json();
    let logE = await (await fetch(`http://127.0.0.1:${mockPort}/_log`)).json();
    check('rejected effort value: request still succeeds with thinking kept', r.status === 200 && logE[logE.length - 1].kwargs.thinking === true && logE[logE.length - 1].kwargs.reasoning_effort === undefined && logE.length - beforeE === 3, `${r.status} calls=${logE.length - beforeE} ${JSON.stringify(logE[logE.length - 1])}`);
    beforeE = logE.length;
    r = await chat(p, { model: 'mock/noeffort:high' });
    await r.json();
    logE = await (await fetch(`http://127.0.0.1:${mockPort}/_log`)).json();
    check('rejected effort value is remembered (1 call next time)', logE.length - beforeE === 1, String(logE.length - beforeE));

    r = await fetch(`http://127.0.0.1:${p.port}/health`);
    check('/health shows the default effort', (await r.json()).effort === 'default');

    // truncated stream: no finish_reason from upstream
    r = await chat(p, { model: 'mock/nofinish-r', stream: true });
    s = await readStream(r);
    check('stream with no finish_reason: <think> block is still closed', s.content === '<think>\nhm\n</think>', JSON.stringify(s.content));

    // ---- the "think this much" prompt note: closest-to-a-level control for models without a real setting
    const sys = (c) => (c.messages || []).filter((x) => x.role === 'system').map((x) => (typeof x.content === 'string' ? x.content : JSON.stringify(x.content)));

    r = await chat(p, { model: 'mock/unlisted:low' });
    await r.json();
    c = await lastCall();
    check('model with no setting: a short effort note is added as a system message', sys(c).length === 1 && sys(c)[0].includes('Reasoning effort: low'), JSON.stringify(c.messages));
    r = await chat(p, { model: 'mock/unlisted:high', messages: [{ role: 'system', content: 'You are Bob.' }, { role: 'user', content: 'hi' }] });
    await r.json();
    c = await lastCall();
    check('note is appended to the existing system message instead of adding another', c.messages.length === 2 && c.messages[0].content.startsWith('You are Bob.') && c.messages[0].content.includes('Reasoning effort: high'), JSON.stringify(c.messages));
    r = await chat(p, { model: 'mock/unlisted:high', messages: [{ role: 'system', content: 'A' }, { role: 'user', content: 'hi' }, { role: 'system', content: 'B' }, { role: 'user', content: 'again' }] });
    await r.json();
    c = await lastCall();
    check('with several system messages the LAST one carries the note', c.messages[0].content === 'A' && c.messages[2].content.startsWith('B') && c.messages[2].content.includes('Reasoning effort: high') && c.messages.length === 4, JSON.stringify(c.messages));
    r = await chat(p, { model: 'mock/unlisted:max' });
    await r.json();
    c = await lastCall();
    check('notes can be customised in models.json ("hints")', sys(c)[0].includes('CUSTOM MAX NOTE'), JSON.stringify(c.messages));
    r = await chat(p, { model: 'mock/unlisted' });
    await r.json();
    c = await lastCall();
    check('no level asked for: prompt left alone', sys(c).length === 0, JSON.stringify(c.messages));
    r = await chat(p, { model: 'mock/unlisted:off' });
    await r.json();
    c = await lastCall();
    check('\":off\": thinking off and no note', sys(c).length === 0 && c.kwargs.thinking === false, JSON.stringify(c));
    r = await chat(p, { model: 'mock/reasoner:high' });
    await r.json();
    c = await lastCall();
    check('exact native level: no note needed', sys(c).length === 0 && c.kwargs.reasoning_effort === 'high', JSON.stringify(c));
    r = await chat(p, { model: 'mock/reasoner:medium' });
    await r.json();
    c = await lastCall();
    check('rounded level (deepseek has no medium): native low plus a "medium" note', c.kwargs.reasoning_effort === 'low' && sys(c)[0] && sys(c)[0].includes('Reasoning effort: medium'), JSON.stringify(c));

    r = await chat(p, { model: 'mock/glm:medium' });
    await r.json();
    c = await lastCall();
    check('glm style: medium is never sent (the model would treat it as max); low + medium note instead', c.kwargs.reasoning_effort === 'low' && sys(c)[0].includes('Reasoning effort: medium'), JSON.stringify(c));
    r = await chat(p, { model: 'mock/glm:high' });
    await r.json();
    c = await lastCall();
    check('glm style: high', c.kwargs.reasoning_effort === 'high' && sys(c).length === 0, JSON.stringify(c));
    r = await chat(p, { model: 'mock/glm:max' });
    await r.json();
    c = await lastCall();
    check('glm style: max', c.kwargs.reasoning_effort === 'max', JSON.stringify(c));
    r = await chat(p, { model: 'mock/glm:off' });
    await r.json();
    c = await lastCall();
    check('glm cannot be switched off: \":off\" becomes low, thinking stays on', c.kwargs.reasoning_effort === 'low' && c.kwargs.thinking === true && r.headers.get('x-proxy-effort') === 'low', JSON.stringify(c));

    r = await chat(p, { model: 'mock/eff5:extra' });
    await r.json();
    c = await lastCall();
    check('effort5 style: extra -> xhigh (top-level reasoning_effort)', c.effort === 'xhigh' && c.kwargs.reasoning_effort === undefined, JSON.stringify(c));
    r = await chat(p, { model: 'mock/eff5:medium' });
    await r.json();
    c = await lastCall();
    check('effort5 style: medium is a real level', c.effort === 'medium' && sys(c).length === 0, JSON.stringify(c));

    r = await chat(p, { model: 'mock/nemo:high', max_tokens: 300 });
    await r.json();
    c = await lastCall();
    check('budget style sends the budget under every known name', c.budget === 4096 && c.tokenBudget === 4096 && c.kwargs.reasoning_budget === 4096, JSON.stringify(c));

    // per-model options in models.json
    r = await chat(p, { model: 'mock/hintoff:low' });
    await r.json();
    c = await lastCall();
    check('effort_hint:false in models.json: never adds the note', sys(c).length === 0, JSON.stringify(c));
    r = await chat(p, { model: 'mock/hinton:high' });
    await r.json();
    c = await lastCall();
    check('effort_hint:true in models.json: note added on top of the native setting', c.kwargs.reasoning_effort === 'high' && sys(c)[0].includes('Reasoning effort: high'), JSON.stringify(c));
    r = await chat(p, { model: 'mock/defmed' });
    await r.json();
    c = await lastCall();
    check('default_effort in models.json applies when no level is typed', c.effort === 'medium', JSON.stringify(c));
    r = await chat(p, { model: 'mock/defmed:high' });
    await r.json();
    c = await lastCall();
    check('...and the :level suffix still wins', c.effort === 'high', JSON.stringify(c));
    r = await chat(p, { model: 'mock/defmed', reasoning_effort: 'low' });
    await r.json();
    c = await lastCall();
    check('...and so does the client field', c.effort === 'low', JSON.stringify(c));
    r = await chat(p, { model: 'mock/sticky:off' });
    await r.json();
    c = await lastCall();
    check('can_off:false in models.json: \":off\" becomes low', c.kwargs.reasoning_effort === 'low' && c.kwargs.thinking === true, JSON.stringify(c));
    r = await chat(p, { model: 'quick' });
    await r.json();
    c = await lastCall();
    check('alias with a level baked in', c.model === 'mock/reasoner' && c.kwargs.reasoning_effort === 'low', JSON.stringify(c));
    r = await chat(p, { model: 'quick:high' });
    await r.json();
    c = await lastCall();
    check('...and a suffix on the alias overrides it', c.model === 'mock/reasoner' && c.kwargs.reasoning_effort === 'high', JSON.stringify(c));

    // a model that rejects the note falls back to plain, and is remembered
    let beforeN = (await (await fetch(`http://127.0.0.1:${mockPort}/_log`)).json()).length;
    r = await chat(p, { model: 'mock/nosys:low' });
    await r.json();
    let logN = await (await fetch(`http://127.0.0.1:${mockPort}/_log`)).json();
    check('model that rejects the prompt note: recovers without it (3 calls), thinking kept', r.status === 200 && logN.length - beforeN === 3 && logN[logN.length - 1].kwargs.thinking === true && sys(logN[logN.length - 1]).length === 0, `${r.status} calls=${logN.length - beforeN}`);
    beforeN = logN.length;
    r = await chat(p, { model: 'mock/nosys:low' });
    await r.json();
    logN = await (await fetch(`http://127.0.0.1:${mockPort}/_log`)).json();
    check('...and remembers it (1 call next time)', logN.length - beforeN === 1, String(logN.length - beforeN));

    // when a model's own setting was rejected earlier (mock/noeffort), the note takes over
    r = await chat(p, { model: 'mock/noeffort:high' });
    await r.json();
    c = await lastCall();
    check('rejected native setting: the prompt note covers the level from then on', c.kwargs.reasoning_effort === undefined && sys(c)[0] && sys(c)[0].includes('Reasoning effort: high'), JSON.stringify(c));

    // 410 Gone is treated like 404
    r = await chat(p, { model: 'mock/gone410' });
    const g410 = await r.json();
    check('410 Gone -> 404 with a clear message', r.status === 404 && /no longer available/.test(g410.error.message), JSON.stringify(g410));

    // effort table endpoint
    r = await fetch(`http://127.0.0.1:${p.port}/v1/effort`);
    check('/v1/effort needs the key', r.status === 401);
    r = await fetch(`http://127.0.0.1:${p.port}/v1/effort`, { headers: { Authorization: `Bearer ${KEY}` } });
    const tbl = await r.json();
    const glmRow = tbl.models.find((x) => x.model === 'mock/glm');
    check('/v1/effort shows what every level sends', r.status === 200 && glmRow && glmRow.levels.medium.sends === 'reasoning_effort=low' && glmRow.levels.medium.prompt_note === true && glmRow.levels.high.prompt_note === false && glmRow.can_off === false, JSON.stringify(glmRow));
    r = await fetch(`http://127.0.0.1:${p.port}/health`);
    const h2 = await r.json();
    check('/health shows the note and keep-alive settings', h2.effort_hint === 'auto' && h2.early_stream_after_ms === 8000, JSON.stringify(h2));
  } finally {
    p.kill();
  }

  console.log('\nREASONING=hide');
  p = await startProxy({ REASONING: 'hide' });
  try {
    let r = await chat(p, { model: 'mock/reasoner', stream: true });
    let s = await readStream(r);
    check('stream: reasoning removed', s.content === 'Hello there' && !s.sawReasoningField, JSON.stringify(s.content));
    r = await chat(p, { model: 'mock/inline', stream: true });
    s = await readStream(r);
    check('stream: inline <think> split across chunks removed', s.content === 'Visible text', JSON.stringify(s.content));
    r = await chat(p, { model: 'mock/inline' });
    const full = await r.json();
    check('non-stream: inline <think> removed', full.choices[0].message.content === 'Visible text', JSON.stringify(full.choices[0].message.content));
    r = await chat(p, { model: 'mock/reasoner' });
    const f2 = await r.json();
    check('non-stream: reasoning field removed', f2.choices[0].message.content === 'Hello there' && f2.choices[0].message.reasoning_content === undefined);
    r = await chat(p, { model: 'mock/nofinish', stream: true });
    s = await readStream(r);
    check('stream with no finish_reason: held-back text is not lost', s.content === 'abc<', JSON.stringify(s.content));
  } finally {
    p.kill();
  }

  console.log('\nREASONING=passthrough');
  p = await startProxy({ REASONING: 'passthrough' });
  try {
    const r = await chat(p, { model: 'mock/reasoner', stream: true });
    const s = await readStream(r);
    check('reasoning_content left for the client to handle', s.sawReasoningField && s.content === 'Hello there', JSON.stringify(s));
  } finally {
    p.kill();
  }

  console.log('\nTHINKING=default (nothing added to requests)');
  p = await startProxy({ THINKING: 'default' });
  try {
    const r = await chat(p, { model: 'mock/reasoner', max_tokens: 300 });
    await r.json();
    const last = (await (await fetch(`http://127.0.0.1:${mockPort}/_log`)).json()).pop();
    check('no thinking flags, max_tokens untouched', last.kwargs === undefined && last.max_tokens === 300, JSON.stringify(last));
  } finally {
    p.kill();
  }

  console.log('\nREASONING_EFFORT=low (default level from settings)');
  p = await startProxy({ REASONING_EFFORT: 'low' });
  try {
    const last = async () => (await (await fetch(`http://127.0.0.1:${mockPort}/_log`)).json()).pop();
    let r = await chat(p, { model: 'mock/reasoner', max_tokens: 300 });
    await r.json();
    let c = await last();
    check('no suffix: the setting applies', c.kwargs.reasoning_effort === 'low' && c.max_tokens === 4096, JSON.stringify(c));
    r = await chat(p, { model: 'mock/reasoner:max' });
    await r.json();
    c = await last();
    check('suffix overrides the setting', c.kwargs.reasoning_effort === 'max', JSON.stringify(c));
    r = await chat(p, { model: 'mock/reasoner:default', max_tokens: 300 });
    await r.json();
    c = await last();
    check('":default" ignores the setting (normal behaviour)', c.kwargs.reasoning_effort === undefined && c.kwargs.thinking === true && c.max_tokens === 8192, JSON.stringify(c));
  } finally {
    p.kill();
  }

  console.log('\nEFFORT_HINT=off');
  p = await startProxy({ EFFORT_HINT: 'off' });
  try {
    const r = await chat(p, { model: 'mock/unlisted:low' });
    await r.json();
    const c = (await (await fetch(`http://127.0.0.1:${mockPort}/_log`)).json()).pop();
    check('no note is ever added', (c.messages || []).every((x) => x.role !== 'system') && c.kwargs.thinking === true, JSON.stringify(c));
  } finally {
    p.kill();
  }

  console.log('\nEFFORT_HINT=on');
  p = await startProxy({ EFFORT_HINT: 'on' });
  try {
    const r = await chat(p, { model: 'mock/reasoner:high' });
    await r.json();
    const c = (await (await fetch(`http://127.0.0.1:${mockPort}/_log`)).json()).pop();
    check('note added even when the model has a native setting', c.kwargs.reasoning_effort === 'high' && c.messages.some((x) => x.role === 'system' && x.content.includes('Reasoning effort: high')), JSON.stringify(c));
    const r2 = await chat(p, { model: 'mock/hintoff:high' });
    await r2.json();
    const c2 = (await (await fetch(`http://127.0.0.1:${mockPort}/_log`)).json()).pop();
    check('...but a model\'s own effort_hint:false still wins', c2.messages.every((x) => x.role !== 'system'), JSON.stringify(c2));
  } finally {
    p.kill();
  }

  console.log('\nEARLY_STREAM_AFTER_MS=300 (slow NVIDIA)');
  p = await startProxy({ EARLY_STREAM_AFTER_MS: '300' });
  try {
    let t0 = Date.now();
    let r = await chat(p, { model: 'mock/slow', stream: true });
    const headerMs = Date.now() - t0;
    let s = await readStream(r);
    check('slow upstream: the stream opens early (well before the 1.2s answer)', r.status === 200 && headerMs < 1000, String(headerMs));
    check('slow upstream: the reply still arrives intact', s.content.endsWith('Hello there') && s.sawDone, JSON.stringify(s.content));
    check('early open is logged', p.logs().includes('[WAIT'));
    r = await chat(p, { model: 'mock/slow500', stream: true });
    s = await readStream(r);
    check('failure after an early open: shown in the chat, stream ends cleanly', r.status === 200 && s.content.includes('[nim-proxy]') && s.content.includes('boom') && s.sawDone, JSON.stringify(s.content));
    r = await chat(p, { model: 'mock/gone', stream: true });
    check('fast failure is still a real HTTP error', r.status === 404);
    r = await chat(p, { model: 'mock/slow' });
    const j = await r.json();
    check('non-streamed requests are not touched', r.status === 200 && r.headers.get('x-proxy-model') === 'mock/slow' && j.choices[0].message.content.includes('Hello there'));
  } finally {
    p.kill();
  }

  console.log('\nEARLY_STREAM_AFTER_MS=300 plus a fallback');
  p = await startProxy({ EARLY_STREAM_AFTER_MS: '300', FALLBACK_MODELS: 'mock/reasoner' });
  try {
    const r = await chat(p, { model: 'mock/slow500', stream: true });
    const s = await readStream(r);
    check('fallback still works after an early open', r.status === 200 && s.content.endsWith('Hello there') && !s.content.includes('boom'), JSON.stringify(s.content));
  } finally {
    p.kill();
  }

  console.log('\nEARLY_STREAM_AFTER_MS=0 (off)');
  p = await startProxy({ EARLY_STREAM_AFTER_MS: '0' });
  try {
    const t0 = Date.now();
    const r = await chat(p, { model: 'mock/slow', stream: true });
    const headerMs = Date.now() - t0;
    await readStream(r);
    check('headers only arrive once NVIDIA answers', headerMs >= 1000 && r.headers.get('x-proxy-model') === 'mock/slow', String(headerMs));
  } finally {
    p.kill();
  }

  console.log('\nRATE_LIMIT_RETRIES=0');
  p = await startProxy({ RATE_LIMIT_RETRIES: '0' });
  try {
    const before = (await (await fetch(`http://127.0.0.1:${mockPort}/_log`)).json()).length;
    const r = await chat(p, { model: 'mock/alwaysrl' });
    const log = await (await fetch(`http://127.0.0.1:${mockPort}/_log`)).json();
    check('429 is returned straight away, one upstream call', r.status === 429 && log.length - before === 1, `${r.status} ${log.length - before}`);
  } finally {
    p.kill();
  }

  console.log('\nFALLBACK_MODELS set');
  p = await startProxy({ FALLBACK_MODELS: 'mock/reasoner' });
  try {
    const r = await chat(p, { model: 'mock/error500' });
    const j = await r.json();
    check('falls back and says which model answered', r.status === 200 && r.headers.get('x-proxy-model') === 'mock/reasoner' && r.headers.get('x-proxy-fallback') === 'true', JSON.stringify(j));
    check('fallback is logged', p.logs().includes('[FALLBACK'));
    const r410 = await chat(p, { model: 'mock/gone410' });
    check('a 410 (model retired) also triggers the fallback', r410.status === 200 && r410.headers.get('x-proxy-model') === 'mock/reasoner');
  } finally {
    p.kill();
  }

  console.log('\nMisconfiguration');
  {
    const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
      env: Object.assign({}, process.env, { NIM_API_KEY: 'x', CLIENT_AUTH_KEY: 'short', PORT: String(await freePort()) }),
    });
    let out = '';
    child.stderr.on('data', (d) => (out += d));
    const code = await new Promise((res) => child.on('exit', res));
    check('too-short CLIENT_AUTH_KEY refuses to start with a clear message', code === 1 && /too short/.test(out), out);
  }

  {
    const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
      env: Object.assign({}, process.env, { NIM_API_KEY: 'x', CLIENT_AUTH_KEY: KEY, UPSTREAM_TIMEOUT_MS: 'ten seconds', PORT: String(await freePort()) }),
    });
    let out = '';
    child.stderr.on('data', (d) => (out += d));
    const code = await new Promise((res) => child.on('exit', res));
    check('a typo in a numeric setting is reported instead of silently ignored', code === 1 && /UPSTREAM_TIMEOUT_MS/.test(out), out);
  }
  {
    const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
      env: Object.assign({}, process.env, { NIM_API_KEY: 'x', CLIENT_AUTH_KEY: KEY, REASONING_EFFORT: 'turbo', PORT: String(await freePort()) }),
    });
    let out = '';
    child.stderr.on('data', (d) => (out += d));
    const code = await new Promise((res) => child.on('exit', res));
    check('an unknown REASONING_EFFORT is reported at startup', code === 1 && /REASONING_EFFORT/.test(out), out);
  }

  {
    const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
      env: Object.assign({}, process.env, { NIM_API_KEY: 'x', CLIENT_AUTH_KEY: KEY, EFFORT_HINT: 'sometimes', PORT: String(await freePort()) }),
    });
    let out = '';
    child.stderr.on('data', (d) => (out += d));
    const code = await new Promise((res) => child.on('exit', res));
    check('an unknown EFFORT_HINT is reported at startup', code === 1 && /EFFORT_HINT/.test(out), out);
  }

  mock.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
