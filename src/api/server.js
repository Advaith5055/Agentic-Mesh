/**
 * REST API for the dashboards. Every workflow decision is made server-side; the dashboards only
 * display state and send operator actions. Roles come from the node's configuration only.
 */
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import { TABLES } from '../db/schema.js';
import { parseJson } from '../db/database.js';
import { quoteIdent } from '../db/sql.js';
import { fromLogRow } from '../mesh/replication.js';
import { inventoryAt, movementDays, rowHistory } from '../db/history.js';
import { PROJECT_ROOT } from '../config.js';
import { ScenarioRunner } from '../scenarios/runner.js';
import { createAuth } from './auth.js';

export function createApp(node, { logger }) {
  const { config } = node;
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '256kb' }));

  // CORS for the Vite dev servers (5173/5174) and any extra origins in CORS_ORIGINS.
  app.use((req, res, next) => {
    const origin = req.headers.origin;
    if (origin && (config.cors.includes(origin) || config.cors.includes('*'))) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Headers', 'content-type, x-api-key, x-operator, authorization');
      res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition, X-Rows');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    }
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
  });

  // Optional shared key for actions (MESH_API_KEY). Reads stay open for the dashboards.
  app.use('/api', (req, res, next) => {
    if (!config.apiKey || req.method === 'GET') return next();
    if (req.get('x-api-key') === config.apiKey) return next();
    res.status(401).json({ error: { code: 'API_KEY_REQUIRED', message: 'This node requires an API key for actions' } });
  });

  // Operator sign-in: on as soon as this node has an operator account. Then every call needs a
  // session (or another node's signed call), and the role decides what it may do.
  const auth = createAuth({ db: node.db, secret: config.mesh.secret, sessionHours: config.sessionHours });
  node.auth = auth;
  const OPEN = new Set(['/health', '/login', '/session']);
  app.use('/api', (req, res, next) => {
    if (OPEN.has(req.path) || !auth.required()) return next();
    const who = auth.authenticate(req.get('authorization'), { claimedName: String(req.get('x-operator') || '').slice(0, 60) });
    if (!who) return res.status(401).json({ error: { code: 'SIGN_IN_REQUIRED', message: 'Sign in to use this node' } });
    if (!auth.allows(who.role, req.method, `/api${req.path}`)) {
      node.audit.append({ actor: who.name, action: 'OPERATOR_REFUSED', details: { role: who.role, attempted: `${req.method} /api${req.path}` } });
      return res.status(403).json({ error: { code: 'NOT_ALLOWED', message: auth.refusal(who.role) } });
    }
    req.operator = who;
    next();
  });

  const actor = (req) => String(req.operator?.name || req.get('x-operator') || req.body?.actor || 'operator').slice(0, 60);
  const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
  const limit = (value, fallback, max) => Math.min(max, Math.max(1, Number.parseInt(value, 10) || fallback));

  app.get('/api/health', (req, res) => res.json({ ok: true, node_id: config.nodeId, role: config.role }));

  // What a dashboard needs before it can show anything: is sign-in on, and is this session good?
  app.get('/api/session', (req, res) => {
    const required = auth.required();
    const who = required ? auth.authenticate(req.get('authorization')) : null;
    res.json({
      required,
      operator: who && who.via === 'session' ? { name: who.name, role: who.role, expires_at: who.expires_at } : null,
      node: { node_id: config.nodeId, name: config.nodeName, role: config.role },
    });
  });
  app.post('/api/login', (req, res) => {
    if (!auth.required()) return res.status(409).json({ error: { code: 'SIGN_IN_OFF', message: 'This node has no operator accounts, so there is nothing to sign in to' } });
    const name = String(req.body?.name ?? '').trim().slice(0, 60);
    try {
      const session = auth.login(name, req.body?.password, { address: req.socket.remoteAddress ?? 'unknown' });
      node.audit.append({ actor: session.name, action: 'OPERATOR_SIGNED_IN', details: { role: session.role } });
      res.json(session);
    } catch (error) {
      if (error.code === 'BAD_CREDENTIALS') node.audit.append({ actor: 'unknown', action: 'SIGN_IN_FAILED', details: { name } });
      throw error;
    }
  });
  app.get('/api/status', (req, res) => res.json(node.status()));
  app.get('/api/peers', (req, res) => res.json({ peers: node.peersView() }));

  // ---------------------------------------------------------------- tasks

  app.get('/api/tasks', (req, res) => {
    res.json({ tasks: node.tasks.list({ status: req.query.status || null, limit: limit(req.query.limit, 200, 500) }), counts: node.tasks.counts() });
  });

  app.post('/api/tasks', (req, res) => {
    const result = node.submitTask(req.body?.prompt, { actor: actor(req) });
    res.status(result.routed ? 202 : 201).json(result.routed ? result : { task: result });
  });

  app.get('/api/tasks/:id', (req, res) => {
    const task = node.tasks.require(req.params.id);
    res.json({
      task,
      activity: node.activity.list({ taskId: task.id, limit: 200 }).reverse(),
      audit: node.audit.list({ taskId: task.id, limit: 100 }).reverse(),
    });
  });

  app.post('/api/tasks/:id/approve', (req, res) => res.json({ task: node.tasks.approve(req.params.id, { actor: actor(req), note: req.body?.note || null }) }));
  app.post('/api/tasks/:id/reject', (req, res) => res.json({ task: node.tasks.reject(req.params.id, { actor: actor(req), note: req.body?.note || null }) }));
  app.post('/api/tasks/:id/cancel', (req, res) => res.json({ task: node.tasks.cancel(req.params.id, { actor: actor(req) }) }));
  app.post('/api/tasks/:id/execute', (req, res) => res.json({ task: node.tasks.dispatchExecution(req.params.id) }));

  // ---------------------------------------------------------------- direct changes (fast path)

  app.post('/api/mutations', (req, res) => {
    const operations = req.body?.operations ?? req.body;
    const result = node.submitMutations(operations, { actor: actor(req) });
    res.status(result.routed ? 202 : 201).json(result);
  });

  // ---------------------------------------------------------------- data

  app.get('/api/data', (req, res) => {
    const tables = Object.entries(TABLES).map(([name, spec]) => ({
      name,
      label: spec.label,
      rows: node.db.prepare(`SELECT COUNT(*) AS n FROM ${quoteIdent(name)}`).get().n,
      columns: Object.keys(spec.columns),
    }));
    res.json({ tables });
  });

  app.get('/api/data/:table', (req, res) => {
    const { table } = req.params;
    if (!TABLES[table]) return res.status(404).json({ error: { code: 'UNKNOWN_TABLE', message: `No table ${table}` } });
    const max = limit(req.query.limit, 200, 1000);
    const search = String(req.query.search ?? '').trim();
    const queries = {
      categories: `SELECT c.*, (SELECT COUNT(*) FROM items i WHERE i.category_id = c.id) AS item_count FROM categories c
        ${search ? 'WHERE c.name LIKE @q' : ''} ORDER BY c.name LIMIT @max`,
      items: `SELECT i.*, c.name AS category_name, (i.stock <= i.reorder_level) AS low FROM items i JOIN categories c ON c.id = i.category_id
        ${search ? 'WHERE i.name LIKE @q OR i.sku LIKE @q OR c.name LIKE @q' : ''} ORDER BY i.name LIMIT @max`,
      suppliers: `SELECT s.*, (SELECT COUNT(*) FROM item_suppliers l WHERE l.supplier_id = s.id) AS item_count FROM suppliers s
        ${search ? 'WHERE s.name LIKE @q' : ''} ORDER BY s.name LIMIT @max`,
      item_suppliers: `SELECT l.*, i.name AS item_name, i.sku AS item_sku, s.name AS supplier_name FROM item_suppliers l
        JOIN items i ON i.id = l.item_id JOIN suppliers s ON s.id = l.supplier_id
        ${search ? 'WHERE i.name LIKE @q OR i.sku LIKE @q OR s.name LIKE @q' : ''} ORDER BY i.name LIMIT @max`,
      stock_movements: `SELECT m.*, i.name AS item_name, i.sku AS item_sku FROM stock_movements m JOIN items i ON i.id = m.item_id
        ${search ? 'WHERE i.name LIKE @q OR i.sku LIKE @q OR m.reason LIKE @q OR m.note LIKE @q' : ''} ORDER BY m.occurred_at DESC, m.created_at DESC LIMIT @max`,
      purchase_orders: `SELECT o.*, i.name AS item_name, i.sku AS item_sku, s.name AS supplier_name FROM purchase_orders o
        JOIN items i ON i.id = o.item_id LEFT JOIN suppliers s ON s.id = o.supplier_id
        ${search ? 'WHERE i.name LIKE @q OR i.sku LIKE @q OR s.name LIKE @q OR o.status LIKE @q' : ''} ORDER BY o.ordered_at DESC, o.id LIMIT @max`,
    };
    const rows = node.db.prepare(queries[table]).all({ q: `%${search}%`, max });
    const total = node.db.prepare(`SELECT COUNT(*) AS n FROM ${quoteIdent(table)}`).get().n;
    res.json({ table, total, rows });
  });

  // Every version of one row, rebuilt from the replication ledger.
  app.get('/api/data/:table/:id/history', (req, res) => {
    const names = Object.fromEntries(node.peersView().map((p) => [p.node_id, { name: p.name, role: p.role }]));
    res.json(rowHistory(node.db, req.params.table, req.params.id, { names }));
  });

  // Storage: how large the logs are, and moving old diagnostic rows to archive files.
  app.get('/api/storage', (_req, res) => res.json(node.storageView()));
  app.post('/api/storage/archive', (req, res) => {
    res.json(node.archiveLogs({ days: req.body?.days, dryRun: req.body?.dryRun === true, actor: actor(req) }));
  });

  // CSV: every application table can be downloaded; items can be uploaded. The upload is a JSON
  // body { csv, dryRun } so the dashboard can show the plan before anything is written.
  app.get('/api/export/:file', (req, res) => {
    const table = String(req.params.file).replace(/\.csv$/i, '');
    const out = node.exportCsv(table);
    if (!out) return res.status(404).json({ error: { code: 'UNKNOWN_TABLE', message: `No table ${table} to export` } });
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${table}-${new Date().toISOString().slice(0, 10)}.csv"`);
    res.setHeader('X-Rows', String(out.rows));
    res.send(out.csv);
  });
  app.post('/api/import/items', (req, res) => {
    const csv = req.body?.csv;
    if (typeof csv !== 'string' || !csv.trim()) return res.status(400).json({ error: { code: 'BAD_CSV', message: 'Send the file contents as "csv"' } });
    const dryRun = req.body?.dryRun !== false;
    const result = node.importItems(csv, { dryRun, actor: actor(req) });
    res.status(result.imported ? 201 : 200).json(result);
  });

  // Purchase orders: what is low once stock on order is counted, the open orders, and the
  // planner agent's draft. Receiving or cancelling an order is an ordinary change (/api/mutations).
  app.get('/api/reorders', (_req, res) => res.json(node.reorderView()));
  app.post('/api/reorders/draft', (_req, res) => {
    try {
      res.status(201).json({ task: node.draftReorder() });
    } catch (error) {
      if (error.taskId) return res.status(error.status ?? 409).json({ error: { code: error.code, message: error.message, taskId: error.taskId } });
      throw error;
    }
  });

  // Stock at a point in time (from the movement ledger), category totals and the week's movements.
  app.get('/api/inventory', (req, res) => {
    const snapshot = inventoryAt(node.db, req.query.at || null);
    res.json({ ...snapshot, days: movementDays(node.db, { days: 8, tzOffset: req.query.tzOffset, categoryId: req.query.category || null }) });
  });

  // ---------------------------------------------------------------- activity, audit

  app.get('/api/activity', (req, res) => {
    res.json({ events: node.activity.list({ taskId: req.query.taskId || null, limit: limit(req.query.limit, 200, 1000), before: req.query.before || null }) });
  });

  app.get('/api/audit', (req, res) => {
    res.json({ events: node.audit.list({ taskId: req.query.taskId || null, limit: limit(req.query.limit, 100, 1000) }), integrity: node.audit.verify() });
  });

  // ---------------------------------------------------------------- replication

  // Optional filters: table (a replicated table), op (INSERT, UPDATE or DELETE), status. Unknown
  // values are ignored rather than refused, so a stale link still shows the ledger.
  app.get('/api/ledger', (req, res) => {
    const where = [];
    const args = [];
    if (TABLES[req.query.table]) {
      where.push('table_name = ?');
      args.push(req.query.table);
    }
    if (['INSERT', 'UPDATE', 'DELETE'].includes(req.query.op)) {
      where.push('operation = ?');
      args.push(req.query.op);
    }
    if (['applied', 'rejected', 'superseded'].includes(req.query.status)) {
      where.push('status = ?');
      args.push(req.query.status);
    }
    const filter = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const rows = node.db.prepare(`SELECT * FROM mesh_log ${filter} ORDER BY seq DESC LIMIT ?`).all(...args, limit(req.query.limit, 100, 1000));
    const { n: total } = node.db.prepare(`SELECT COUNT(*) AS n FROM mesh_log ${filter}`).get(...args);
    res.json({ total, entries: rows.map((row) => ({ ...fromLogRow(row), seq: row.seq, status: row.status, applied_at: row.applied_at })) });
  });

  app.get('/api/replication', (req, res) => {
    const db = node.db;
    const outcomes = Object.fromEntries(db.prepare('SELECT outcome, COUNT(*) AS n FROM replication_metrics GROUP BY outcome').all().map((r) => [r.outcome, r.n]));
    const recent = db.prepare('SELECT latency_ms FROM replication_metrics WHERE outcome = ? AND latency_ms IS NOT NULL ORDER BY id DESC LIMIT 200').all('applied').map((r) => r.latency_ms).sort((a, b) => a - b);
    const pct = (p) => (recent.length ? recent[Math.min(recent.length - 1, Math.floor((p / 100) * recent.length))] : null);
    const byOrigin = db.prepare(`SELECT peer_id AS origin, COUNT(*) AS total, SUM(status = 'applied') AS applied, SUM(status = 'rejected') AS rejected,
      MAX(origin_seq) AS last_seq, MAX(applied_at) AS last_applied_at FROM mesh_log GROUP BY peer_id ORDER BY peer_id`).all();
    res.json({
      node_id: config.nodeId,
      clock: node.replicator.getClock(),
      holdback: node.replicator.holdbackSummary(),
      outcomes,
      latencyMs: {
        mean: recent.length ? Math.round((recent.reduce((a, b) => a + b, 0) / recent.length) * 100) / 100 : null,
        p50: pct(50),
        p95: pct(95),
        samples: recent.length,
        note: 'Origin timestamp to local apply; across machines this includes clock skew.',
      },
      byOrigin,
      conflicts: db.prepare('SELECT * FROM mesh_conflicts ORDER BY detected_at DESC LIMIT 100').all().map((c) => ({
        ...c,
        resolved: Boolean(c.resolved),
        row_data: parseJson(c.row_data),
        vector_clock: parseJson(c.vector_clock),
      })),
    });
  });

  app.post('/api/replication/sync', (req, res) => {
    node.requestSync({ wantTasks: true });
    res.json({ requested: true });
  });

  app.get('/api/conflicts/:id', (req, res) => res.json(node.conflictDetail(req.params.id)));

  // With a choice ("mine", "theirs", "both") the conflict is settled on every node; without one
  // it is only marked as looked at.
  app.post('/api/conflicts/:id/resolve', (req, res) => {
    if (req.body?.choice) {
      return res.json(node.resolveConflict(req.params.id, { choice: req.body.choice, rename: req.body.rename ?? null, actor: actor(req) }));
    }
    const note = String(req.body?.note ?? 'Reviewed; local row kept').slice(0, 300);
    const result = node.db.prepare('UPDATE mesh_conflicts SET resolved = 1, resolution = ? WHERE id = ? AND resolved = 0').run(note, req.params.id);
    if (!result.changes) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'No open conflict with that id' } });
    node.audit.append({ actor: actor(req), action: 'CONFLICT_RESOLVED', details: { conflict: req.params.id, note } });
    res.json({ resolved: true });
  });

  // ---------------------------------------------------------------- agents (communication layer)

  const requireComms = () => {
    if (!node.comms) {
      const error = new Error(`A ${config.role} node has no agent`);
      error.status = 409;
      error.code = 'NO_AGENT';
      throw error;
    }
    return node.comms;
  };

  app.get('/api/agents', (req, res) => {
    const peers = node.presence.list().filter((p) => p.agent).map((p) => ({ ...p.agent, node_status: p.status, node_name: p.name }));
    res.json({
      self: node.brain?.profile() ?? null,
      peers,
      states: node.comms ? [...node.comms.states.values()] : [],
      dialogue: Boolean(node.tasks.deliberate),
      memory: node.brain ? node.brain.memories(20) : [],
    });
  });
  app.get('/api/conversations', (req, res) => {
    res.json({ conversations: node.comms ? node.comms.list({ taskId: req.query.task || null, limit: limit(req.query.limit, 50, 200) }) : [] });
  });
  app.get('/api/conversations/:id', (req, res) => res.json(requireComms().conversation(req.params.id)));
  app.post('/api/conversations', (req, res) => {
    const conversation = requireComms().startDiscussion({ topic: req.body?.topic, withNode: req.body?.with || null, maxTurns: req.body?.maxTurns ?? null });
    node.audit.append({ actor: actor(req), action: 'DISCUSSION_STARTED', details: { conversation: conversation.id, topic: conversation.topic, with: conversation.responder } });
    res.status(202).json({ conversation });
  });
  app.post('/api/conversations/:id/stop', (req, res) => res.json({ conversation: requireComms().stop(req.params.id) }));

  // ---------------------------------------------------------------- demo scenarios and fault switch

  node.scenarios ??= new ScenarioRunner(node, { logger });
  app.get('/api/faults', (req, res) => res.json(node.faults.status()));
  app.post('/api/faults', (req, res) => {
    if (req.body?.heal) return res.json(node.faults.heal({ actor: actor(req) }));
    const seconds = Number(req.body?.isolate);
    if (!Number.isFinite(seconds) || seconds <= 0) {
      return res.status(400).json({ error: { code: 'BAD_REQUEST', message: 'Send { "isolate": seconds } (1 to 120) or { "heal": true }' } });
    }
    res.json(node.faults.isolate(seconds, { actor: actor(req) }));
  });
  app.get('/api/scenarios', (req, res) => res.json(node.scenarios.list()));
  app.get('/api/scenarios/runs/:id', (req, res) => res.json({ run: node.scenarios.get(req.params.id) }));
  app.post('/api/scenarios/:id/run', (req, res) =>
    res.status(202).json({ run: node.scenarios.start(req.params.id, { actor: actor(req), options: { model: req.body?.model === true } }) }),
  );

  // ---------------------------------------------------------------- model

  app.get('/api/model', (req, res) => res.json({ status: node.monitor.snapshot(), stats: node.monitor.stats() }));
  app.post('/api/model/check', wrap(async (req, res) => res.json({ status: await node.monitor.check() })));

  app.post('/api/validator/audit', wrap(async (req, res) => {
    if (!node.validator?.client) {
      return res.status(403).json({ error: { code: 'ROLE_FORBIDDEN', message: 'Schema review runs on validator or peer nodes' } });
    }
    res.json(await node.validator.auditSchema());
  }));

  // ---------------------------------------------------------------- dashboards (built files)

  if (config.serveDashboards) {
    for (const name of ['planner', 'executor']) {
      const dir = path.join(PROJECT_ROOT, 'dist', name);
      if (!fs.existsSync(dir)) continue;
      app.use(`/${name}`, express.static(dir));
      app.get(`/${name}/{*rest}`, (req, res) => res.sendFile(path.join(dir, 'index.html')));
    }
    app.get('/', (req, res) => {
      const preferred = config.role === 'executor' ? 'executor' : 'planner';
      if (fs.existsSync(path.join(PROJECT_ROOT, 'dist', preferred))) return res.redirect(`/${preferred}/`);
      res.type('text').send(`Agentic Mesh node ${config.nodeId} (${config.role}). API at /api/status. Build the dashboards with "npm run build" to serve them here.`);
    });
  }

  app.use('/api', (req, res) => res.status(404).json({ error: { code: 'NOT_FOUND', message: `No route ${req.method} ${req.path}` } }));

  // Errors -> JSON with the right status (403 role, 409 state, 401 approval, 422 validation ...)
  // eslint-disable-next-line no-unused-vars
  app.use((error, req, res, next) => {
    const status = error.status ?? (error.type === 'entity.parse.failed' ? 400 : 500);
    if (status >= 500) logger.error(`${req.method} ${req.path} failed:`, error);
    res.status(status).json({
      error: {
        code: error.code ?? (status === 400 ? 'BAD_REQUEST' : 'INTERNAL'),
        message: status >= 500 && !error.code ? 'Internal error; see the node log' : error.message,
        details: error.errors ?? undefined,
      },
    });
  });

  return app;
}
