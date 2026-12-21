/**
 * Live updates for the dashboards on ws://<node>/ws. Messages are { type, payload, ts } with
 * type one of: hello, task, activity, peers, ledger, model.
 */
import { WebSocketServer } from 'ws';

export function attachWebSocketHub(server, node, { logger }) {
  const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 64 * 1024 });

  wss.on('connection', (socket, req) => {
    if (node.config.apiKey) {
      const url = new URL(req.url, 'http://localhost');
      if (url.searchParams.get('apiKey') !== node.config.apiKey && !isAllowedOrigin(req, node.config)) {
        socket.close(4401, 'API key required');
        return;
      }
    }
    // With operator sign-in on, the live feed needs the same session as the API.
    if (node.auth?.required()) {
      const token = new URL(req.url, 'http://localhost').searchParams.get('token');
      if (!node.auth.verify(token)) {
        socket.close(4401, 'Sign in required');
        return;
      }
    }
    socket.isAlive = true;
    socket.on('pong', () => {
      socket.isAlive = true;
    });
    socket.on('error', (error) => logger.debug('WebSocket client error', error.message));
    send(socket, 'hello', { status: node.status(), peers: node.peersView() });
  });

  const pingTimer = setInterval(() => {
    for (const socket of wss.clients) {
      if (!socket.isAlive) {
        socket.terminate();
        continue;
      }
      socket.isAlive = false;
      socket.ping();
    }
  }, 15_000);
  pingTimer.unref?.();

  node.events.on('broadcast', (type, payload) => {
    const data = JSON.stringify({ type, payload, ts: new Date().toISOString() });
    for (const socket of wss.clients) {
      if (socket.readyState === socket.OPEN) socket.send(data);
    }
  });

  return {
    close: () => {
      clearInterval(pingTimer);
      for (const socket of wss.clients) socket.terminate();
      wss.close();
    },
    clientCount: () => wss.clients.size,
  };
}

function send(socket, type, payload) {
  socket.send(JSON.stringify({ type, payload, ts: new Date().toISOString() }));
}

function isAllowedOrigin(req, config) {
  return Boolean(req.headers.origin && config.cors.includes(req.headers.origin));
}
