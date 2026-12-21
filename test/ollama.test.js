import { test } from 'node:test';
import assert from 'node:assert/strict';
import { OllamaClient, extractJson } from '../src/agents/ollama.js';
import { normalizeOllamaHost } from '../src/config.js';

const ok = (content, extra = {}) =>
  new Response(JSON.stringify({ message: { content }, prompt_eval_count: 50, eval_count: 10, ...extra }), { status: 200 });

function client(fetchImpl, opts = {}) {
  const calls = [];
  const c = new OllamaClient({ host: 'http://ollama.test', model: 'qwen2.5-coder:1.5b', maxRetries: 1, fetchImpl, onCall: (x) => calls.push(x), ...opts });
  return { c, calls };
}

test('parses JSON replies and records latency and token counts', async () => {
  const { c, calls } = client(async () => ok('{"summary":"s","operations":[]}'));
  const r = await c.chatJson({ messages: [] });
  assert.deepEqual(r.json, { summary: 's', operations: [] });
  assert.equal(r.promptTokens, 50);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].ok, true);
});

test('retries a malformed reply once, then succeeds', async () => {
  let n = 0;
  const { c, calls } = client(async () => (n++ === 0 ? ok('sorry, I cannot') : ok('{"operations":[]}')));
  const r = await c.chatJson({ messages: [] });
  assert.equal(r.attempts, 2);
  assert.deepEqual(calls.map((x) => x.ok), [false, true]);
});

test('connection refused is reported as MODEL_UNAVAILABLE with a fix', async () => {
  const refused = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
  const { c, calls } = client(async () => {
    throw refused;
  });
  await assert.rejects(() => c.chatJson({ messages: [] }), (e) => e.code === 'MODEL_UNAVAILABLE' && /ollama serve/.test(e.message));
  assert.equal(calls.length, 2, 'retried once');
});

test('a missing model is reported with the pull command and not retried', async () => {
  const { c, calls } = client(async () => new Response('{"error":"model \\"qwen2.5-coder:1.5b\\" not found, try pulling it first"}', { status: 404 }));
  await assert.rejects(() => c.chatJson({ messages: [] }), (e) => e.code === 'MODEL_NOT_INSTALLED' && /ollama pull qwen2\.5-coder:1\.5b/.test(e.message));
  assert.equal(calls.length, 1);
});

test('a timeout is not retried', async () => {
  const { c, calls } = client(
    (url, init) =>
      new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason))),
    { timeoutMs: 30 },
  );
  await assert.rejects(() => c.chatJson({ messages: [] }), (e) => e.code === 'MODEL_TIMEOUT');
  assert.equal(calls.length, 1);
});

test('extractJson tolerates code fences and surrounding text', () => {
  assert.deepEqual(extractJson('Here you go:\n```json\n{"a":1}\n```'), { a: 1 });
  assert.deepEqual(extractJson('prefix {"a":{"b":2}} suffix'), { a: { b: 2 } });
  assert.equal(extractJson('no json here'), null);
});

test('listModels never throws when Ollama is down', async () => {
  const { c } = client(async () => {
    throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
  });
  const r = await c.listModels();
  assert.equal(r.available, false);
  assert.match(r.error, /not running/);
});

test('normalizeOllamaHost handles Windows bind-all and schemeless hosts', () => {
  assert.equal(normalizeOllamaHost(''), 'http://127.0.0.1:11434');
  assert.equal(normalizeOllamaHost('0.0.0.0'), 'http://127.0.0.1:11434');
  assert.equal(normalizeOllamaHost('0.0.0.0:11435'), 'http://127.0.0.1:11435');
  assert.equal(normalizeOllamaHost('http://0.0.0.0:11434/'), 'http://127.0.0.1:11434');
  assert.equal(normalizeOllamaHost(':11434'), 'http://127.0.0.1:11434');
  assert.equal(normalizeOllamaHost('192.168.1.20'), 'http://192.168.1.20:11434');
  assert.equal(normalizeOllamaHost('http://127.0.0.1:9'), 'http://127.0.0.1:9');
});
