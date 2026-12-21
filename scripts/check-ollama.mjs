#!/usr/bin/env node
/**
 * Manual model check (not part of `npm test`, which never needs Ollama).
 *
 *   npm run check:ollama
 *   npm run check:ollama -- --env nodes/planner.env      use that node's OLLAMA_* settings
 *   npm run check:ollama -- --quick                      reachability and install check only
 *
 * 1. Is Ollama reachable at OLLAMA_HOST?
 * 2. Is OLLAMA_MODEL installed?
 * 3. Does the model turn three sample requests into plans that pass validation?
 *    This runs the real planner against a throwaway in-memory database with sample rows,
 *    so nothing is written to any node's data.
 */
import { loadConfig } from '../src/config.js';
import { openDatabase } from '../src/db/database.js';
import { resolveIntent } from '../src/db/resolver.js';
import { Replicator } from '../src/mesh/replication.js';
import { ActivityLog } from '../src/agents/activity.js';
import { OllamaClient } from '../src/agents/ollama.js';
import { Planner } from '../src/agents/planner.js';

const quick = process.argv.includes('--quick');
const config = loadConfig();
const { host, model } = config.ollama;
let failures = 0;

const ok = (msg) => console.log(`  ok    ${msg}`);
const bad = (msg, fix) => {
  failures++;
  console.log(`  FAIL  ${msg}`);
  if (fix) console.log(`        fix: ${fix}`);
};

console.log(`Ollama check for ${model} at ${host}\n`);

const client = new OllamaClient({ ...config.ollama });
const version = await client.version();
const list = await client.listModels();
if (!list.available) {
  bad(`Ollama is not reachable: ${list.error}`, 'start the Ollama app (or run "ollama serve"), then check OLLAMA_HOST in .env');
  finish();
}
ok(`Ollama ${version ?? '(version unknown)'} is running`);

const installed = list.models.find((m) => m.name === model || m.name === `${model}:latest`);
if (!installed) {
  bad(`${model} is not installed (installed: ${list.models.map((m) => m.name).join(', ') || 'none'})`, `ollama pull ${model}`);
  finish();
}
ok(`${model} is installed (${[installed.parameterSize, installed.quantization].filter(Boolean).join(', ') || 'details unknown'})`);
if (quick) finish();

// Throwaway replica with a little SAMPLE data so the requests have something to refer to.
const db = openDatabase(':memory:');
const replicator = new Replicator({ db, nodeId: 'model-check' });
const seed = [
  { op: 'INSERT', table: 'categories', data: { name: 'Beverages' } },
  { op: 'INSERT', table: 'items', data: { name: 'Green Tea', sku: 'TEA-01', price: 4.5, stock: 10, category: 'Beverages' } },
  { op: 'INSERT', table: 'items', data: { name: 'Black Coffee', sku: 'COF-01', price: 3.2, stock: 25, category: 'Beverages' } },
];
for (const intent of seed) replicator.commitLocal(resolveIntent(db, intent).map((r) => r.op));
const activity = new ActivityLog({ db, nodeId: 'model-check', role: 'planner' });
const planner = new Planner({ db, client, activity, maxSteps: config.workflow.maxPlanSteps });

const CASES = [
  {
    prompt: 'Add a Snacks category with Salted Almonds (SKU NUT-01) at 6.25, 40 in stock',
    expect: (p) =>
      p.steps.filter((s) => !s.paired).length === 2 &&
      p.steps.some((s) => s.op.table === 'categories' && s.op.op === 'INSERT' && s.op.data.name === 'Snacks') &&
      p.steps.some((s) => s.op.table === 'items' && s.op.op === 'INSERT' && s.op.data.sku === 'NUT-01' && s.op.data.price === 6.25 && s.op.data.stock === 40),
  },
  { prompt: 'Make all beverages 10% more expensive and rename Black Coffee to House Coffee', expect: (p) => p.steps.length === 3 },
  { prompt: 'How many items are in the Beverages category?', expect: (p) => p.steps.length === 0 },
];

console.log('\nPlanning three sample requests (first call may be slow while the model loads)…');
const latencies = [];
for (const c of CASES) {
  const started = performance.now();
  try {
    // The template cache would answer some requests without the model; this check is about the model.
    const plan = await planner.plan(c.prompt, { skipTemplates: true });
    const ms = Math.round(performance.now() - started);
    latencies.push(ms);
    const steps = plan.steps.map((s) => s.description).join('; ') || 'no data changes';
    if (c.expect(plan)) ok(`${(ms / 1000).toFixed(1)} s  "${c.prompt}"\n        -> ${steps}`);
    else bad(`${(ms / 1000).toFixed(1)} s  "${c.prompt}"\n        -> unexpected plan: ${steps}`, 'a valid plan with a different shape; review it, or try a larger model');
  } catch (error) {
    bad(`"${c.prompt}": ${error.message}`, error.code === 'MODEL_TIMEOUT' ? 'raise OLLAMA_TIMEOUT_MS or use a smaller model' : null);
  }
}
const calls = db.prepare("SELECT COUNT(*) AS n FROM agent_events WHERE type = 'MODEL_CALL'").get().n;
const repairs = db.prepare("SELECT COUNT(*) AS n FROM agent_events WHERE type = 'PLAN_REPAIR'").get().n;
console.log(`\n${calls} model call(s), ${repairs} repair round(s); planning times ${latencies.map((ms) => `${(ms / 1000).toFixed(1)} s`).join(', ') || 'n/a'}`);
db.close();
finish();

function finish() {
  console.log(failures ? `\n${failures} problem(s) found.` : '\nThe model is ready for the planner.');
  process.exit(failures ? 1 : 0);
}
