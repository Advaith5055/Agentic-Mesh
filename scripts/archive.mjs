#!/usr/bin/env node
/**
 * Moves old diagnostic logs of RUNNING nodes into archive files (DATA_DIR/archive/*.jsonl.gz).
 *
 *   npm run archive -- --days 30                      both nodes of "npm run mesh"
 *   npm run archive -- --days 30 --dry-run            count what would move, change nothing
 *   npm run archive -- --days 7 --url http://192.168.1.21:3002
 *   npm run archive                                   only show how large the logs are
 *
 * Archived: the activity feed, replication timings and model call records older than --days.
 * Never archived: the replication ledger (nodes catch up from it and row history is rebuilt from
 * it) and the audit trail (a hash chain). To archive automatically, set ARCHIVE_AFTER_DAYS in .env.
 */
import { sessionHeaders } from './lib/session.mjs';
const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const urls = (arg('url', '') || 'http://localhost:3001,http://localhost:3002').split(',').map((u) => u.trim().replace(/\/$/, '')).filter(Boolean);
const days = arg('days', null);
const dryRun = args.includes('--dry-run');
const apiKey = process.env.MESH_API_KEY || '';
const size = (bytes) => (bytes >= 1_048_576 ? `${(bytes / 1_048_576).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`);

async function call(base, method, path, body) {
  const headers = { accept: 'application/json', 'x-operator': 'Archive script' };
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (apiKey) headers['x-api-key'] = apiKey;
  Object.assign(headers, await sessionHeaders(base));
  let res;
  try {
    res = await fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(120_000) });
  } catch (error) {
    throw new Error(`Cannot reach ${base} (${error.cause?.code ?? error.message}). Is the node running?`);
  }
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`${method} ${path} -> HTTP ${res.status}: ${data?.error?.message ?? 'no details'}`);
  return data;
}

function show(storage) {
  console.log(`  database ${size(storage.database_bytes)}; archive ${storage.archive.files.length} file(s), ${size(storage.archive.bytes)}`);
  for (const log of storage.logs) {
    const span = log.rows ? `oldest ${log.oldest.slice(0, 10)}` : 'empty';
    console.log(`    ${log.label.padEnd(20)} ${String(log.rows).padStart(8)} rows  ${span}${log.archivable ? '' : '  (kept in full)'}`);
  }
}

let failed = false;
for (const url of urls) {
  try {
    const status = await call(url, 'GET', '/api/status');
    console.log(`${status.name ?? status.node_id} (${status.role}) at ${url}`);
    if (days === null) {
      show(await call(url, 'GET', '/api/storage'));
      continue;
    }
    const result = await call(url, 'POST', '/api/storage/archive', { days: Number(days), dryRun });
    for (const t of result.tables) {
      console.log(`  ${t.label.padEnd(20)} ${String(t.rows).padStart(8)} row(s) ${dryRun ? 'would move' : t.file ? `moved to ${t.file} (${size(t.bytes)})` : 'to move'}`);
    }
    show(result.storage);
  } catch (error) {
    failed = true;
    console.error(`  ${error.message}`);
  }
}
if (days === null) console.log('\nNothing was changed. Add --days N to archive rows older than N days.');
process.exit(failed ? 1 : 0);
