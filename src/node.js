/**
 * Builds one mesh node: database, replication, workflow, agents, presence and transport, and
 * wires their events together. index.js adds the HTTP/WebSocket server; tests use this directly
 * with an in-memory transport.
 */
import os from 'node:os';
import { EventEmitter } from 'node:events';
import { openDatabase } from './db/database.js';
import { Replicator } from './mesh/replication.js';
import { AuditLog } from './mesh/audit.js';
import { TaskService, WorkflowError } from './mesh/workflow.js';
import { can, assertCan, RoleError, PERMISSIONS, ROLE_DESCRIPTIONS } from './mesh/roles.js';
import { ActivityLog, ActivityType } from './agents/activity.js';
import { OllamaClient } from './agents/ollama.js';
import { ModelMonitor } from './agents/model-monitor.js';
import { Planner } from './agents/planner.js';
import { ValidatorAgent } from './agents/validator-agent.js';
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

  const usesModel = can(role, 'infer');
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
  const publish = (topic, message) => net?.publish(topic, message);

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

  // ------------------------------------------------------------------ mesh messages

  function onMessage(topic, message, fromPeerId) {
    if (!message || typeof message !== 'object') return;
    try {
      if (topic === Topics.TRANSACTIONS) {
        replicator.processEnvelope(message);
      } else if (topic === Topics.SYNC) {
        handleSync(message);
      } else if (topic === Topics.CONTROL) {
        handleControl(message, fromPeerId);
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
  function submitMutations(operations, { actor = 'operator' } = {}) {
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
    const check = speculativeValidate(database, Array.isArray(operations) ? operations : [operations], { maxSteps: 50 });
    if (!check.ok) {
      const error = new WorkflowError(422, 'VALIDATION_FAILED', check.errors.map((e) => e.message).join('; '));
      error.errors = check.errors;
      throw error;
    }
    const envelopes = replicator.commitLocal(check.steps.map((s) => s.op));
    const elapsedMs = Math.round((performance.now() - started) * 100) / 100;
    audit.append({ actor, action: 'DIRECT_MUTATION', details: { txIds: envelopes.map((e) => e.tx_id), elapsedMs } });
    return {
      routed: false,
      applied: envelopes.length,
      elapsedMs,
      validationMs: check.elapsedMs,
      steps: check.steps.map((s, i) => ({ description: s.description, tx_id: envelopes[i].tx_id })),
    };
  }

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
    if (config.usingDefaultSecret) warnings.push('MESH_SECRET is the development default. Set the same private value on every node.');
    if (config.weakSecret) warnings.push('MESH_SECRET is shorter than 16 characters. Use a long random value on every node.');
    if (usesModel && monitor.status.error) warnings.push(monitor.status.error);
    return {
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
    });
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
    audit.append({ actor: 'system', action: 'NODE_STARTED', details: { role, version: VERSION } });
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
    clearInterval(heartbeatTimer);
    clearInterval(syncInterval);
    clearInterval(auditTimer);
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
    presence,
    monitor,
    transport: net,
    events,
    start,
    stop,
    status,
    peersView,
    submitTask,
    submitMutations,
    requestSync,
    heartbeat,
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
