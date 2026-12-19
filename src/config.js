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
      host: (env.OLLAMA_HOST || 'http://127.0.0.1:11434').replace(/\/$/, ''),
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
    validatorAuditIntervalMs: toInt(env.VALIDATOR_AUDIT_INTERVAL_MS, 0),
    cors: toList(env.CORS_ORIGINS || 'http://localhost:5173,http://localhost:5174,http://127.0.0.1:5173,http://127.0.0.1:5174'),
    apiKey: env.MESH_API_KEY || '',
    serveDashboards: toBool(env.SERVE_DASHBOARDS, true),
    logLevel: env.LOG_LEVEL || 'info',
  };

  // Warn (never refuse) when the secret is the built-in value, the example placeholder, or short.
  const PLACEHOLDERS = ['agentic-mesh-dev-secret', 'replace-with-the-shared-secret'];
  config.usingDefaultSecret = PLACEHOLDERS.includes(config.mesh.secret);
  config.weakSecret = !config.usingDefaultSecret && config.mesh.secret.length < 16;
  return config;
}
