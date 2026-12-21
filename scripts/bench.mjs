#!/usr/bin/env node
/**
 * Benchmark: a fixed workload that produces the figures for a report.
 *
 *   npm run bench                         everything (planning needs Ollama; skipped if it is down)
 *   npm run bench -- --quick              smaller workloads, about a third of the time
 *   npm run bench -- --no-model           replication and commit figures only
 *   npm run bench -- --models a,b         compare models on the planning workload (must be installed)
 *   npm run bench -- --no-libp2p          skip the real-network part (in-memory network only)
 *
 * Runs on throwaway nodes with temporary databases; no running node or its data is touched.
 * Writes bench-results/bench-<time>.json and .csv next to the table it prints.
 *
 * What is measured, and how:
 *   commit       validate + commit + log + publish for one write on a disk database (WAL)
 *   replication  origin commit time to applied on the peer (same machine, so one clock)
 *   catch-up     a node cut off with the fault switch, K writes elsewhere, time from reconnect
 *                until its clock matches
 *   hold-back    envelopes delivered in random order to one replica; all must apply, no conflicts
 *   planning     twelve requests against the sample café data: time, valid plan or not, whether
 *                it does what was asked, correction rounds
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { createMeshNode } from '../src/node.js';
import { loadConfig, PROJECT_ROOT } from '../src/config.js';
import { openDatabase } from '../src/db/database.js';
import { resolveIntent } from '../src/db/resolver.js';
import { Replicator } from '../src/mesh/replication.js';
import { MemoryNetwork, MemoryTransport } from '../src/p2p/transport.js';
import { ActivityLog } from '../src/agents/activity.js';
import { OllamaClient } from '../src/agents/ollama.js';
import { Planner } from '../src/agents/planner.js';
import { planSampleData } from '../src/demo/sample-data.js';
import { silentLogger } from '../src/logger.js';

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const option = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : null;
};
const quick = flag('--quick');
const N = quick
  ? { commit: 300, steady: 60, burst: 300, catchUp: [10, 100], holdback: 500 }
  : { commit: 1000, steady: 200, burst: 1000, catchUp: [10, 100, 1000], holdback: 2000 };

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (check, timeout, what) => {
  const started = performance.now();
  while (performance.now() - started < timeout) {
    if (await check()) return performance.now() - started;
    await wait(2);
  }
  throw new Error(`Timed out waiting for ${what}`);
};
const stats = (values) => {
  const s = [...values].sort((a, b) => a - b);
  const at = (q) => s[Math.min(s.length - 1, Math.floor(q * s.length))];
  return { n: s.length, median: at(0.5), p95: at(0.95), max: s.at(-1), mean: s.reduce((a, b) => a + b, 0) / (s.length || 1) };
};
const round = (n, d = 2) => (n === null || n === undefined || Number.isNaN(n) ? null : Math.round(n * 10 ** d) / 10 ** d);
const freePort = () =>
  new Promise((resolve) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });

const results = []; // { section, metric, value, unit, n, detail }
const record = (section, metric, value, unit, n = null, detail = '') => {
  results.push({ section, metric, value: round(value), unit, n, detail });
  console.log(`  ${metric.padEnd(46)} ${String(round(value)).padStart(10)} ${unit.padEnd(9)} ${n !== null ? `n=${n}` : ''} ${detail}`);
};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentic-mesh-bench-'));
const env = (id, extra = {}) =>
  loadConfig(
    {
      NODE_ID: id,
      NODE_ROLE: 'peer',
      MESH_SECRET: 'bench-secret-not-used-elsewhere',
      MESH_API_KEY: '',
      EXECUTOR_NODE_ID: '',
      PUBLIC_API_URL: '',
      DATA_DIR: path.join(tmp, `${id}-${Math.random().toString(36).slice(2, 7)}`),
      OLLAMA_HEALTH_INTERVAL_MS: '600000',
      OLLAMA_HOST: 'http://127.0.0.1:9',
      AGENT_DIALOGUE: 'false',
      VALIDATOR_AUDIT_INTERVAL_MS: '0',
      ...extra,
    },
    { readEnvFiles: false },
  );
const noModel = { model: 'none', host: 'none', chatJson: async () => { throw new Error('no model in this part'); }, listModels: async () => ({ available: false, models: [], error: 'off' }), version: async () => null };

const item = (i, prefix) => ({ op: 'INSERT', table: 'items', data: { name: `Bench item ${prefix}${i}`, sku: `${prefix}-${String(i).padStart(6, '0')}`, price: 1 + (i % 50), category: 'Bench' } });
const count = (node, sql) => node.db.prepare(sql).get().n;
const caughtUp = (a, b) => (b.replicator.getClock()[a.config.nodeId] ?? 0) >= (a.replicator.getClock()[a.config.nodeId] ?? 0);

async function pair(kind) {
  let a;
  let b;
  if (kind === 'memory') {
    const network = new MemoryNetwork();
    a = createMeshNode(env('alpha'), { transport: new MemoryTransport(network, 'peer-alpha'), modelClient: noModel, logger: silentLogger });
    b = createMeshNode(env('bravo'), { transport: new MemoryTransport(network, 'peer-bravo'), modelClient: noModel, logger: silentLogger });
  } else {
    const [pa, pb] = [await freePort(), await freePort()];
    const p2p = (port, other) => ({ P2P_HOST: '127.0.0.1', P2P_PORT: String(port), MDNS_ENABLED: 'false', PEERS: `127.0.0.1:${other}` });
    a = createMeshNode(env('alpha', p2p(pa, pb)), { modelClient: noModel, logger: silentLogger });
    b = createMeshNode(env('bravo', p2p(pb, pa)), { modelClient: noModel, logger: silentLogger });
  }
  await a.start();
  await b.start();
  await until(() => a.presence.online().length === 1 && b.presence.online().length === 1, 30_000, 'the two nodes to see each other');
  a.submitMutations([{ op: 'INSERT', table: 'categories', data: { name: 'Bench' } }]);
  await until(() => count(b, 'SELECT COUNT(*) AS n FROM categories') === 1, 15_000, 'the first write to replicate');
  if (kind !== 'memory') await wait(1500); // let the GossipSub mesh settle before timing
  return { a, b, stop: () => Promise.all([a.stop().catch(() => {}), b.stop().catch(() => {})]) };
}

async function replicationSection(kind, label) {
  console.log(`\nReplication, two nodes, ${label}`);
  const { a, b, stop } = await pair(kind);
  const section = `replication (${label})`;
  try {
    if (kind !== 'memory') {
      // Commit cost on a disk database, measured on the sending node.
      const times = [];
      for (let i = 0; i < N.commit; i++) {
        const t = performance.now();
        a.submitMutations([item(i, 'CMT')]);
        times.push(performance.now() - t);
        if (i % 50 === 49) await wait(0); // let the event loop publish
      }
      const s = stats(times);
      const total = times.reduce((x, y) => x + y, 0);
      record('commit (disk database)', 'validate + commit + publish, one write: median', s.median, 'ms', s.n);
      record('commit (disk database)', 'validate + commit + publish, one write: p95', s.p95, 'ms', s.n);
      record('commit (disk database)', 'writes per second, one at a time', (s.n / total) * 1000, 'writes/s', s.n);
      await until(() => caughtUp(a, b), 60_000, 'the commit workload to replicate');
      const t = performance.now();
      const batch = Array.from({ length: 50 }, (_, i) => item(i, 'BAT'));
      a.submitMutations(batch);
      record('commit (disk database)', 'one batch of 50 writes (one transaction)', performance.now() - t, 'ms', 50);
      await until(() => caughtUp(a, b), 60_000, 'the batch to replicate');
    }

    // Steady: one write every 15 ms; delay is the receiver's "applied" time minus the origin time.
    const before = count(b, 'SELECT COALESCE(MAX(id), 0) AS n FROM replication_metrics');
    for (let i = 0; i < N.steady; i++) {
      a.submitMutations([item(i, 'STD')]);
      await wait(15);
    }
    await until(() => caughtUp(a, b), 60_000, 'the steady workload to replicate');
    const delays = b.db.prepare("SELECT latency_ms FROM replication_metrics WHERE id > ? AND outcome = 'applied'").all(before).map((r) => r.latency_ms);
    const d = stats(delays);
    record(section, 'replication delay, steady writes: median', d.median, 'ms', d.n, 'timestamps have 1 ms resolution');
    record(section, 'replication delay, steady writes: p95', d.p95, 'ms', d.n);
    record(section, 'replication delay, steady writes: max', d.max, 'ms', d.n);

    // Burst: N writes as fast as the sender can commit; time until the peer has all of them.
    const started = performance.now();
    for (let i = 0; i < N.burst; i += 50) {
      a.submitMutations(Array.from({ length: Math.min(50, N.burst - i) }, (_, k) => item(i + k, 'BST')));
      await wait(0);
    }
    const committed = performance.now() - started;
    await until(() => caughtUp(a, b), 120_000, 'the burst to replicate');
    const total = performance.now() - started;
    record(section, 'burst: sender commits', (N.burst / committed) * 1000, 'writes/s', N.burst);
    record(section, 'burst: applied on the peer, end to end', (N.burst / total) * 1000, 'writes/s', N.burst, `${round(total)} ms in all`);

    // Catch-up: B is cut off, A writes K, B reconnects.
    for (const k of N.catchUp) {
      b.faults.isolate(120, { actor: 'bench' });
      await wait(50);
      for (let i = 0; i < k; i += 50) a.submitMutations(Array.from({ length: Math.min(50, k - i) }, (_, j) => item(i + j, `C${k}`)));
      await wait(100);
      const behind = (a.replicator.getClock().alpha ?? 0) - (b.replicator.getClock().alpha ?? 0);
      const t = performance.now();
      b.faults.heal({ actor: 'bench' });
      await until(() => caughtUp(a, b), 180_000, `catch-up of ${k} writes`);
      record(section, `catch-up after a partition, ${k} writes behind`, performance.now() - t, 'ms', behind);
    }
    const conflicts = count(b, 'SELECT COUNT(*) AS n FROM mesh_conflicts');
    const same = count(a, 'SELECT COUNT(*) AS n FROM items') === count(b, 'SELECT COUNT(*) AS n FROM items');
    record(section, 'conflicts on the peer after all of the above', conflicts, 'count', null, same ? 'both nodes hold the same number of items' : 'ITEM COUNTS DIFFER');
  } finally {
    await stop();
  }
}

function holdbackSection() {
  console.log('\nCausal delivery, one replica, envelopes in random order');
  const origin = { db: openDatabase(':memory:') };
  origin.replicator = new Replicator({ db: origin.db, nodeId: 'origin' });
  const commit = (intent) => origin.replicator.commitLocal(resolveIntent(origin.db, intent).map((r) => r.op));
  const envelopes = [...commit({ op: 'INSERT', table: 'categories', data: { name: 'Bench' } })];
  for (let i = 0; i < N.holdback; i++) envelopes.push(...commit(item(i, 'HLD')));

  // Deterministic shuffle so runs are comparable.
  let seed = 2026;
  const rand = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);
  const shuffled = [...envelopes];
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  const db = openDatabase(':memory:');
  const replica = new Replicator({ db, nodeId: 'replica' });
  let maxHeld = 0;
  const t = performance.now();
  for (const e of shuffled) {
    replica.processEnvelope(structuredClone(e));
    if (replica.holdback.size > maxHeld) maxHeld = replica.holdback.size;
  }
  const ms = performance.now() - t;
  const applied = db.prepare("SELECT COUNT(*) AS n FROM mesh_log WHERE status = 'applied'").get().n;
  const conflicts = db.prepare('SELECT COUNT(*) AS n FROM mesh_conflicts').get().n;
  const section = 'causal delivery';
  record(section, 'envelopes applied out of those sent', applied, 'count', envelopes.length, applied === envelopes.length ? 'all applied' : 'SOME MISSING');
  record(section, 'conflicts or foreign-key failures', conflicts, 'count');
  record(section, 'largest hold-back queue', maxHeld, 'envelopes');
  record(section, 'left in the queue at the end', replica.holdback.size, 'envelopes');
  record(section, 'apply rate with random order', (envelopes.length / ms) * 1000, 'writes/s', envelopes.length);
  // Deliver every envelope a second time: nothing may change (idempotence).
  for (const e of shuffled) replica.processEnvelope(structuredClone(e));
  record(section, 'rows changed by delivering everything twice', db.prepare("SELECT COUNT(*) AS n FROM mesh_log").get().n - envelopes.length, 'count');
}

// ---------------------------------------------------------------- planning

const ops = (plan) => plan.steps.map((s) => s.op);
const moves = (plan, reason) => ops(plan).filter((o) => o.table === 'stock_movements' && o.data.reason === reason);
const REQUESTS = [
  { prompt: 'We sold 3 Butter Croissant', template: true, check: (p) => moves(p, 'sale').length === 1 && moves(p, 'sale')[0].data.change === -3 },
  { prompt: 'Restock 24 Oat Drink 1L', template: true, check: (p) => moves(p, 'delivery').length === 1 && moves(p, 'delivery')[0].data.change === 24 },
  { prompt: 'Set the reorder level of Rolled Oats 1kg to 8', template: true, check: (p) => ops(p).length === 1 && ops(p)[0].data.reorder_level === 8 },
  { prompt: 'Set the price of Flapjack to 2.40', template: true, check: (p) => ops(p).length === 1 && ops(p)[0].data.price === 2.4 },
  { prompt: 'Add a Frozen category with Vanilla Ice Cream (SKU FRZ-01) at 4.50, 20 in stock', check: (p) => ops(p).some((o) => o.table === 'categories' && o.op === 'INSERT') && ops(p).some((o) => o.table === 'items' && o.op === 'INSERT' && o.data.sku === 'FRZ-01' && o.data.price === 4.5 && o.data.stock === 20) },
  { prompt: 'Make all Bakery items 10% more expensive', check: (p) => ops(p).filter((o) => o.table === 'items' && o.op === 'UPDATE' && o.data.price !== undefined).length === 6 && ops(p).length === 6 },
  { prompt: 'We sold 4 Sourdough Loaf and 12 Butter Croissant today', check: (p) => moves(p, 'sale').length === 2 && moves(p, 'sale').map((m) => m.data.change).sort((a, b) => a - b).join() === '-12,-4' && moves(p, 'delivery').length === 0 },
  { prompt: '24 Orange Juice 1L arrived and 3 Hass Avocado went bad', check: (p) => moves(p, 'delivery').length === 1 && moves(p, 'delivery')[0].data.change === 24 && moves(p, 'waste').length === 1 && moves(p, 'waste')[0].data.change === -3 },
  { prompt: 'Rename Flapjack to Oat Flapjack', check: (p) => ops(p).length === 1 && ops(p)[0].op === 'UPDATE' && ops(p)[0].data.name === 'Oat Flapjack' },
  { prompt: 'Delete the item Smooth Peanut Butter', check: (p) => ops(p).length === 1 && ops(p)[0].op === 'DELETE' && ops(p)[0].table === 'items' },
  { prompt: 'Add supplier Northfield Dairy with email orders@northfield.example and link it to Whole Milk 1L', check: (p) => ops(p).some((o) => o.table === 'suppliers' && o.op === 'INSERT') && ops(p).some((o) => o.table === 'item_suppliers' && o.op === 'INSERT') && ops(p).length === 2 },
  { prompt: 'How many items are in each category?', check: (p) => ops(p).length === 0 },
];

function sampleDatabase() {
  const db = openDatabase(':memory:');
  const replicator = new Replicator({ db, nodeId: 'bench-planner' });
  const plan = planSampleData({ categories: [], suppliers: [], skus: [], itemNames: [] }, { now: new Date(), seed: 2026 });
  for (const stage of plan.stages) for (const intent of stage.operations) replicator.commitLocal(resolveIntent(db, intent).map((r) => r.op));
  return db;
}

async function planningSection() {
  const config = loadConfig({}, { readEnvFiles: true });
  const probe = new OllamaClient({ ...config.ollama });
  const list = await probe.listModels();
  const db = sampleDatabase();
  const activity = new ActivityLog({ db, nodeId: 'bench-planner', role: 'planner' });
  const eventsFor = (taskId, type) => db.prepare('SELECT COUNT(*) AS n FROM agent_events WHERE task_id = ? AND type = ?').get(taskId, type).n;
  const rows = [];

  console.log('\nPlanning with templates (no model call)');
  const templatePlanner = new Planner({ db, client: noModel, activity, maxSteps: config.workflow.maxPlanSteps });
  const templateTimes = [];
  for (const r of REQUESTS.filter((x) => x.template)) {
    const t = performance.now();
    const plan = await templatePlanner.plan(r.prompt, { taskId: `tpl-${rows.length}` });
    const ms = performance.now() - t;
    templateTimes.push(ms);
    rows.push({ model: 'template', prompt: r.prompt, ms: round(ms), valid: true, asAsked: r.check(plan), repairs: 0, notes: 0, error: '' });
  }
  record('planning (templates)', 'plan from a template: median', stats(templateTimes).median, 'ms', templateTimes.length, `${rows.filter((x) => x.asAsked).length} of ${rows.length} do what was asked`);

  if (flag('--no-model')) return rows;
  if (!list.available) {
    console.log(`\nPlanning with a model: skipped, Ollama is not reachable at ${config.ollama.host} (${list.error}).`);
    return rows;
  }
  const wanted = (option('--models') ?? config.ollama.model).split(',').map((s) => s.trim()).filter(Boolean);
  for (const model of wanted) {
    const installed = list.models.some((m) => m.name === model || m.name === `${model}:latest`);
    if (!installed) {
      console.log(`\nPlanning with ${model}: skipped, the model is not installed (ollama pull ${model}).`);
      continue;
    }
    console.log(`\nPlanning with ${model} (templates off, so every request goes to the model)`);
    const client = new OllamaClient({ ...config.ollama, model });
    const planner = new Planner({ db, client, activity, maxSteps: config.workflow.maxPlanSteps });
    const warm = performance.now();
    await planner.plan('How many suppliers are there?', { skipTemplates: true, taskId: `warm-${model}` }).catch(() => {});
    record(`planning (${model})`, 'first call, includes loading the model', performance.now() - warm, 'ms');
    const mine = [];
    for (const [i, r] of REQUESTS.entries()) {
      const taskId = `${model}-${i}`;
      const t = performance.now();
      const row = { model, prompt: r.prompt, ms: null, valid: false, asAsked: false, repairs: 0, notes: 0, error: '' };
      try {
        const plan = await planner.plan(r.prompt, { skipTemplates: true, taskId });
        row.valid = true;
        row.asAsked = Boolean(r.check(plan));
      } catch (error) {
        row.error = error.message.slice(0, 160);
      }
      row.ms = round(performance.now() - t);
      row.repairs = eventsFor(taskId, 'PLAN_REPAIR');
      row.notes = db.prepare("SELECT COUNT(*) AS n FROM agent_events WHERE task_id = ? AND type = 'AGENT_CHAT_MESSAGE' AND json_extract(data, '$.level') = 'warn'").get(taskId).n;
      mine.push(row);
      console.log(`    ${row.asAsked ? 'as asked ' : row.valid ? 'valid    ' : 'no plan  '} ${String((row.ms / 1000).toFixed(1)).padStart(6)} s  ${r.prompt}${row.repairs ? `  [${row.repairs} correction round]` : ''}${row.notes ? `  [${row.notes} clean-up note(s)]` : ''}${row.error ? `\n              ${row.error}` : ''}`);
    }
    rows.push(...mine);
    const section = `planning (${model})`;
    const t = stats(mine.map((x) => x.ms));
    record(section, 'requests that got a valid plan', mine.filter((x) => x.valid).length, 'count', mine.length);
    record(section, 'plans that do exactly what was asked', mine.filter((x) => x.asAsked).length, 'count', mine.length, 'checked by a fixed rule per request');
    record(section, 'planning time: median', t.median, 'ms', t.n);
    record(section, 'planning time: p95', t.p95, 'ms', t.n);
    record(section, 'requests that needed a correction round', mine.filter((x) => x.repairs > 0).length, 'count', mine.length);
    record(section, 'requests the clean-up rules adjusted', mine.filter((x) => x.notes > 0).length, 'count', mine.length);
  }
  return rows;
}

// ---------------------------------------------------------------- run

console.log(`Agentic Mesh benchmark${quick ? ' (quick)' : ''} on ${os.cpus()[0]?.model ?? 'unknown CPU'}, ${os.platform()} ${os.arch()}, Node ${process.version}`);
let planning = [];
let failed = null;
try {
  holdbackSection();
  await replicationSection('memory', 'in-memory network');
  if (!flag('--no-libp2p')) await replicationSection('libp2p', 'libp2p over TCP on this machine');
  planning = await planningSection();
} catch (error) {
  failed = error;
  console.error(`\nBenchmark stopped: ${error.message}`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const outDir = path.join(PROJECT_ROOT, 'bench-results');
fs.mkdirSync(outDir, { recursive: true });
const meta = { at: new Date().toISOString(), quick, cpu: os.cpus()[0]?.model ?? null, cores: os.cpus().length, platform: `${os.platform()} ${os.arch()}`, node: process.version, completed: !failed };
fs.writeFileSync(path.join(outDir, `bench-${stamp}.json`), JSON.stringify({ meta, results, planning }, null, 2));
const csv = (v) => (/[",\n]/.test(String(v ?? '')) ? `"${String(v).replace(/"/g, '""')}"` : String(v ?? ''));
fs.writeFileSync(
  path.join(outDir, `bench-${stamp}.csv`),
  [
    'section,metric,value,unit,n,detail',
    ...results.map((r) => [r.section, r.metric, r.value, r.unit, r.n, r.detail].map(csv).join(',')),
    '',
    'model,request,ms,valid_plan,as_asked,correction_rounds,cleanup_notes,error',
    ...planning.map((r) => [r.model, r.prompt, r.ms, r.valid, r.asAsked, r.repairs, r.notes, r.error].map(csv).join(',')),
  ].join('\n'),
);
console.log(`\nSaved bench-results/bench-${stamp}.json and .csv`);
process.exit(failed ? 1 : 0);
