#!/usr/bin/env node
/**
 * Starts a local mesh on one machine: several nodes plus the two dashboards.
 * Works the same in PowerShell, cmd, macOS and Linux (no shell, no bash syntax).
 *
 *   npm run mesh                                  planner + executor + both dashboards
 *   npm run mesh -- --nodes planner,executor,validator
 *   npm run mesh -- --no-dashboards               nodes only
 *   npm run mesh -- --built                       no Vite; nodes serve dist/ (run npm run build first)
 *
 * Shared settings (OLLAMA_MODEL, MESH_SECRET, ...) come from .env, which every node reads.
 * Per-node identity, ports and data folders are set here. Press Ctrl+C once to stop everything.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const PRESETS = {
  planner: { role: 'planner', apiPort: 3001, p2pPort: 4001, name: 'Planner' },
  executor: { role: 'executor', apiPort: 3002, p2pPort: 4002, name: 'Executor' },
  validator: { role: 'validator', apiPort: 3003, p2pPort: 4003, name: 'Validator' },
  router: { role: 'router', apiPort: 3004, p2pPort: 4004, name: 'Router' },
  peer: { role: 'peer', apiPort: 3005, p2pPort: 4005, name: 'Peer' },
};

function parseArgs(argv) {
  const opts = { nodes: ['planner', 'executor'], dashboards: true, built: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--nodes') opts.nodes = String(argv[++i] ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
    else if (arg === '--no-dashboards') opts.dashboards = false;
    else if (arg === '--built') opts.built = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else throw new Error(`Unknown option "${arg}". Try --help.`);
  }
  for (const n of opts.nodes) if (!PRESETS[n]) throw new Error(`Unknown node "${n}". Choose from: ${Object.keys(PRESETS).join(', ')}`);
  if (!opts.nodes.length) throw new Error('--nodes needs at least one node');
  return opts;
}

let opts;
try {
  opts = parseArgs(process.argv.slice(2));
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
if (opts.help) {
  console.log(fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').split('*/')[0].replace(/^#!.*\n\/\*\*?/, '').replace(/^ \* ?/gm, ''));
  process.exit(0);
}
if (opts.built && !fs.existsSync(path.join(ROOT, 'dist', 'planner', 'index.html'))) {
  console.error('dist/ is missing. Run "npm run build" first, or start without --built.');
  process.exit(1);
}

const COLORS = ['\x1b[36m', '\x1b[33m', '\x1b[35m', '\x1b[32m', '\x1b[34m', '\x1b[90m'];
const RESET = '\x1b[0m';
const useColor = process.stdout.isTTY && !process.env.NO_COLOR;
const children = [];

function prefixLines(stream, label, color, target) {
  let buffer = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk) => {
    buffer += chunk;
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop();
    for (const line of lines) target.write(`${useColor ? color : ''}${label.padEnd(10)}${useColor ? RESET : ''}│ ${line}\n`);
  });
  stream.on('end', () => buffer && target.write(`${label.padEnd(10)}│ ${buffer}\n`));
}

function start(label, args, env, { ipc = false } = {}) {
  const color = COLORS[children.length % COLORS.length];
  const child = spawn(process.execPath, args, {
    cwd: ROOT,
    env: { ...process.env, ...env, FORCE_COLOR: '0' },
    stdio: ipc ? ['ignore', 'pipe', 'pipe', 'ipc'] : ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  prefixLines(child.stdout, label, color, process.stdout);
  prefixLines(child.stderr, label, color, process.stderr);
  const entry = { label, child, ipc, exited: false };
  child.on('exit', (code, signal) => {
    entry.exited = true;
    if (!stopping) {
      console.error(`${label} stopped (${signal ?? `exit code ${code}`}). Stopping the rest.`);
      stopAll(code || 1);
    } else if (children.every((c) => c.exited)) {
      process.exit(exitCode);
    }
  });
  child.on('error', (error) => console.error(`${label} could not start: ${error.message}`));
  children.push(entry);
  return child;
}

const nodes = opts.nodes.map((key) => ({ key, ...PRESETS[key] }));
for (const node of nodes) {
  const peers = nodes.filter((n) => n !== node).map((n) => `127.0.0.1:${n.p2pPort}`).join(',');
  const executor = nodes.find((n) => n.role === 'executor' || n.role === 'peer');
  start(
    node.key,
    ['index.js'],
    {
      NODE_ID: node.key,
      NODE_NAME: process.env[`${node.key.toUpperCase()}_NAME`] || node.name,
      NODE_ROLE: node.role,
      API_PORT: String(node.apiPort),
      P2P_PORT: String(node.p2pPort),
      DATA_DIR: path.join('data', node.key),
      PEERS: peers,
      // Peers on one machine find each other through PEERS; mDNS stays off to avoid
      // also discovering other meshes on the same network.
      MDNS_ENABLED: 'false',
      EXECUTOR_NODE_ID: process.env.EXECUTOR_NODE_ID || (executor && executor !== node ? executor.key : ''),
      SERVE_DASHBOARDS: opts.built ? 'true' : process.env.SERVE_DASHBOARDS || 'true',
    },
    { ipc: true },
  );
}

const vite = path.join(ROOT, 'node_modules', 'vite', 'bin', 'vite.js');
const dashboards = [];
if (opts.dashboards && !opts.built) {
  const planner = nodes.find((n) => n.role === 'planner' || n.role === 'peer') ?? nodes[0];
  const executor = nodes.find((n) => n.role === 'executor' || n.role === 'peer') ?? nodes[0];
  for (const [app, node, port] of [['planner', planner, 5173], ['executor', executor, 5174]]) {
    start(`${app}-ui`, [vite, '--config', `vite.${app}.config.js`], { DASHBOARD_NODE_URL: `http://localhost:${node.apiPort}` });
    dashboards.push({ app, port, node });
  }
}

setTimeout(() => {
  if (stopping) return;
  const lines = ['', 'Agentic Mesh is starting. Open:'];
  for (const d of dashboards) lines.push(`  ${d.app.padEnd(9)} dashboard  http://localhost:${d.port}/   (talks to ${d.node.key} on :${d.node.apiPort})`);
  if (opts.built) {
    for (const n of nodes) lines.push(`  ${n.key.padEnd(9)} dashboard  http://localhost:${n.apiPort}/`);
  }
  for (const n of nodes) lines.push(`  ${n.key.padEnd(9)} API        http://localhost:${n.apiPort}/api/status`);
  lines.push('Press Ctrl+C once to stop everything.', '');
  console.log(lines.join('\n'));
}, 2500).unref();

let stopping = false;
let exitCode = 0;
function stopAll(code = 0) {
  if (stopping) return;
  stopping = true;
  exitCode = code;
  for (const entry of children) {
    if (entry.exited) continue;
    if (entry.ipc && entry.child.connected) entry.child.send('shutdown');
    else entry.child.kill();
  }
  // Anything still running after 6 s is ended forcibly.
  setTimeout(() => {
    for (const entry of children) if (!entry.exited) entry.child.kill('SIGKILL');
    process.exit(exitCode || 1);
  }, 6000).unref();
  if (children.every((c) => c.exited)) process.exit(exitCode);
}

process.on('SIGINT', () => stopAll(0));
process.on('SIGTERM', () => stopAll(0));
process.on('SIGBREAK', () => stopAll(0));
