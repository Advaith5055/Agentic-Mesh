#!/usr/bin/env node
/**
 * End-to-end demonstration against RUNNING nodes (start them first with `npm run mesh`).
 *
 *   npm run demo
 *   npm run demo -- --planner http://192.168.1.20:3001 --executor http://192.168.1.21:3002
 *   npm run demo -- --prompt "Set the stock of BRD-01 to 40"
 *
 * Submits one request to the planner, waits for the plan, approves it as "Demo script",
 * waits for the executor to commit it, then checks that both nodes hold the same rows and
 * that the audit chain verifies on both. The default request adds a clearly labelled DEMO
 * category and item, with a unique SKU so the demo can be run more than once.
 */
import { sessionHeaders } from './lib/session.mjs';
const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const plannerUrl = arg('planner', 'http://localhost:3001').replace(/\/$/, '');
const executorUrl = arg('executor', 'http://localhost:3002').replace(/\/$/, '');
// A short run code (base-36 time) keeps names unique across runs, e.g. "Demo K3F9QZ".
const run = Date.now().toString(36).slice(-6).toUpperCase();
const category = `Demo ${run}`;
const sku = `DEMO-${run}`;
const prompt = arg('prompt', `Add a ${category} category with Demo Sample Box (SKU ${sku}) at 9.99, 12 in stock`);
const apiKey = process.env.MESH_API_KEY || '';
const TIMEOUT_MS = Number(arg('timeout', 180_000));

const started = performance.now();
const since = () => `${((performance.now() - started) / 1000).toFixed(1)} s`.padStart(7);
const say = (msg) => console.log(`${since()}  ${msg}`);

async function call(base, method, path, body) {
  const headers = { accept: 'application/json', 'x-operator': 'Demo script' };
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (apiKey) headers['x-api-key'] = apiKey;
  Object.assign(headers, await sessionHeaders(base));
  let res;
  try {
    res = await fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(15_000) });
  } catch (error) {
    throw new Error(`Cannot reach ${base} (${error.cause?.code ?? error.message}). Is the node running? Start the mesh with "npm run mesh".`);
  }
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`${method} ${base}${path} -> HTTP ${res.status}: ${data?.error?.message ?? 'no details'}`);
  return data;
}

async function waitFor(label, check) {
  const deadline = Date.now() + TIMEOUT_MS;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`Timed out after ${TIMEOUT_MS / 1000} s waiting for ${label}`);
}

try {
  const [planner, executor] = await Promise.all([call(plannerUrl, 'GET', '/api/status'), call(executorUrl, 'GET', '/api/status')]);
  say(`Planner node "${planner.node_id}" (${planner.role}) and executor node "${executor.node_id}" (${executor.role}) are reachable`);
  if (!['planner', 'peer', 'router'].includes(planner.role)) throw new Error(`${plannerUrl} is a ${planner.role} node; it cannot take requests`);

  say(`Submitting: "${prompt}"`);
  const created = await call(plannerUrl, 'POST', '/api/tasks', { prompt });
  const taskId = created.task?.id ?? created.taskId;
  if (!taskId) throw new Error(`Unexpected reply: ${JSON.stringify(created)}`);

  const planned = await waitFor('a plan and agent review', async () => {
    const { task } = await call(plannerUrl, 'GET', `/api/tasks/${taskId}`);
    return task.status === 'QUEUED' || task.status === 'PLANNED' ? null : task;
  });
  if (planned.status === 'FAILED') throw new Error(`Planning failed: ${planned.error}`);
  say(`Planned by ${planned.plan_source === 'template' ? 'the template cache' : 'the local model'} in ${planned.model_latency_ms ?? '?'} ms, risk ${planned.risk_level}:`);
  for (const step of planned.steps) console.log(`           - ${step.description}`);
  if (planned.agent_review?.outcome) say(`Agent review: ${planned.agent_review.outcome}${planned.agent_review.reason ? ` (${planned.agent_review.reason})` : ''}`);

  if (planned.status === 'AWAITING_APPROVAL') {
    await call(plannerUrl, 'POST', `/api/tasks/${taskId}/approve`, { note: 'Approved by scripts/demo.mjs' });
    say('Approved as "Demo script"');
  } else {
    say(`No approval needed (status ${planned.status})`);
  }

  const done = await waitFor('the executor to finish', async () => {
    const { task } = await call(plannerUrl, 'GET', `/api/tasks/${taskId}`);
    return ['COMPLETED', 'FAILED', 'REJECTED', 'CANCELLED'].includes(task.status) ? task : null;
  });
  if (done.status !== 'COMPLETED') throw new Error(`Task ended as ${done.status}: ${done.error ?? ''}`);
  say(`Executed on "${done.executor_node}": ${done.result?.summary ?? `${done.steps.length} step(s) committed`}`);

  // Both replicas should converge on the same rows.
  const snapshot = async (base) => {
    const { rows } = await call(base, 'GET', `/api/data/items?limit=1000`);
    return JSON.stringify(rows.map(({ id, name, sku: s, price, stock, category_id }) => [id, name, s, price, stock, category_id]).sort());
  };
  await waitFor('both replicas to match', async () => (await snapshot(plannerUrl)) === (await snapshot(executorUrl)));
  say('Planner and executor hold identical item tables');

  const [pa, ea] = await Promise.all([call(plannerUrl, 'GET', '/api/audit?limit=1'), call(executorUrl, 'GET', '/api/audit?limit=1')]);
  say(`Audit chain: planner ${pa.integrity.ok ? 'verified' : 'BROKEN'} (${pa.integrity.checked} entries), executor ${ea.integrity.ok ? 'verified' : 'BROKEN'} (${ea.integrity.checked} entries)`);
  if (!pa.integrity.ok || !ea.integrity.ok) throw new Error('Audit chain verification failed');

  console.log(`\nDone. Open the task in the planner dashboard: http://localhost:5173/#/tasks/${taskId}`);
} catch (error) {
  console.error(`\n${since()}  Demo stopped: ${error.message}`);
  process.exit(1);
}
