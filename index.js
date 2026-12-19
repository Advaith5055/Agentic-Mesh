#!/usr/bin/env node
/**
 * Agentic Mesh node entry point.
 *
 *   npm start                         uses .env (if present) and defaults
 *   node index.js --env nodes/planner.env
 */
import { loadConfig } from './src/config.js';
import { startServer } from './src/server.js';
import { createLogger } from './src/logger.js';

let config;
try {
  config = loadConfig();
} catch (error) {
  console.error(`Configuration error: ${error.message}`);
  process.exit(1);
}

const logger = createLogger(config.nodeId, config.logLevel);

try {
  const running = await startServer(config, { logger });
  const status = running.node.status();
  logger.info(`Node "${config.nodeId}" started as ${config.role}${config.envFile ? ` (config: ${config.envFile})` : ''}`);
  logger.info(`API and dashboard:  http://localhost:${running.port}`);
  logger.info(`Data directory:     ${config.dataDir}`);
  if (status.p2p.enabled) {
    logger.info(`P2P listening on:   ${status.p2p.multiaddrs.join(', ') || `port ${config.p2p.port}`}`);
    if (config.p2p.peers.length) logger.info(`Configured peers:   ${config.p2p.peers.join(', ')}`);
  }
  if (status.model.enabled) logger.info(`Model:              ${config.ollama.model} at ${config.ollama.host}`);
  for (const warning of status.warnings) logger.warn(warning);

  let stopping = false;
  const shutdown = async (signal) => {
    if (stopping) return;
    stopping = true;
    logger.info(`Received ${signal}; shutting down`);
    const force = setTimeout(() => process.exit(1), 5000);
    force.unref();
    try {
      await running.stop();
    } finally {
      process.exit(0);
    }
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  // Windows: Ctrl+Break and closing the console window
  process.on('SIGBREAK', () => shutdown('SIGBREAK'));
  // scripts/mesh.mjs asks its children to stop over IPC, because Windows has no SIGTERM
  // for child processes (kill() there ends the process without running these handlers).
  process.on('message', (message) => {
    if (message === 'shutdown') shutdown('launcher shutdown');
  });
  process.on('disconnect', () => shutdown('launcher exit'));
} catch (error) {
  logger.error(error.message);
  process.exit(1);
}
