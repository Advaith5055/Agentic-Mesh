/**
 * Node configuration. Every setting comes from environment variables so the same code runs
 * unchanged on macOS and Windows; see .env.example for the full list with explanations.
 *
 * Load order: real environment > the file given with `--env <file>` (or ENV_FILE) > `.env`.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const ROLES = ['peer', 'router', 'planner', 'executor', 'validator'];

function loadEnvFiles(argv) {
  const flagIndex = argv.indexOf('--env');
  const requested = flagIndex >= 0 ? argv[flagIndex + 1] : process.env.ENV_FILE;
  const candidates = requested ? [requested] : ['.env'];
  for (const candidate of candidates) {
    const file = path.isAbsolute(candidate) ? candidate : path.resolve(process.cwd(), candidate);
    if (fs.existsSync(file)) {
      // Node's own loader never overwrites variables that are already set.
      process.loadEnvFile(file);
      return file;
    }
    if (requested) throw new Error(`Environment file not found: ${file}`);
  }
  return null;
}

const toInt = (value, fallback) => {
  const n = Number.parseInt(value ?? '', 10);
  return Number.isFinite(n) ? n : fallback;
};
const toBool = (value, fallback) => {
  if (value === undefined || value === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(String(value).toLowerCase());
};
const toList = (value) =>
  String(value ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

/**
 * Builds a config object. `overrides` is used by tests and the multi-node launcher so they
 * do not need to touch process.env.
 */
export function loadConfig(overrides = {}, { argv = process.argv, readEnvFiles = true } = {}) {
  const envFile = readEnvFiles ? loadEnvFiles(argv) : null;
  const env = { ...process.env, ...overrides };

  const role = String(env.NODE_ROLE || 'peer').toLowerCase();
  if (!ROLES.includes(role)) {
    throw new Error(`NODE_ROLE must be one of ${ROLES.join(', ')} (got "${env.NODE_ROLE}")`);
  }

  const apiPort = toInt(env.API_PORT, 3001);
  const nodeId = (env.NODE_ID || `${os.hostname().split('.')[0]}-${apiPort}`)
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '-');

  const dataDir = path.resolve(PROJECT_ROOT, env.DATA_DIR || path.join('data', nodeId));

  const config = {
    envFile,
    nodeId,
    nodeName: env.NODE_NAME || nodeId,
    role,
    host: env.HOST || '0.0.0.0',
    apiPort,
    publicApiUrl: env.PUBLIC_API_URL || '',
    p2p: {
      enabled: toBool(env.P2P_ENABLED, true),
      listenHost: env.P2P_HOST || '0.0.0.0',
      port: toInt(env.P2P_PORT, 4001),
      mdns: toBool(env.MDNS_ENABLED, true),
      // Plain host:port pairs (or full multiaddrs) of peers on other laptops.
      peers: toList(env.PEERS),
    },
    dataDir,
    dbFile: path.join(dataDir, 'mesh.db'),
    ollama: {
      host: normalizeOllamaHost(env.OLLAMA_HOST),
      model: env.OLLAMA_MODEL || 'qwen2.5-coder:1.5b',
      timeoutMs: toInt(env.OLLAMA_TIMEOUT_MS, 90_000),
      maxRetries: Math.min(3, Math.max(0, toInt(env.OLLAMA_MAX_RETRIES, 1))),
      numPredict: toInt(env.OLLAMA_NUM_PREDICT, 512),
      numCtx: toInt(env.OLLAMA_NUM_CTX, 4096),
      keepAlive: env.OLLAMA_KEEP_ALIVE || '10m',
      healthIntervalMs: toInt(env.OLLAMA_HEALTH_INTERVAL_MS, 30_000),
    },
    workflow: {
      autoApproveLowRisk: toBool(env.AUTO_APPROVE_LOW_RISK, false),
      autoExecuteOnApprove: toBool(env.AUTO_EXECUTE_ON_APPROVE, true),
      executorPeer: env.EXECUTOR_NODE_ID || '',
      maxPlanSteps: toInt(env.MAX_PLAN_STEPS, 12),
      // Off by default: when on, the planner's agent drafts purchase orders by itself as stock runs low.
      autoReorder: toBool(env.AUTO_REORDER, false),
      autoReorderIntervalMs: Math.max(5_000, toInt(env.AUTO_REORDER_INTERVAL_MS, 60_000)),
    },
    mesh: {
      // Shared by every node in one mesh. Approval tokens are HMACs made with it, so an
      // executor can check that a plan was approved and has not been altered.
      secret: env.MESH_SECRET || 'agentic-mesh-dev-secret',
      heartbeatMs: toInt(env.HEARTBEAT_MS, 5_000),
      syncIntervalMs: toInt(env.SYNC_INTERVAL_MS, 15_000),
      onlineAfterMs: toInt(env.PEER_ONLINE_MS, 12_000),
      offlineAfterMs: toInt(env.PEER_OFFLINE_MS, 30_000),
    },
    agent: {
      // Each node's agent has its own name, character and model settings (its "brain").
      name: env.AGENT_NAME || '',
      persona: env.AGENT_PERSONA || '',
      temperature: Math.min(1, Math.max(0, Number.parseFloat(env.AGENT_TEMPERATURE ?? '') || 0.2)),
      // Planner agents discuss every data-changing plan with a reviewing agent before approval.
      dialogue: toBool(env.AGENT_DIALOGUE, true),
      // grounded: agree/object follows the agents' tool evidence (default); model: the model decides.
      policy: String(env.AGENT_POLICY || 'grounded').toLowerCase() === 'model' ? 'model' : 'grounded',
      maxTurns: Math.min(12, Math.max(2, toInt(env.AGENT_MAX_TURNS, 6))),
      replyTimeoutMs: toInt(env.AGENT_REPLY_TIMEOUT_MS, 120_000),
    },
    // Diagnostic logs older than this many days are moved to DATA_DIR/archive. 0 keeps everything.
    archive: {
      afterDays: Math.max(0, toInt(env.ARCHIVE_AFTER_DAYS, 0)),
      intervalMs: Math.max(60_000, toInt(env.ARCHIVE_INTERVAL_MS, 6 * 3_600_000)),
      dir: path.join(dataDir, 'archive'),
    },
    validatorAuditIntervalMs: toInt(env.VALIDATOR_AUDIT_INTERVAL_MS, 0),
    cors: toList(env.CORS_ORIGINS || 'http://localhost:5173,http://localhost:5174,http://127.0.0.1:5173,http://127.0.0.1:5174'),
    apiKey: env.MESH_API_KEY || '',
    // How long a signed-in operator's session lasts. Sign-in itself turns on with the first operator account.
    sessionHours: Math.min(168, Math.max(1, toInt(env.SESSION_HOURS, 12))),
    serveDashboards: toBool(env.SERVE_DASHBOARDS, true),
    logLevel: env.LOG_LEVEL || 'info',
  };

  // Warn (never refuse) when the secret is the built-in value, the example placeholder, or short.
  const PLACEHOLDERS = ['agentic-mesh-dev-secret', 'replace-with-the-shared-secret'];
  config.usingDefaultSecret = PLACEHOLDERS.includes(config.mesh.secret);
  config.weakSecret = !config.usingDefaultSecret && config.mesh.secret.length < 16;
  return config;
}

/**
 * Accepts Ollama server-style OLLAMA_HOST values (such as "0.0.0.0", ":11434", or "host:port")
 * and turns them into a fetch-ready client base URL.
 */
export function normalizeOllamaHost(value) {
  let raw = String(value ?? '').trim().replace(/\/+$/, '');
  if (!raw) return 'http://127.0.0.1:11434';
  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw);
  if (!hasScheme) {
    if (raw === '::') raw = '[::]';
    else if (raw.startsWith(':')) raw = `127.0.0.1${raw}`;
    raw = `http://${raw}`;
  }
  try {
    const url = new URL(raw);
    const bindAll = url.hostname === '0.0.0.0' || url.hostname === '[::]' || url.hostname === '::';
    if (bindAll) url.hostname = '127.0.0.1';
    if ((!hasScheme || bindAll) && !url.port) url.port = '11434';
    return `${url.origin}${url.pathname === '/' ? '' : url.pathname.replace(/\/+$/, '')}`;
  } catch {
    return raw;
  }
}
