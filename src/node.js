/**
 * Builds one mesh node: database, replication, workflow, agents, presence and transport, and
 * wires their events together. index.js adds the HTTP/WebSocket server; tests use this directly
 * with an in-memory transport.
 */
import os from 'node:os';
import { EventEmitter } from 'node:events';
import { openDatabase } from './db/database.js';
import { Replicator, ValidationFailure } from './mesh/replication.js';
import { conflictDetail, planResolution } from './mesh/resolution.js';
import { nowIso } from './db/database.js';
import { planItemImport, exportTable } from './db/csv.js';
import { archiveOlderThan, storageSummary } from './db/archive.js';
import { reorderSuggestions, listOrders, REORDER_REQUEST, REORDER_WINDOW_DAYS } from './db/reorder.js';
import { dataFingerprint } from './db/fingerprint.js';
import { answerQuestion } from './agents/questions.js';
import { AuditLog } from './mesh/audit.js';
import { TaskService, WorkflowError } from './mesh/workflow.js';
import { can, assertCan, RoleError, PERMISSIONS, ROLE_DESCRIPTIONS } from './mesh/roles.js';
import { ActivityLog, ActivityType } from './agents/activity.js';
import { OllamaClient } from './agents/ollama.js';
import { ModelMonitor } from './agents/model-monitor.js';
import { Planner } from './agents/planner.js';
import { ValidatorAgent } from './agents/validator-agent.js';
import { AgentBrain } from './agents/brain.js';
import { AgentComms } from './agents/comms.js';
import { speculativeValidate } from './agents/speculative.js';
import { PeerDirectory } from './p2p/presence.js';
import { Topics } from './p2p/transport.js';
import { Libp2pTransport } from './p2p/libp2p-transport.js';
import { silentLogger } from './logger.js';

export const VERSION = '2.0.0';

export function createMeshNode(config, { transport = null, modelClient = null, logger = silentLogger, db = null } = {}) {
  const startedAt = Date.now();
  const events = new EventEmitter(); // for the WebSocket hub: ('broadcast', type, payload)
  const broadcast = (type, payload) => events.emit('broadcast', type, payload);

  const database = db ?? openDatabase(config.dbFile);
  const { nodeId, role } = config;
  const replicator = new Replicator({ db: database, nodeId, logger });
  const activity = new ActivityLog({ db: database, nodeId, role });
  const audit = new AuditLog({ db: database, nodeId });
  const presence = new PeerDirectory({
    db: database,
    nodeId,
    onlineAfterMs: config.mesh.onlineAfterMs,
    offlineAfterMs: config.mesh.offlineAfterMs,
    logger,
  });

  // Planning/validation (infer) and agent dialogue (deliberate) both call this node's own model.
  const usesModel = can(role, 'infer') || can(role, 'deliberate');
  let monitor;
  const client =
    modelClient ??
    new OllamaClient({
      ...config.ollama,
      onCall: (call) => monitor?.recordCall(call),
    });
  if (modelClient && !modelClient.onCall) modelClient.onCall = (call) => monitor?.recordCall(call);
  monitor = new ModelMonitor({ db: database, client, enabled: usesModel, intervalMs: config.ollama.healthIntervalMs, logger });

  const planner = can(role, 'plan')
    ? new Planner({ db: database, client, activity, maxSteps: config.workflow.maxPlanSteps, logger })
    : null;
  const validator = role === 'validator' || role === 'peer'
    ? new ValidatorAgent({ db: database, nodeId, activity, client: usesModel ? client : null, logger })
    : null;

  const net =
    transport ??
    (config.p2p.enabled
      ? new Libp2pTransport({
          listenHost: config.p2p.listenHost,
          port: config.p2p.port,
          mdns: config.p2p.mdns,
          peers: config.p2p.peers,
          dataDir: config.dataDir,
          logger,
        })
      : null);
  // Fault switch for demonstrations: while isolated, this node drops every mesh message it would
  // send or receive, as if its network cable were pulled. It always heals on its own.
  const faults = { isolatedUntil: 0, since: null, timer: null, dropped: { sent: 0, received: 0 } };
  const isolated = () => Date.now() < faults.isolatedUntil;
  const publish = (topic, message) => {
    if (isolated()) {
      faults.dropped.sent += 1;
      return undefined;
    }
    return net?.publish(topic, message);
  };

  const tasks = new TaskService({
    db: database,
    nodeId,
    role,
    secret: config.mesh.secret,
    replicator,
    activity,
    audit,
    planner,
    logger,
    publish: (message) => publish(Topics.CONTROL, message),
    findExecutor: () => presence.findExecutor(config.workflow.executorPeer),
    options: {
      autoApproveLowRisk: config.workflow.autoApproveLowRisk,
      autoExecuteOnApprove: config.workflow.autoExecuteOnApprove,
    },
  });

  // Agent brain + communication layer (mesh:agents).
  const brain = can(role, 'deliberate')
    ? new AgentBrain({ db: database, nodeId, role, client: usesModel ? client : null, settings: config.agent, canPlan: can(role, 'plan'), logger })
    : null;
  const comms = brain
    ? new AgentComms({
        db: database,
        nodeId,
        brain,
        publish: (message) => publish(Topics.AGENTS, message),
        activity,
        peerAgents: () => presence.list(),
        revisePlan: can(role, 'plan') ? (taskId, feedback) => tasks.revisePlan(taskId, feedback) : null,
        answerFor: (question) => answerQuestion(database, question),
        dataState: () => ({ fingerprint: dataFingerprint(database), clock: replicator.getClock() }),
        options: { maxTurns: config.agent.maxTurns, replyTimeoutMs: config.agent.replyTimeoutMs, policy: config.agent.policy },
        logger,
      })
    : null;
  if (comms && config.agent.dialogue && can(role, 'plan')) {
    tasks.deliberate = (task) => comms.reviewPlan(task);
    tasks.checkAnswer = (task) => comms.checkAnswer(task);
  }

  // ------------------------------------------------------------------ local events -> mesh + UI

  replicator.on('committed', (envelope) => {
    publish(Topics.TRANSACTIONS, envelope);
    broadcast('ledger', { tx_id: envelope.tx_id, origin: envelope.origin, op: envelope.op, outcome: 'applied', local: true });
  });
  replicator.on('applied', (envelope) => {
    broadcast('ledger', { tx_id: envelope.tx_id, origin: envelope.origin, op: envelope.op, outcome: 'applied', local: false });
  });
  replicator.on('conflict', (envelope, reason) => {
    activity.record(ActivityType.CONFLICT, `Kept local row; rejected ${envelope.op.op} on ${envelope.op.table} from ${envelope.origin}: ${reason}`, {
      level: 'warn',
      data: { tx_id: envelope.tx_id, origin: envelope.origin },
    });
    broadcast('ledger', { tx_id: envelope.tx_id, origin: envelope.origin, op: envelope.op, outcome: 'conflict', reason });
  });
  replicator.on('queued', () => requestSyncSoon());

  tasks.on('task', (task, { local }) => {
    if (local) publish(Topics.CONTROL, { type: 'TASK_UPDATE', from: nodeId, task });
    broadcast('task', task);
  });

  activity.on('event', (event, { local }) => {
    if (local) publish(Topics.CONTROL, { type: 'AGENT_EVENT', from: nodeId, event });
    broadcast('activity', event);
    if (!local && validator && event.type === ActivityType.AGENT_PROPOSAL && event.node_id !== nodeId && role === 'validator') {
      setImmediate(() => validator.reviewProposal(event));
    }
  });

  presence.on('change', (change) => {
    if (change.previous !== null || change.status === 'online') {
      const verb = { online: 'is online', reconnecting: 'is reconnecting', offline: 'went offline' }[change.status];
      activity.record(ActivityType.PEER, `${change.name} (${change.role}) ${verb}`, {
        level: change.status === 'online' ? 'info' : 'warn',
        data: change,
      });
    }
    broadcast('peers', peersView());
    if (change.status === 'online') {
      tasks.retryPendingDispatch();
      requestSync({ wantTasks: true });
    }
  });

  monitor.on('status', (status) => {
    broadcast('model', status);
    if (usesModel) {
      activity.record(ActivityType.MODEL_STATUS, status.error ? `Model problem: ${status.error}` : `${status.model} is ready`, {
        level: status.error ? 'warn' : 'info',
      });
    }
  });
  monitor.on('call', () => broadcast('model', monitor.snapshot()));

  if (comms) {
    comms.on('conversation', (conversation) => broadcast('conversation', conversation));
    comms.on('message', (message) => broadcast('agent_message', message));
    comms.on('state', (state) => broadcast('agent_state', state));
  }

  // ------------------------------------------------------------------ mesh messages

  function onMessage(topic, message, fromPeerId) {
    if (!message || typeof message !== 'object') return;
    if (isolated()) {
      faults.dropped.received += 1;
      return;
    }
    try {
      if (topic === Topics.TRANSACTIONS) {
        replicator.processEnvelope(message);
      } else if (topic === Topics.SYNC) {
        handleSync(message);
      } else if (topic === Topics.CONTROL) {
        handleControl(message, fromPeerId);
      } else if (topic === Topics.AGENTS) {
        comms?.handle(message);
      }
    } catch (error) {
      logger.error(`Failed to handle ${message.type ?? 'message'} on ${topic}:`, error);
    }
  }

  function handleSync(message) {
    if (message.type === 'SYNC_REQUEST' && message.from !== nodeId) {
      const response = replicator.buildSyncResponse(message);
      if (message.wantTasks) response.tasks = tasks.list({ limit: 100 });
      if (response.entries.length || response.tasks?.length) publish(Topics.SYNC, response);
    } else if (message.type === 'SYNC_RESPONSE' && message.to === nodeId) {
      for (const task of message.tasks ?? []) tasks.upsertSnapshot(task);
      const counts = replicator.applySyncResponse(message);
      if (counts.applied || counts.conflict) {
        activity.record(ActivityType.REPLICATION, `Caught up ${counts.applied} transaction${counts.applied === 1 ? '' : 's'} from ${message.from}${counts.conflict ? `, ${counts.conflict} conflict(s)` : ''}`, {
          data: { from: message.from, ...counts },
        });
      }
    }
  }

  function handleControl(message, fromPeerId) {
    switch (message.type) {
      case 'HEARTBEAT':
        presence.handleHeartbeat(message, fromPeerId);
        break;
      case 'TASK_UPDATE':
        if (message.from !== nodeId) tasks.upsertSnapshot(message.task);
        break;
      case 'AGENT_EVENT':
        if (message.event?.node_id !== nodeId) activity.ingest(message.event);
        break;
      case 'EXECUTION_REQUEST':
        if (message.to === nodeId) tasks.handleExecutionRequest(message);
        break;
      case 'TASK_SUBMIT':
        if (message.to === nodeId && can(role, 'plan')) tasks.createTask({ prompt: message.prompt, actor: `router:${message.from}` });
        break;
      case 'MUTATION_REQUEST':
        if (message.to === nodeId && can(role, 'mutate')) {
          try {
            submitMutations(message.operations, { actor: `router:${message.from}` });
          } catch (error) {
            activity.record(ActivityType.TASK_FAILED, `Forwarded change refused: ${error.message}`, { level: 'warn' });
          }
        }
        break;
      default:
        break;
    }
  }

  // ------------------------------------------------------------------ sync scheduling

  let syncTimer = null;
  function requestSync({ wantTasks = false } = {}) {
    if (!net) return;
    publish(Topics.SYNC, { ...replicator.buildSyncRequest(), wantTasks });
  }
  function requestSyncSoon() {
    if (syncTimer) return;
    syncTimer = setTimeout(() => {
      syncTimer = null;
      requestSync();
    }, 1500);
    syncTimer.unref?.();
  }

  // ------------------------------------------------------------------ operations

  /** Structured fast path: validate and commit intent operations directly (no model, no approval). */
  function submitMutations(operations, { actor = 'operator', maxSteps = 50, maxRows = undefined, action = 'DIRECT_MUTATION', details = {} } = {}) {
    if (role === 'router') {
      const target = presence.findExecutor(config.workflow.executorPeer);
      if (!target) throw new WorkflowError(503, 'NO_EXECUTOR', 'No executor or peer node is online to take this change');
      publish(Topics.CONTROL, { type: 'MUTATION_REQUEST', to: target, from: nodeId, operations });
      activity.record(ActivityType.EXECUTION_HANDOFF, `Routed a direct change to ${target}`, { data: { target } });
      return { routed: true, target };
    }
    try {
      assertCan(role, 'mutate');
    } catch (error) {
      audit.append({ actor, action: 'ROLE_VIOLATION', details: { role, attempted: 'mutate' } });
      activity.record(ActivityType.GUARD_BLOCKED, `Blocked: a ${role} node may not write data`, { level: 'warn' });
      throw error;
    }
    const started = performance.now();
    const check = speculativeValidate(database, Array.isArray(operations) ? operations : [operations], { maxSteps, maxRows });
    if (!check.ok) {
      const error = new WorkflowError(422, 'VALIDATION_FAILED', check.errors.map((e) => e.message).join('; '));
      error.errors = check.errors;
      throw error;
    }
    const envelopes = replicator.commitLocal(check.steps.map((s) => s.op));
    const elapsedMs = Math.round((performance.now() - started) * 100) / 100;
    audit.append({ actor, action, details: { ...details, operations: envelopes.length, txIds: envelopes.map((e) => e.tx_id).slice(0, 50), elapsedMs } });
    return {
      routed: false,
      applied: envelopes.length,
      elapsedMs,
      validationMs: check.elapsedMs,
      steps: check.steps.map((s, i) => ({ description: s.description, tx_id: envelopes[i].tx_id })),
    };
  }

  /** Settles a conflict by committing repair operations that every node applies (resolution.js). */
  function resolveConflict(id, { choice, rename = null, actor = 'operator' } = {}) {
    try {
      assertCan(role, 'mutate');
    } catch (error) {
      audit.append({ actor, action: 'ROLE_VIOLATION', details: { role, attempted: 'resolve a conflict' } });
      throw error;
    }
    const plan = planResolution(database, id, { choice, rename });
    let envelopes;
    try {
      envelopes = replicator.commitLocal(plan.operations, { ts: nowIso() });
    } catch (error) {
      if (!(error instanceof ValidationFailure)) throw error;
      const failed = new WorkflowError(422, 'RESOLUTION_BLOCKED', `This choice cannot be applied yet: ${error.message}`);
      failed.errors = error.errors;
      throw failed;
    }
    const note = `${plan.summary} (${actor})`;
    database.prepare('UPDATE mesh_conflicts SET resolved = 1, resolution = ? WHERE id = ?').run(note, id);
    audit.append({ actor, action: 'CONFLICT_RESOLVED', details: { conflict: id, choice, rename, operations: envelopes.length, txIds: envelopes.map((e) => e.tx_id).slice(0, 50) } });
    activity.record(ActivityType.CONFLICT, `Conflict resolved: ${plan.summary}. ${envelopes.length} repair${envelopes.length === 1 ? '' : 's'} sent to every node.`, { data: { conflict: id, choice } });
    return { resolved: true, summary: plan.summary, operations: envelopes.length, detail: conflictDetail(database, id, { names: nodeNames() }) };
  }

  const nodeNames = () => Object.fromEntries(peersView().map((p) => [p.node_id, { name: p.name, role: p.role }]));

  function submitTask(prompt, { actor = 'operator' } = {}) {
    if (role === 'router') {
      const target = presence.findPlanner();
      if (!target) throw new WorkflowError(503, 'NO_PLANNER', 'No planner node is online to take this request');
      publish(Topics.CONTROL, { type: 'TASK_SUBMIT', to: target, from: nodeId, prompt });
      activity.record(ActivityType.EXECUTION_HANDOFF, `Routed a request to planner ${target}`, { data: { target } });
      return { routed: true, target };
    }
    return tasks.createTask({ prompt, actor });
  }

  // ------------------------------------------------------------------ storage

  // A node on an in-memory database (tests, the scenario sandbox) has nowhere to archive to.
  const archiveDir = database.memory ? null : config.archive.dir;
  const storageView = () => storageSummary(database, { dir: archiveDir, afterDays: config.archive.afterDays });

  function archiveLogs({ days, dryRun = false, actor = 'operator' } = {}) {
    const result = archiveOlderThan(database, { days, dir: archiveDir, dryRun });
    if (!dryRun && result.rows > 0) {
      audit.append({ actor, action: 'LOGS_ARCHIVED', details: { days: result.days, cutoff: result.cutoff, tables: result.tables.filter((t) => t.rows).map((t) => ({ table: t.table, rows: t.rows, file: t.file })) } });
      logger.info(`Archived ${result.rows} diagnostic row(s) older than ${result.days} day(s) to ${archiveDir}`);
    }
    return { ...result, storage: storageView() };
  }

  // ------------------------------------------------------------------ CSV

  /**
   * Item import. Always planned first; with dryRun the plan is all that happens. A real import
   * commits the whole file in one transaction, or nothing when any line has a problem.
   */
  function importItems(csv, { dryRun = true, actor = 'operator' } = {}) {
    const plan = planItemImport(database, csv);
    const summary = { ...plan, operations: plan.operations.length, can_import: can(role, 'mutate'), imported: false };
    if (dryRun) return summary;
    if (!can(role, 'mutate')) {
      audit.append({ actor, action: 'ROLE_VIOLATION', details: { role, attempted: 'import a CSV file' } });
      assertCan(role, 'mutate');
    }
    if (!plan.ok) {
      const error = new WorkflowError(422, 'IMPORT_HAS_ERRORS', `Nothing was imported: ${plan.errors.length} line${plan.errors.length === 1 ? ' has' : 's have'} a problem`);
      error.errors = plan.errors;
      throw error;
    }
    if (plan.operations.length === 0) return summary;
    const result = submitMutations(plan.operations, {
      actor,
      maxSteps: plan.operations.length,
      maxRows: plan.operations.length * 3,
      action: 'CSV_IMPORT',
      details: { rows: plan.rows, created: plan.creates.length, updated: plan.updates.length, newCategories: plan.newCategories },
    });
    activity.record(
      ActivityType.REPLICATION,
      `Imported items from a CSV file: ${plan.creates.length} added, ${plan.updates.length} changed${plan.newCategories.length ? `, ${plan.newCategories.length} new categor${plan.newCategories.length === 1 ? 'y' : 'ies'}` : ''}`,
      { data: { actor, rows: plan.rows, applied: result.applied } },
    );
    return { ...summary, imported: true, applied: result.applied };
  }

  // ------------------------------------------------------------------ reordering

  const agentName = () => brain?.name ?? config.nodeName;

  /** The reorder request that is still on its way through the workflow, if any. */
  const pendingReorder = () =>
    database
      .prepare("SELECT id, status, created_at FROM tasks WHERE prompt = ? AND status NOT IN ('COMPLETED', 'FAILED', 'REJECTED', 'CANCELLED') ORDER BY created_at DESC LIMIT 1")
      .get(REORDER_REQUEST) ?? null;

  function reorderView() {
    return {
      suggestions: reorderSuggestions(database),
      orders: listOrders(database, { limit: 100 }),
      pending_task: pendingReorder(),
      can_draft: can(role, 'plan') && role !== 'router',
      can_receive: can(role, 'mutate'),
      automatic: Boolean(config.workflow.autoReorder),
      agent: agentName(),
      window_days: REORDER_WINDOW_DAYS,
    };
  }

  /**
   * The planner's agent drafts purchase orders for everything that is low. It submits an ordinary
   * request under its own name, so the plan is reviewed by the other agent, approved by a person
   * (unless low-risk plans are auto-approved) and written by the executor like any other.
   */
  function draftReorder({ automatic = false } = {}) {
    assertCan(role, 'plan');
    if (role === 'router') throw new WorkflowError(409, 'NOT_A_PLANNER', 'A router does not draft purchase orders');
    const pending = pendingReorder();
    if (pending) {
      const error = new WorkflowError(409, 'ALREADY_DRAFTED', 'A reorder is already on its way through the workflow');
      error.taskId = pending.id;
      throw error;
    }
    const suggestions = reorderSuggestions(database);
    if (!suggestions.length) throw new WorkflowError(409, 'NOTHING_TO_ORDER', 'Nothing needs ordering: no item is low without enough already on order');
    const actor = `${agentName()} (agent)`;
    const names = suggestions.slice(0, 4).map((s) => s.name).join(', ') + (suggestions.length > 4 ? ` and ${suggestions.length - 4} more` : '');
    audit.append({ actor, action: 'REORDER_DRAFTED', details: { automatic, items: suggestions.map((s) => ({ sku: s.sku, quantity: s.quantity, stock: s.stock, on_order: s.on_order })) } });
    activity.record(
      ActivityType.AGENT_PROPOSAL,
      `${agentName()} ${automatic ? 'noticed' : 'was asked to check stock and found'} ${suggestions.length} item${suggestions.length === 1 ? '' : 's'} low with nothing on order (${names}) and drafted purchase orders`,
      { data: { automatic, suggestions: suggestions.map((s) => ({ sku: s.sku, name: s.name, quantity: s.quantity, why: s.why })) } },
    );
    return tasks.createTask({ prompt: REORDER_REQUEST, actor });
  }

  // ------------------------------------------------------------------ views

  const apiUrl = () => config.publicApiUrl || `http://${lanAddress()}:${config.apiPort}`;

  function selfView() {
    return {
      node_id: nodeId,
      peer_id: net?.peerId ?? null,
      name: config.nodeName,
      role,
      api_url: apiUrl(),
      status: 'online',
      self: true,
      clock: replicator.getClock(),
      connections: net?.connections().map((c) => c.peerId) ?? [],
      holdback: replicator.holdback.size,
      model: usesModel ? modelSummary() : null,
      multiaddrs: net?.multiaddrs() ?? [],
      agent: brain?.profile() ?? null,
    };
  }

  function peersView() {
    return [selfView(), ...presence.list()];
  }

  function modelSummary() {
    const s = monitor.snapshot();
    return { model: s.model, available: s.available, installed: s.installed, error: s.error };
  }

  function counts() {
    const n = (sql) => database.prepare(sql).get().n;
    return {
      tasks: tasks.counts(),
      categories: n('SELECT COUNT(*) AS n FROM categories'),
      items: n('SELECT COUNT(*) AS n FROM items'),
      suppliers: n('SELECT COUNT(*) AS n FROM suppliers'),
      ledger: n('SELECT COUNT(*) AS n FROM mesh_log'),
      conflictsOpen: n('SELECT COUNT(*) AS n FROM mesh_conflicts WHERE resolved = 0'),
      holdback: replicator.holdback.size,
    };
  }

  function status() {
    const warnings = [];
    const signIn = database.prepare('SELECT COUNT(*) AS n FROM operators').get().n > 0;
    if (config.usingDefaultSecret) {
      warnings.push(
        signIn
          ? 'Operator sign-in is on, but MESH_SECRET is the development default, so a session could be forged. Set the same private value on every node.'
          : 'MESH_SECRET is the development default. Set the same private value on every node.',
      );
    }
    if (config.weakSecret) warnings.push('MESH_SECRET is shorter than 16 characters. Use a long random value on every node.');
    if (usesModel && monitor.status.error) warnings.push(monitor.status.error);
    return {
      faults: faultStatus(),
      node_id: nodeId,
      name: config.nodeName,
      role,
      role_description: ROLE_DESCRIPTIONS[role],
      permissions: PERMISSIONS[role],
      version: VERSION,
      started_at: new Date(startedAt).toISOString(),
      uptime_s: Math.round((Date.now() - startedAt) / 1000),
      api_url: apiUrl(),
      platform: `${process.platform}-${process.arch}`,
      node_version: process.version,
      api_key_required: Boolean(config.apiKey),
      p2p: {
        enabled: Boolean(net),
        peer_id: net?.peerId ?? null,
        multiaddrs: net?.multiaddrs() ?? [],
        connections: net?.connections() ?? [],
        mdns: config.p2p.mdns,
        configured_peers: config.p2p.peers,
      },
      clock: replicator.getClock(),
      counts: counts(),
      model: monitor.snapshot(),
      agent: brain?.profile() ?? null,
      agent_dialogue: Boolean(tasks.deliberate),
      workflow: {
        autoApproveLowRisk: config.workflow.autoApproveLowRisk,
        autoExecuteOnApprove: config.workflow.autoExecuteOnApprove,
        maxPlanSteps: config.workflow.maxPlanSteps,
      },
      warnings,
    };
  }

  // ------------------------------------------------------------------ lifecycle

  let heartbeatTimer;
  let syncInterval;
  let auditTimer;
  let reorderTimer;
  let archiveTimer;

  function heartbeat() {
    publish(Topics.CONTROL, {
      type: 'HEARTBEAT',
      node_id: nodeId,
      name: config.nodeName,
      role,
      peer_id: net?.peerId ?? null,
      api_url: apiUrl(),
      ts: new Date().toISOString(),
      clock: replicator.getClock(),
      counts: counts(),
      model: usesModel ? modelSummary() : null,
      connections: net?.connections().map((c) => c.peerId) ?? [],
      holdback: replicator.holdback.size,
      uptime_s: Math.round((Date.now() - startedAt) / 1000),
      version: VERSION,
      multiaddrs: net?.multiaddrs() ?? [],
      agent: brain?.profile() ?? null,
    });
  }

  // ------------------------------------------------------------------ fault switch

  const MAX_ISOLATION_S = 120;
  function faultStatus() {
    return {
      isolated: isolated(),
      since: isolated() ? faults.since : null,
      until: isolated() ? new Date(faults.isolatedUntil).toISOString() : null,
      dropped: { ...faults.dropped },
    };
  }
  function isolate(seconds, { actor = 'operator' } = {}) {
    const s = Math.max(1, Math.min(MAX_ISOLATION_S, Number(seconds) || 30));
    clearTimeout(faults.timer);
    if (!isolated()) {
      faults.since = new Date().toISOString();
      faults.dropped = { sent: 0, received: 0 };
    }
    faults.isolatedUntil = Date.now() + s * 1000;
    faults.timer = setTimeout(() => heal({ actor: 'timer' }), s * 1000 + 10);
    faults.timer.unref?.();
    activity.record(ActivityType.PEER, `Cut off from the mesh for up to ${s} s (fault switch); messages are dropped both ways`, { level: 'warn', data: { seconds: s } });
    audit.append({ actor, action: 'FAULT_ISOLATE', details: { seconds: s } });
    broadcast('faults', faultStatus());
    return faultStatus();
  }
  function heal({ actor = 'operator' } = {}) {
    const was = isolated() || faults.isolatedUntil > 0;
    clearTimeout(faults.timer);
    faults.isolatedUntil = 0;
    if (was) {
      activity.record(ActivityType.PEER, `Reconnected to the mesh after the fault switch; dropped ${faults.dropped.sent} outgoing and ${faults.dropped.received} incoming messages. Asking peers for what was missed.`, { data: { ...faults.dropped } });
      audit.append({ actor, action: 'FAULT_HEAL', details: { ...faults.dropped } });
      heartbeat();
      requestSync({ wantTasks: true });
    }
    broadcast('faults', faultStatus());
    return faultStatus();
  }

  async function start() {
    if (net) {
      net.on('message', onMessage);
      net.on('peer:connect', (peerId) => {
        presence.connectionOpened(peerId);
        heartbeat();
        requestSync({ wantTasks: true });
        broadcast('peers', peersView());
      });
      net.on('peer:disconnect', (peerId) => {
        presence.connectionClosed(peerId);
        broadcast('peers', peersView());
      });
      await net.start();
      heartbeat();
      heartbeatTimer = setInterval(heartbeat, config.mesh.heartbeatMs);
      syncInterval = setInterval(() => requestSync(), config.mesh.syncIntervalMs);
      heartbeatTimer.unref?.();
      syncInterval.unref?.();
    }
    presence.start();
    monitor.start();
    if (validator?.client && config.validatorAuditIntervalMs > 0) {
      auditTimer = setInterval(() => validator.auditSchema().catch((e) => logger.warn('Schema audit failed:', e.message)), config.validatorAuditIntervalMs);
      auditTimer.unref?.();
    }
    // Optional: move old diagnostic logs out of the database, now and every few hours.
    if (config.archive.afterDays > 0 && archiveDir) {
      const run = () => {
        try {
          archiveLogs({ days: config.archive.afterDays, actor: 'system' });
        } catch (error) {
          logger.warn('Log archiving failed:', error.message);
        }
      };
      run();
      archiveTimer = setInterval(run, config.archive.intervalMs);
      archiveTimer.unref?.();
    }
    // Optional: the planner's agent drafts a reorder by itself when stock runs low. It only ever
    // submits a request; the plan still goes through review, approval and the executor.
    if (config.workflow.autoReorder && can(role, 'plan') && role !== 'router') {
      const check = () => {
        try {
          draftReorder({ automatic: true });
        } catch (error) {
          if (!(error instanceof WorkflowError)) logger.warn('Automatic reorder check failed:', error.message);
        }
      };
      reorderTimer = setInterval(check, config.workflow.autoReorderIntervalMs);
      reorderTimer.unref?.();
    }
    audit.append({ actor: 'system', action: 'NODE_STARTED', details: { role, version: VERSION } });
    // Conversations this node was running cannot resume; plans they were reviewing go to a person.
    const cutOff = comms?.recover() ?? 0;
    if (cutOff) logger.warn(`Marked ${cutOff} interrupted agent conversation(s)`);
    if (can(role, 'plan')) tasks.resumePlanned();
    // Executions cut off by a stop are failed (nothing was committed), so they can be retried.
    const interrupted = tasks.recoverInterrupted();
    if (interrupted) logger.warn(`Marked ${interrupted} interrupted execution(s) as failed; no changes had been written`);
    // Resume approved tasks that were waiting for an executor before a restart.
    for (const task of tasks.list({ status: 'APPROVED' })) {
      if (task.origin_node === nodeId && !task.executor_node) tasks.pendingDispatch.add(task.id);
    }
    // Requests that were still being planned when the node stopped are planned again.
    for (const task of tasks.list({ status: 'QUEUED' })) {
      if (task.origin_node === nodeId && can(role, 'plan')) {
        tasks.planTask(task.id).catch((e) => logger.warn('Re-planning failed', e.message));
      }
    }
  }

  async function stop() {
    clearTimeout(faults.timer);
    clearInterval(heartbeatTimer);
    clearInterval(syncInterval);
    clearInterval(auditTimer);
    clearInterval(reorderTimer);
    clearInterval(archiveTimer);
    clearTimeout(syncTimer);
    presence.stop();
    monitor.stop();
    await net?.stop();
    database.close();
  }

  return {
    config,
    db: database,
    replicator,
    activity,
    audit,
    tasks,
    planner,
    validator,
    brain,
    comms,
    client,
    presence,
    monitor,
    transport: net,
    events,
    start,
    stop,
    status,
    peersView,
    submitTask,
    draftReorder,
    importItems,
    archiveLogs,
    storageView,
    exportCsv: (table) => exportTable(database, table),
    reorderView,
    submitMutations,
    resolveConflict,
    conflictDetail: (id) => conflictDetail(database, id, { names: nodeNames() }),
    requestSync,
    heartbeat,
    faults: { status: faultStatus, isolate, heal },
    RoleError,
  };
}

function lanAddress() {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const iface of list ?? []) {
      if (iface.family === 'IPv4' && !iface.internal) return iface.address;
    }
  }
  return '127.0.0.1';
}
