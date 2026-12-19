/**
 * libp2p transport: TCP + Noise (authenticated encryption) + Yamux, mDNS discovery on the LAN,
 * and GossipSub with the parameters from the paper (D=6, Dlo=4, Dhi=12, flood publish, no
 * self-delivery). Messages are signed by the sender's Ed25519 key (StrictSign, the default).
 *
 * Peers on other laptops can also be listed in PEERS as plain host:port pairs, which helps on
 * networks where mDNS/multicast is blocked (common on Windows and campus Wi-Fi).
 */
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { createLibp2p } from 'libp2p';
import { tcp } from '@libp2p/tcp';
import { noise } from '@chainsafe/libp2p-noise';
import { yamux } from '@chainsafe/libp2p-yamux';
import { mdns } from '@libp2p/mdns';
import { identify } from '@libp2p/identify';
import { gossipsub } from '@libp2p/gossipsub';
import { generateKeyPair, privateKeyFromProtobuf, privateKeyToProtobuf } from '@libp2p/crypto/keys';
import { multiaddr } from '@multiformats/multiaddr';
import { ALL_TOPICS } from './transport.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const REDIAL_MS = 10_000;

/** "192.168.1.20:4002" -> /ip4/192.168.1.20/tcp/4002; hostnames -> /dns4/...; multiaddrs pass through. */
export function toMultiaddr(entry) {
  const value = String(entry).trim();
  if (value.startsWith('/')) return multiaddr(value);
  const match = value.match(/^\[?([^\]]+?)\]?:(\d+)$/);
  if (!match) throw new Error(`PEERS entry "${value}" must look like host:port`);
  const [, host, port] = match;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) return multiaddr(`/ip4/${host}/tcp/${port}`);
  if (host.includes(':')) return multiaddr(`/ip6/${host}/tcp/${port}`);
  return multiaddr(`/dns4/${host}/tcp/${port}`);
}

async function loadOrCreateKey(dataDir) {
  const file = path.join(dataDir, 'peer-key.bin');
  if (fs.existsSync(file)) return privateKeyFromProtobuf(fs.readFileSync(file));
  const key = await generateKeyPair('Ed25519');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(file, privateKeyToProtobuf(key), { mode: 0o600 });
  return key;
}

export class Libp2pTransport extends EventEmitter {
  constructor({ listenHost, port, mdns: useMdns, peers, dataDir, logger }) {
    super();
    Object.assign(this, { listenHost, port, useMdns, peers, dataDir, logger });
    this.peerId = null;
    this.node = null;
  }

  async start() {
    const privateKey = await loadOrCreateKey(this.dataDir);
    this.node = await createLibp2p({
      privateKey,
      addresses: { listen: [`/ip4/${this.listenHost}/tcp/${this.port}`] },
      transports: [tcp()],
      connectionEncrypters: [noise()],
      streamMuxers: [yamux()],
      peerDiscovery: this.useMdns ? [mdns({ interval: 10_000 })] : [],
      services: {
        identify: identify(),
        pubsub: gossipsub({
          emitSelf: false,
          floodPublish: true,
          allowPublishToZeroTopicPeers: true,
          D: 6,
          Dlo: 4,
          Dhi: 12,
          Dscore: 0,
          heartbeatInterval: 1000,
        }),
      },
    });
    this.peerId = this.node.peerId.toString();

    const pubsub = this.node.services.pubsub;
    for (const topic of ALL_TOPICS) pubsub.subscribe(topic);
    pubsub.addEventListener('message', (event) => {
      const { topic, data, from } = event.detail;
      let message;
      try {
        message = JSON.parse(decoder.decode(data));
      } catch {
        this.logger?.warn('Ignoring a non-JSON message on', topic);
        return;
      }
      this.emit('message', topic, message, from?.toString() ?? null);
    });

    this.node.addEventListener('peer:connect', (e) => this.emit('peer:connect', e.detail.toString()));
    this.node.addEventListener('peer:disconnect', (e) => this.emit('peer:disconnect', e.detail.toString()));
    this.node.addEventListener('peer:discovery', (e) => {
      const { id } = e.detail;
      if (id.equals(this.node.peerId)) return;
      if (this.node.getConnections(id).length) return;
      this.node.dial(id).catch((error) => this.logger?.debug('mDNS dial failed', id.toString(), error.message));
    });

    this.#dialConfiguredPeers();
    this.redialTimer = setInterval(() => this.#dialConfiguredPeers(), REDIAL_MS);
    this.redialTimer.unref?.();
  }

  #dialConfiguredPeers() {
    if (!this.node || !this.peers?.length) return;
    const connectedAddrs = new Set(this.node.getConnections().map((c) => c.remoteAddr.toString().split('/p2p/')[0]));
    for (const entry of this.peers) {
      let addr;
      try {
        addr = toMultiaddr(entry);
      } catch (error) {
        this.logger?.warn(error.message);
        continue;
      }
      if (connectedAddrs.has(addr.toString())) continue;
      this.node.dial(addr).catch((error) => this.logger?.debug(`Could not reach ${entry}: ${error.message}`));
    }
  }

  async stop() {
    clearInterval(this.redialTimer);
    await this.node?.stop();
  }

  publish(topic, message) {
    if (!this.node) return;
    this.node.services.pubsub
      .publish(topic, encoder.encode(JSON.stringify(message)))
      .catch((error) => this.logger?.debug(`Publish on ${topic} failed: ${error.message}`));
  }

  /** One entry per connected peer. Two nodes that dial each other at once hold two connections. */
  connections() {
    const byPeer = new Map();
    for (const c of this.node?.getConnections() ?? []) {
      const peerId = c.remotePeer.toString();
      if (!byPeer.has(peerId)) byPeer.set(peerId, { peerId, address: c.remoteAddr.toString() });
    }
    return [...byPeer.values()];
  }

  multiaddrs() {
    return (this.node?.getMultiaddrs() ?? []).map(String);
  }
}
