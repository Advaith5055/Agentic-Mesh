/**
 * Transport interface shared by the real libp2p transport and the in-memory one used in tests.
 *
 *   start(), stop()
 *   publish(topic, message)          JSON-serialisable message to every subscribed peer
 *   on('message', (topic, message, fromPeerId) => {})
 *   on('peer:connect' | 'peer:disconnect', (peerId) => {})
 *   connections() -> [{ peerId, address }]
 *   peerId, multiaddrs()
 */
import { EventEmitter } from 'node:events';

export const Topics = Object.freeze({
  TRANSACTIONS: 'mesh:transactions',
  SYNC: 'mesh:sync',
  CONTROL: 'mesh:control',
  // Extension: agent-to-agent dialogue (conversations, messages, thinking state).
  AGENTS: 'mesh:agents',
});

export const ALL_TOPICS = Object.values(Topics);

/**
 * In-memory network for deterministic multi-node tests. Supports partitions and per-message
 * delays (to reproduce reordering, like the paper's netem experiments).
 */
export class MemoryNetwork {
  constructor() {
    this.nodes = new Map();
    this.blocked = new Set();
    this.delayFor = () => 0;
  }

  #pair(a, b) {
    return [a, b].sort().join('|');
  }

  connected(a, b) {
    return !this.blocked.has(this.#pair(a, b));
  }

  attach(transport) {
    for (const other of this.nodes.values()) {
      if (this.connected(other.peerId, transport.peerId)) {
        other.emit('peer:connect', transport.peerId);
        transport.emit('peer:connect', other.peerId);
      }
    }
    this.nodes.set(transport.peerId, transport);
  }

  detach(transport) {
    this.nodes.delete(transport.peerId);
    for (const other of this.nodes.values()) other.emit('peer:disconnect', transport.peerId);
  }

  /** Splits the network into groups of peer ids; nodes in different groups cannot talk. */
  partition(...groups) {
    const groupOf = new Map();
    groups.forEach((g, i) => g.forEach((id) => groupOf.set(id, i)));
    for (const a of this.nodes.keys()) {
      for (const b of this.nodes.keys()) {
        if (a >= b) continue;
        const apart = groupOf.get(a) !== groupOf.get(b);
        const key = this.#pair(a, b);
        if (apart && !this.blocked.has(key)) {
          this.blocked.add(key);
          this.nodes.get(a).emit('peer:disconnect', b);
          this.nodes.get(b).emit('peer:disconnect', a);
        }
      }
    }
  }

  heal() {
    const pairs = [...this.blocked];
    this.blocked.clear();
    for (const key of pairs) {
      const [a, b] = key.split('|');
      this.nodes.get(a)?.emit('peer:connect', b);
      this.nodes.get(b)?.emit('peer:connect', a);
    }
  }

  deliver(from, topic, message) {
    for (const [peerId, node] of this.nodes) {
      if (peerId === from || !this.connected(from, peerId)) continue;
      const copy = structuredClone(message);
      const delay = this.delayFor(from, peerId, topic, message) ?? 0;
      const send = () => {
        if (this.nodes.has(peerId) && this.connected(from, peerId)) node.emit('message', topic, copy, from);
      };
      if (delay > 0) setTimeout(send, delay);
      else setImmediate(send);
    }
  }
}

export class MemoryTransport extends EventEmitter {
  constructor(network, peerId) {
    super();
    this.network = network;
    this.peerId = peerId;
  }

  async start() {
    this.network.attach(this);
  }

  async stop() {
    this.network.detach(this);
  }

  publish(topic, message) {
    this.network.deliver(this.peerId, topic, message);
  }

  connections() {
    return [...this.network.nodes.keys()]
      .filter((id) => id !== this.peerId && this.network.connected(id, this.peerId))
      .map((peerId) => ({ peerId, address: `memory://${peerId}` }));
  }

  multiaddrs() {
    return [`memory://${this.peerId}`];
  }
}
