/** Starts a mesh node together with its HTTP API and WebSocket hub. */
import http from 'node:http';
import { createMeshNode } from './node.js';
import { createApp } from './api/server.js';
import { attachWebSocketHub } from './websocket/hub.js';
import { createLogger } from './logger.js';

export async function startServer(config, { transport, modelClient, logger = createLogger(config.nodeId, config.logLevel), db } = {}) {
  const node = createMeshNode(config, { transport, modelClient, logger, db });
  const app = createApp(node, { logger });
  const server = http.createServer(app);
  const hub = attachWebSocketHub(server, node, { logger });

  await new Promise((resolve, reject) => {
    const onError = (error) => {
      server.off('listening', resolve);
      if (error.code === 'EADDRINUSE') {
        reject(new Error(`API port ${config.apiPort} is already in use. Set API_PORT to a free port (see docs/WINDOWS_SETUP.md, "Changing ports").`));
      } else {
        reject(error);
      }
    };
    server.once('error', onError);
    server.listen(config.apiPort, config.host, () => {
      server.off('error', onError);
      resolve();
    });
  });

  try {
    await node.start();
  } catch (error) {
    server.close();
    if (error.code === 'EADDRINUSE' || /EADDRINUSE/.test(error.message)) {
      throw new Error(`P2P port ${config.p2p.port} is already in use. Set P2P_PORT to a free port.`);
    }
    throw error;
  }

  const address = server.address();
  return {
    node,
    server,
    port: address.port,
    async stop() {
      hub.close();
      await new Promise((r) => server.close(r));
      server.closeAllConnections?.();
      await node.stop();
    },
  };
}
