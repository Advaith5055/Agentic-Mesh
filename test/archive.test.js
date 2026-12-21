import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeNode, mockClient, testConfig } from './helpers.js';
import { startServer } from '../src/server.js';
import { openDatabase } from '../src/db/database.js';
import { MemoryNetwork, MemoryTransport } from '../src/p2p/transport.js';
import { silentLogger } from '../src/logger.js';
import { archiveOlderThan, readArchive, storageSummary, ArchiveError } from '../src/db/archive.js';

const DAY = 86_400_000;
const now = new Date('2026-12-19T12:00:00Z');
const ago = (days) => new Date(now.getTime() - days * DAY).toISOString();
const count = (db, table) => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;

function fill(db) {
  const event = db.prepare("INSERT INTO agent_events (id, ts, node_id, role, type, task_id, message, received_at) VALUES (?, ?, 'alpha', 'peer', 'PEER', ?, ?, ?)");
  db.prepare("INSERT INTO tasks (id, origin_node, prompt, status, created_at, updated_at) VALUES ('open-task', 'alpha', 'still waiting', 'AWAITING_APPROVAL', ?, ?)").run(ago(60), ago(60));
  event.run('e-old-1', ago(45), null, 'old event', ago(45));
  event.run('e-old-2', ago(40), 'open-task', 'old event of a request that is still open', ago(40));
  event.run('e-new', ago(2), null, 'recent event', ago(2));
  const metric = db.prepare("INSERT INTO replication_metrics (ts, tx_id, from_node, outcome, latency_ms) VALUES (?, ?, 'bravo', 'applied', 3)");
  metric.run(ago(90), 'tx-1');
  metric.run(ago(31), 'tx-2');
  metric.run(ago(1), 'tx-3');
  db.prepare("INSERT INTO model_calls (ts, model, purpose, attempt, ok, latency_ms) VALUES (?, 'mock', 'plan', 1, 1, 900)").run(ago(33));
}

test('archiving moves old diagnostic rows into gzip files and leaves the ledger and audit trail alone', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-archive-'));
  try {
    const node = makeNode();
    const { db } = node;
    node.replicator.commitLocal([{ op: 'INSERT', table: 'categories', data: { id: '11111111-1111-4111-8111-111111111111', name: 'Kept', created_at: ago(400) } }]);
    node.audit.append({ actor: 'tester', action: 'SOMETHING_OLD' });
    fill(db);
    const before = { ledger: count(db, 'mesh_log'), audit: count(db, 'audit_events') };

    const preview = archiveOlderThan(db, { days: 30, dir, now, dryRun: true });
    assert.deepEqual(preview.tables.map((t) => [t.table, t.rows]), [['agent_events', 1], ['replication_metrics', 2], ['model_calls', 1]]);
    assert.equal(count(db, 'replication_metrics'), 3, 'a dry run deletes nothing');
    assert.equal(fs.readdirSync(dir).length, 0);

    const result = archiveOlderThan(db, { days: 30, dir, now });
    assert.equal(result.rows, 4);
    assert.equal(result.cutoff, ago(30));
    assert.deepEqual([count(db, 'agent_events'), count(db, 'replication_metrics'), count(db, 'model_calls')], [2, 1, 0]);
    assert.ok(db.prepare("SELECT 1 FROM agent_events WHERE id = 'e-old-2'").get(), 'activity of a request still in progress stays');
    assert.deepEqual({ ledger: count(db, 'mesh_log'), audit: count(db, 'audit_events') }, before, 'never archived');
    assert.equal(node.audit.verify().ok, true, 'the audit chain is intact');

    const files = fs.readdirSync(dir).sort();
    assert.equal(files.length, 3);
    assert.ok(files.every((f) => f.endsWith('.jsonl.gz')));
    const metrics = readArchive(path.join(dir, files.find((f) => f.startsWith('replication_metrics-'))));
    assert.deepEqual(metrics.map((m) => m.tx_id), ['tx-1', 'tx-2'], 'the file holds exactly the rows that were removed');

    const summary = storageSummary(db, { dir, afterDays: 30 });
    assert.equal(summary.archive.files.length, 3);
    assert.deepEqual(summary.logs.filter((l) => !l.archivable).map((l) => l.table), ['mesh_log', 'audit_events']);
    assert.ok(summary.database_bytes > 0);

    assert.equal(archiveOlderThan(db, { days: 30, dir, now }).rows, 0, 'a second run finds nothing');
    assert.throws(() => archiveOlderThan(db, { days: 0, dir, now }), (e) => e instanceof ArchiveError && e.status === 400);
    assert.throws(() => archiveOlderThan(db, { days: 30, dir: null, now }), (e) => e.code === 'NO_ARCHIVE_DIR');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('REST: /api/storage reports the logs; archiving is audited; an in-memory node has nowhere to archive to', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-archive-node-'));
  const boot = (id, extra, db) => {
    const client = Object.assign(mockClient([]), { listModels: async () => ({ available: true, models: [{ name: 'mock-model' }], error: null }), version: async () => 'mock', host: 'mock://ollama' });
    const config = testConfig(id, 'peer', { API_PORT: '0', HOST: '127.0.0.1', SERVE_DASHBOARDS: 'false', ...extra });
    return startServer(config, { transport: new MemoryTransport(new MemoryNetwork(), `peer-${id}`), modelClient: client, logger: silentLogger, db: db ?? openDatabase(config.dbFile) });
  };
  const onDisk = await boot('disk', { DATA_DIR: dataDir });
  const inMemory = await boot('memory', {}, openDatabase(':memory:'));
  const call = async (running, method, route, body) => {
    const res = await fetch(`http://127.0.0.1:${running.port}${route}`, { method, headers: { 'content-type': 'application/json', 'x-operator': 'archive-test' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  try {
    const old = new Date(Date.now() - 10 * DAY).toISOString();
    onDisk.node.db.prepare("INSERT INTO replication_metrics (ts, tx_id, from_node, outcome, latency_ms) VALUES (?, 'tx-old', 'bravo', 'applied', 2)").run(old);

    const storage = await call(onDisk, 'GET', '/api/storage');
    assert.equal(storage.status, 200);
    assert.equal(storage.body.logs.find((l) => l.table === 'replication_metrics').rows, 1);
    assert.equal(storage.body.after_days, 0, 'automatic archiving is off unless ARCHIVE_AFTER_DAYS is set');

    const done = await call(onDisk, 'POST', '/api/storage/archive', { days: 7 });
    assert.equal(done.status, 200);
    assert.equal(done.body.rows, 1);
    assert.equal(done.body.storage.archive.files.length, 1);
    assert.ok(fs.existsSync(path.join(dataDir, 'archive', done.body.storage.archive.files[0].name)));
    const audited = onDisk.node.db.prepare("SELECT actor, details FROM audit_events WHERE action = 'LOGS_ARCHIVED'").get();
    assert.equal(audited.actor, 'archive-test');
    assert.equal(JSON.parse(audited.details).tables[0].rows, 1);

    assert.equal((await call(onDisk, 'POST', '/api/storage/archive', { days: 'soon' })).status, 400);
    const nowhere = await call(inMemory, 'POST', '/api/storage/archive', { days: 7 });
    assert.equal(nowhere.status, 409);
    assert.equal(nowhere.body.error.code, 'NO_ARCHIVE_DIR');
  } finally {
    await onDisk.stop();
    await inMemory.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
