#!/usr/bin/env node
/**
 * Loads the sample café and grocery data into a RUNNING mesh (start it first with `npm run mesh`).
 *
 *   npm run seed
 *   npm run seed -- --url http://192.168.1.21:3002     a different executor or peer node
 *   npm run seed -- --dry-run                          show what would be added, change nothing
 *
 * The data goes through the node's normal direct-change path (/api/mutations): every row is
 * resolved, validated, committed with a vector clock and replicated to the other nodes, exactly
 * like a change made in the dashboard. Rows that already exist (same name or SKU) are skipped,
 * so running it twice adds nothing. All names are invented; supplier emails use .example.
 */
import { sessionHeaders } from './lib/session.mjs';
import { planSampleData } from '../src/demo/sample-data.js';

const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const url = arg('url', 'http://localhost:3002').replace(/\/$/, '');
const dryRun = args.includes('--dry-run');
const seed = Number(arg('seed', 2026));
const apiKey = process.env.MESH_API_KEY || '';
const BATCH = 40; // the direct-change path accepts up to 50 operations per request

async function call(base, method, path, body) {
  const headers = { accept: 'application/json', 'x-operator': 'Seed script' };
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (apiKey) headers['x-api-key'] = apiKey;
  Object.assign(headers, await sessionHeaders(base));
  let res;
  try {
    res = await fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(30_000) });
  } catch (error) {
    throw new Error(`Cannot reach ${base} (${error.cause?.code ?? error.message}). Is the node running? Start the mesh with "npm run mesh".`);
  }
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const details = (data?.error?.details ?? []).slice(0, 3).map((e) => `\n    step ${e.step + 1}: ${e.message}`).join('');
    throw new Error(`${method} ${path} -> HTTP ${res.status}: ${data?.error?.message ?? 'no details'}${details}`);
  }
  return data;
}

const rowsOf = async (base, table) => (await call(base, 'GET', `/api/data/${table}?limit=1000`)).rows;

try {
  const status = await call(url, 'GET', '/api/status');
  if (!['executor', 'peer', 'router'].includes(status.role)) {
    throw new Error(`${url} is a ${status.role} node, which may not write data. Point --url at an executor or peer node (the executor is on port 3002 in "npm run mesh").`);
  }
  console.log(`Seeding through ${status.name ?? status.node_id} (${status.role}) at ${url}`);

  const [categories, suppliers, items] = await Promise.all(['categories', 'suppliers', 'items'].map((t) => rowsOf(url, t)));
  const plan = planSampleData(
    { categories: categories.map((r) => r.name), suppliers: suppliers.map((r) => r.name), itemNames: items.map((r) => r.name), skus: items.map((r) => r.sku) },
    { seed },
  );
  const { counts } = plan;
  console.log(`To add: ${counts.categories} categories, ${counts.suppliers} suppliers, ${counts.items} items and ${counts.movements} stock movements from a simulated week.`);
  if (!counts.categories && !counts.suppliers && !counts.items) {
    console.log('Nothing to add; the sample data is already there.');
    process.exit(0);
  }
  if (dryRun) {
    console.log('Dry run: nothing was written.');
    process.exit(0);
  }

  const started = performance.now();
  let committed = 0;
  for (const stage of plan.stages) {
    if (!stage.operations.length) continue;
    for (let i = 0; i < stage.operations.length; i += BATCH) {
      const batch = stage.operations.slice(i, i + BATCH);
      const result = await call(url, 'POST', '/api/mutations', { operations: batch });
      if (result.routed) throw new Error(`The node routed the change to ${result.target}; run the seed against that node instead.`);
      committed += result.applied;
    }
    console.log(`  ${stage.label.padEnd(16)} ${String(stage.operations.length).padStart(4)} added`);
  }
  console.log(`Committed ${committed} replicated operations in ${((performance.now() - started) / 1000).toFixed(1)} s.`);

  // Check the simulation and the node agree on every seeded item's stock.
  const after = await rowsOf(url, 'items');
  const wrong = after.filter((r) => plan.expectedStock[r.sku] !== undefined && plan.expectedStock[r.sku] !== r.stock);
  if (wrong.length) throw new Error(`Stock differs from the simulation for ${wrong.map((r) => r.sku).join(', ')}`);
  const low = after.filter((r) => r.low);
  console.log(`Stock matches the simulated week. ${low.length} item${low.length === 1 ? ' is' : 's are'} at or below the reorder level: ${low.map((r) => `${r.name} (${r.stock})`).join(', ') || 'none'}.`);

  // Wait for the other nodes to catch up.
  const { peers } = await call(url, 'GET', '/api/peers');
  const others = peers.filter((p) => !p.self && p.status === 'online' && p.api_url);
  const target = after.length;
  for (const peer of others) {
    const deadline = Date.now() + 60_000;
    let seen = -1;
    while (Date.now() < deadline) {
      seen = await rowsOf(peer.api_url, 'items').then((r) => r.length).catch(() => -1);
      if (seen === target) break;
      await new Promise((r) => setTimeout(r, 500));
    }
    console.log(seen === target ? `${peer.name ?? peer.node_id} has replicated all ${target} items.` : `${peer.name ?? peer.node_id} shows ${seen} of ${target} items so far; it will catch up through anti-entropy sync.`);
  }
} catch (error) {
  console.error(`Seed stopped: ${error.message}`);
  process.exit(1);
}
