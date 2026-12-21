/**
 * Peer directory built from heartbeats on mesh:control.
 *
 * Status of a peer:
 *   online        heartbeat seen within PEER_ONLINE_MS and a live connection
 *   reconnecting  connection lost or heartbeats late, but seen within PEER_OFFLINE_MS
 *   offline       not seen for longer than PEER_OFFLINE_MS
 */
import { EventEmitter } from 'node:events';
import { nowIso, parseJson } from '../db/database.js';

export class PeerDirectory extends EventEmitter {
  constructor({ db, nodeId, onlineAfterMs = 12_000, offlineAfterMs = 30_000, logger }) {
    super();
    Object.assign(this, { db, nodeId, onlineAfterMs, offlineAfterMs, logger });
    this.peers = new Map();
    this.connectedPeerIds = new Set();
    this.lastStatus = new Map();
    for (const row of db.prepare('SELECT * FROM peers').all()) {
      if (row.node_id === nodeId) continue;
      this.peers.set(row.node_id, { ...row, info: parseJson(row.info, {}), lastSeenMs: Date.parse(row.last_seen) });
    }
    this.upsert = db.prepare(`INSERT INTO peers (node_id, peer_id, name, role, api_url, info, first_seen, last_seen)
      VALUES (@node_id, @peer_id, @name, @role, @api_url, @info, @ts, @ts)
      ON CONFLICT(node_id) DO UPDATE SET peer_id = excluded.peer_id, name = excluded.name, role = excluded.role,
        api_url = excluded.api_url, info = excluded.info, last_seen = excluded.last_seen`);
  }

  start(intervalMs = 2000) {
    this.timer = setInterval(() => this.sweep(), intervalMs);
    this.timer.unref?.();
  }

  stop() {
    clearInterval(this.timer);
  }

  handleHeartbeat(message, fromPeerId) {
    if (!message?.node_id || message.node_id === this.nodeId) return;
    const ts = nowIso();
    const info = {
      clock: message.clock ?? {},
      counts: message.counts ?? {},
      model: message.model ?? null,
      connections: message.connections ?? [],
      holdback: message.holdback ?? 0,
      uptimeS: message.uptime_s ?? null,
      version: message.version ?? null,
      multiaddrs: message.multiaddrs ?? [],
      agent: message.agent ?? null,
    };
    const existing = this.peers.get(message.node_id);
    if (existing && existing.peer_id && fromPeerId && existing.peer_id !== fromPeerId && this.#status(existing) === 'online') {
      this.logger?.warn(`Two nodes claim NODE_ID "${message.node_id}". Give each node a unique NODE_ID.`);
    }
    const peer = {
      node_id: message.node_id,
      peer_id: message.peer_id ?? fromPeerId,
      name: message.name ?? message.node_id,
      role: message.role ?? 'peer',
      api_url: message.api_url ?? null,
      info,
      first_seen: existing?.first_seen ?? ts,
      last_seen: ts,
      lastSeenMs: Date.now(),
    };
    this.peers.set(peer.node_id, peer);
    this.upsert.run({ ...peer, info: JSON.stringify(info), ts });
    this.sweep();
  }

  connectionOpened(peerId) {
    this.connectedPeerIds.add(peerId);
    this.sweep();
  }

  connectionClosed(peerId) {
    this.connectedPeerIds.delete(peerId);
    this.sweep();
  }

  #status(peer) {
    const age = Date.now() - (peer.lastSeenMs ?? 0);
    if (age > this.offlineAfterMs) return 'offline';
    const connected = !peer.peer_id || this.connectedPeerIds.has(peer.peer_id);
    if (age > this.onlineAfterMs || !connected) return 'reconnecting';
    return 'online';
  }

  sweep() {
    for (const peer of this.peers.values()) {
      const status = this.#status(peer);
      const previous = this.lastStatus.get(peer.node_id);
      if (status !== previous) {
        this.lastStatus.set(peer.node_id, status);
        this.emit('change', { node_id: peer.node_id, role: peer.role, name: peer.name, status, previous: previous ?? null });
      }
    }
  }

  list() {
    return [...this.peers.values()]
      .map((p) => ({
        node_id: p.node_id,
        peer_id: p.peer_id,
        name: p.name,
        role: p.role,
        api_url: p.api_url,
        status: this.#status(p),
        last_seen: p.last_seen,
        first_seen: p.first_seen,
        ...p.info,
      }))
      .sort((a, b) => a.node_id.localeCompare(b.node_id));
  }

  online(roles) {
    return this.list().filter((p) => p.status === 'online' && (!roles || roles.includes(p.role)));
  }

  /** Preferred executor first, then any online executor, then any online all-in-one peer. */
  findExecutor(preferred = '') {
    const candidates = this.online(['executor', 'peer']);
    return (
      candidates.find((p) => p.node_id === preferred)?.node_id ??
      candidates.find((p) => p.role === 'executor')?.node_id ??
      candidates.find((p) => p.role === 'peer')?.node_id ??
      null
    );
  }

  findPlanner() {
    const candidates = this.online(['planner', 'peer']);
    return candidates.find((p) => p.role === 'planner')?.node_id ?? candidates[0]?.node_id ?? null;
  }
}
