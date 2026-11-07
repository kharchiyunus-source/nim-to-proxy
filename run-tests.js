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
};

const mockLog = [];

function mockHandler(req, res) {
  let data = '';
  req.on('data', (c) => (data += c));
  req.on('end', () => {
    const json = (status, obj) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    if (req.url === '/_log') return json(200, mockLog);
    if (req.url === '/v1/models') {
      return json(200, { data: [{ id: 'mock/reasoner' }, { id: 'mock/inline' }, { id: 'mock/picky' }, { id: 'other/model' }] });
    }
    const body = data ? JSON.parse(data) : {};
    mockLog.push({ model: body.model, kwargs: body.chat_template_kwargs, max_tokens: body.max_tokens });
    const m = body.model;
    if (m === 'mock/gone') return json(404, { detail: 'Function not found for account' });
    if (m === 'mock/error500') return json(500, { error: { message: 'boom' } });
    if (m === 'mock/picky' && (body.chat_template_kwargs || body.max_tokens > 4096)) {
      return json(400, { error: { message: 'unknown field' } });
    }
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
    events.push({ id: 'x', object: 'chat.completion.chunk', model: m, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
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
    JSON.stringify({ recommended: [{ id: 'mock/reasoner', name: 'Mock Reasoner' }, { id: 'mock/missing' }], aliases: { short: 'mock/reasoner' } })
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
    check('picky: tried tweaked then plain (2 upstream calls)', log.length - before === 2, String(log.length - before));
    r = await chat(p, { model: 'mock/picky', stream: true });
    await readStream(r);
    log = await (await fetch(`http://127.0.0.1:${mockPort}/_log`)).json();
    check('picky: next request goes straight to plain (1 call)', log.length - before === 3, String(log.length - before));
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

  console.log('\nFALLBACK_MODELS set');
  p = await startProxy({ FALLBACK_MODELS: 'mock/reasoner' });
  try {
    const r = await chat(p, { model: 'mock/error500' });
    const j = await r.json();
    check('falls back and says which model answered', r.status === 200 && r.headers.get('x-proxy-model') === 'mock/reasoner' && r.headers.get('x-proxy-fallback') === 'true', JSON.stringify(j));
    check('fallback is logged', p.logs().includes('[FALLBACK'));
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

  mock.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
