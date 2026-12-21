/**
 * Demonstration scenarios. "live" runs against the real running mesh (and cleans up after
 * itself); "sandbox" runs the same node code on a throwaway in-memory mesh, for situations a
 * two-node planner/executor mesh cannot produce on its own (two writers, controlled delays).
 */
import { meshCallToken } from '../api/auth.js';
import { can } from '../mesh/roles.js';
import { Topics } from '../p2p/transport.js';
import { createSandbox, waitUntil } from './sandbox.js';
import { disagree, fixPlan, overruled } from './agents.js';

const clockText = (clock) => {
  const entries = Object.entries(clock ?? {});
  return entries.length ? entries.map(([n, c]) => `${n} ${c}`).join(' · ') : 'empty (nothing seen yet)';
};

// ---------------------------------------------------------------- live mesh handles

function selfHandle(node) {
  return {
    id: node.config.nodeId,
    name: node.config.nodeName || node.config.nodeId,
    role: node.config.role,
    clock: async () => node.replicator.getClock(),
    findItem: async (sku) => node.db.prepare('SELECT * FROM items WHERE sku = ?').get(sku) ?? null,
    isolate: async (seconds) => node.faults.isolate(seconds, { actor: 'Scenario runner' }),
    heal: async () => node.faults.heal({ actor: 'Scenario runner' }),
    mutate: async (operations) => node.submitMutations(operations, { actor: 'Scenario runner' }),
    statusOf: async (otherId) => node.peersView().find((p) => p.node_id === otherId)?.status ?? 'unknown',
  };
}

function peerHandle(ctx, peer) {
  const base = String(peer.api_url).replace(/\/$/, '');
  const call = async (method, path, body) => {
    const headers = { accept: 'application/json', 'x-operator': 'Scenario runner' };
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (ctx.node.config.apiKey) headers['x-api-key'] = ctx.node.config.apiKey;
    // If the peer has operator sign-in on, this proves the call comes from a node of the same mesh.
    headers.authorization = `Mesh ${meshCallToken(ctx.node.config.mesh.secret)}`;
    let res;
    try {
      res = await ctx.fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(8000) });
    } catch (error) {
      throw new Error(`Cannot reach ${peer.name ?? peer.node_id} at ${base} (${error.cause?.code ?? error.message}).`);
    }
    const data = await res.json().catch(() => null);
    if (!res.ok) throw new Error(`${peer.name ?? peer.node_id} answered ${res.status}: ${data?.error?.message ?? 'no details'}`);
    return data;
  };
  return {
    id: peer.node_id,
    name: peer.name || peer.node_id,
    role: peer.role,
    clock: async () => (await call('GET', '/api/replication')).clock,
    findItem: async (sku) => (await call('GET', `/api/data/items?search=${encodeURIComponent(sku)}`)).rows.find((r) => r.sku === sku) ?? null,
    isolate: (seconds) => call('POST', '/api/faults', { isolate: seconds }),
    heal: () => call('POST', '/api/faults', { heal: true }),
    mutate: (operations) => call('POST', '/api/mutations', { operations }),
    statusOf: async (otherId) => (await call('GET', '/api/peers')).peers.find((p) => p.node_id === otherId)?.status ?? 'unknown',
  };
}

// ---------------------------------------------------------------- 1. partition and heal (live)

const partition = {
  id: 'partition',
  title: 'Network partition and heal',
  where: 'live',
  summary: 'Cuts one node off the real mesh, writes on the executor while they are apart, then reconnects and shows the other node catch up. Adds and then removes a clearly named “Scenario” item.',
  shows: ['Local-first writes during a partition', 'Vector clocks drifting apart', 'Anti-entropy catch-up after the link heals'],
  async run(ctx) {
    const { node } = ctx;
    const code = Date.now().toString(36).slice(-5).toUpperCase();
    const sku = `SCN-${code}`;
    const category = `Scenario ${code}`;
    let writer;
    let observer;

    await ctx.step('Find two connected nodes', async (s) => {
      const self = selfHandle(node);
      const peers = node.peersView().filter((p) => !p.self && p.status === 'online' && p.api_url);
      if (can(node.config.role, 'mutate')) {
        writer = self;
        const other = peers.find((p) => p.role === 'planner') ?? peers[0];
        observer = other ? peerHandle(ctx, other) : null;
      } else {
        const other = peers.find((p) => p.role === 'executor') ?? peers.find((p) => p.role === 'peer');
        writer = other ? peerHandle(ctx, other) : null;
        observer = self;
      }
      if (!writer || !observer) throw new Error('This scenario needs two online nodes, one of which can write (an executor or peer). Start both with "npm run mesh".');
      const [wc, oc] = await Promise.all([writer.clock(), observer.clock()]);
      s.set(`${writer.name} will write; ${observer.name} will be cut off.`);
      s.fact(`${writer.name} clock`, clockText(wc));
      s.fact(`${observer.name} clock`, clockText(oc));
    });

    await ctx.step(`Cut ${observer.name} off from the mesh`, async (s) => {
      await observer.isolate(60);
      ctx.onCleanup(() => observer.heal());
      s.set(`${observer.name} now drops every mesh message it sends or receives, as if its cable were pulled. It reconnects on its own after 60 s at most.`);
      const waited = await waitUntil(async () => (await writer.statusOf(observer.id)) !== 'online', { timeout: 15_000, what: `${writer.name} to notice` }).catch(() => null);
      s.fact(`${writer.name} sees ${observer.name} as`, await writer.statusOf(observer.id));
      if (waited !== null) s.fact('Noticed after', `${(waited / 1000).toFixed(1)} s without heartbeats`);
    });

    let written = false;
    await ctx.step(`Write on ${writer.name} while apart`, async (s) => {
      const result = await writer.mutate([
        { op: 'INSERT', table: 'categories', data: { name: category, description: 'Created by the partition scenario; removed at the end' } },
        { op: 'INSERT', table: 'items', data: { name: `Scenario lamp ${code}`, sku, price: 12, stock: 10, reorder_level: 2, category } },
        { op: 'INSERT', table: 'stock_movements', data: { item_sku: sku, change: 3, reason: 'sale', note: 'Sold during the partition' } },
      ]);
      written = true;
      ctx.onCleanup(async () => {
        if (written) await writer.mutate([{ op: 'DELETE', table: 'items', where: { sku } }, { op: 'DELETE', table: 'categories', where: { name: category } }]);
      });
      s.set(`${writer.name} validated and committed ${result.applied} operations locally. It does not wait for anyone: writes stay available during a partition.`);
      for (const step of result.steps ?? []) s.fact('Committed', step.description);
    });

    await ctx.step(`${observer.name} has not seen the change`, async (s) => {
      const [item, wc, oc] = await Promise.all([observer.findItem(sku), writer.clock(), observer.clock()]);
      if (item) throw new Error(`${observer.name} already has ${sku}, so the partition did not hold.`);
      const gap = (wc[writer.id] ?? 0) - (oc[writer.id] ?? 0);
      s.set(`The replicas have diverged: ${observer.name} is ${gap} change${gap === 1 ? '' : 's'} behind ${writer.name}.`);
      s.fact(`${writer.name} clock`, clockText(wc));
      s.fact(`${observer.name} clock`, clockText(oc));
      s.fact(`${sku} on ${observer.name}`, 'not found');
    });

    let healedAt;
    await ctx.step(`Reconnect ${observer.name}`, async (s) => {
      const status = await observer.heal();
      healedAt = Date.now();
      s.set(`${observer.name} is back on the mesh and asks its peers for everything its clock has not seen (anti-entropy sync).`);
      if (status?.dropped) s.fact('Messages dropped while apart', `${status.dropped.sent} sent, ${status.dropped.received} received`);
    });

    await ctx.step(`${observer.name} catches up`, async (s) => {
      await waitUntil(async () => {
        const [item, wc, oc] = await Promise.all([observer.findItem(sku), writer.clock(), observer.clock()]);
        return item && (oc[writer.id] ?? 0) >= (wc[writer.id] ?? 0);
      }, { timeout: 30_000, interval: 250, what: `${observer.name} to catch up` });
      const [item, wc, oc] = await Promise.all([observer.findItem(sku), writer.clock(), observer.clock()]);
      s.set(`Converged ${((Date.now() - healedAt) / 1000).toFixed(1)} s after reconnecting. Both replicas hold the same row with the same stock.`);
      s.fact(`${sku} on ${observer.name}`, `${item.name}, stock ${item.stock}`);
      s.fact(`${writer.name} clock`, clockText(wc));
      s.fact(`${observer.name} clock`, clockText(oc));
    });

    await ctx.step('Clean up', async (s) => {
      await writer.mutate([{ op: 'DELETE', table: 'items', where: { sku } }, { op: 'DELETE', table: 'categories', where: { name: category } }]);
      written = false;
      await waitUntil(async () => !(await observer.findItem(sku)), { timeout: 20_000, interval: 250, what: 'the clean-up to replicate' });
      s.set(`Deleted the scenario item and category on ${writer.name}; the deletes replicated to ${observer.name}. The ledger keeps the full history.`);
    });
    ctx.outcome(`${observer.name} missed ${writer.name}'s changes while cut off and caught up after reconnecting, with no conflict.`);
  },
};

// ---------------------------------------------------------------- 2. same SKU on two nodes (sandbox)

const sameSku = {
  id: 'same-sku',
  title: 'Two nodes create the same SKU',
  where: 'sandbox',
  summary: 'Two writers, split by a partition, both add an item with SKU LAMP-01. When they reconnect, each refuses the other’s row and records a conflict. One decision, made on one node, then settles it everywhere.',
  shows: ['Validation on every replica', 'Conflicts recorded, not silently overwritten', 'One resolution repairs every node'],
  async run(ctx) {
    let box;
    ctx.onCleanup(() => box?.stop());
    await ctx.step('Start a sandbox mesh with two writers', async (s) => {
      box = await createSandbox([{ id: 'alpha', name: 'Alpha', role: 'peer' }, { id: 'bravo', name: 'Bravo', role: 'peer' }]);
      box.commit('alpha', [{ op: 'INSERT', table: 'categories', data: { name: 'Lighting' } }]);
      await waitUntil(() => box.nodes.bravo.db.prepare('SELECT COUNT(*) AS n FROM categories').get().n === 1, { what: 'Bravo to receive the category' });
      s.set('Two peer nodes on an in-memory network, each with its own database. Both may write. The Lighting category is on both.');
    });
    await ctx.step('Split the network', async (s) => {
      box.network.partition([box.peer('alpha')], [box.peer('bravo')]);
      s.set('Alpha and Bravo can no longer reach each other.');
    });
    await ctx.step('Both add an item with SKU LAMP-01', async (s) => {
      box.commit('alpha', [{ op: 'INSERT', table: 'items', data: { name: 'Desk Lamp', sku: 'LAMP-01', price: 24, category: 'Lighting' } }]);
      box.commit('bravo', [{ op: 'INSERT', table: 'items', data: { name: 'Reading Lamp', sku: 'LAMP-01', price: 19, category: 'Lighting' } }]);
      s.set('Each node validates against its own data, where LAMP-01 is still free, so both writes succeed locally.');
      s.fact('Alpha', 'Desk Lamp, LAMP-01, price 24');
      s.fact('Bravo', 'Reading Lamp, LAMP-01, price 19');
    });
    await ctx.step('Reconnect', async (s) => {
      box.network.heal();
      const conflicts = (n) => n.db.prepare('SELECT COUNT(*) AS n FROM mesh_conflicts').get().n;
      await waitUntil(() => conflicts(box.nodes.alpha) > 0 && conflicts(box.nodes.bravo) > 0, { what: 'both nodes to see the other row' });
      s.set('The nodes exchange what they missed. Each re-validates the other’s insert before applying it.');
    });
    await ctx.step('Each node refuses the duplicate and records a conflict', async (s) => {
      for (const id of ['alpha', 'bravo']) {
        const n = box.nodes[id];
        const row = n.db.prepare("SELECT name FROM items WHERE sku = 'LAMP-01'").get();
        const conflict = n.db.prepare('SELECT peer_id, reason FROM mesh_conflicts').get();
        s.fact(`${n.config.nodeName} keeps`, row.name);
        s.fact(`${n.config.nodeName} refused ${box.nodes[conflict.peer_id]?.config.nodeName ?? conflict.peer_id}'s insert`, conflict.reason);
      }
      const [a, b] = ['alpha', 'bravo'].map((id) => clockText(box.nodes[id].replicator.getClock()));
      s.fact('Clocks', a === b ? `equal on both: ${a}` : `Alpha ${a}; Bravo ${b}`);
      s.set('Nothing was overwritten. Every change was delivered and the clocks agree, but the two replicas now hold different rows for LAMP-01, and both nodes say so.');
    });
    await ctx.step('A person resolves it on Alpha: keep both', async (s) => {
      const alpha = box.nodes.alpha;
      const conflict = alpha.db.prepare('SELECT id FROM mesh_conflicts WHERE resolved = 0').get();
      const detail = alpha.conflictDetail(conflict.id);
      const both = detail.choices.find((c) => c.id === 'both');
      const result = alpha.resolveConflict(conflict.id, { choice: 'both', rename: { target: 'theirs', value: both.suggestion }, actor: 'Scenario runner' });
      s.fact('Choices offered', detail.choices.map((c) => c.label).join(' · '));
      s.fact('Chosen', result.summary);
      s.fact('Repairs sent', String(result.operations));
      s.set(`The Replication page shows both versions and offers these choices. Here the scenario picks "keep both" and gives Bravo's lamp the SKU ${both.suggestion}. The decision travels as repair operations that set the same rows on every node.`);
    });
    await ctx.step('Both nodes end with the same two lamps', async (s) => {
      const lamps = (n) => n.db.prepare("SELECT name || ' ' || sku AS lamp FROM items ORDER BY sku").all().map((r) => r.lamp).join(' · ');
      const open = (n) => n.db.prepare('SELECT COUNT(*) AS n FROM mesh_conflicts WHERE resolved = 0').get().n;
      await waitUntil(() => lamps(box.nodes.alpha) === lamps(box.nodes.bravo) && open(box.nodes.alpha) + open(box.nodes.bravo) === 0, { what: 'the resolution to reach Bravo' });
      s.fact('Alpha holds', lamps(box.nodes.alpha));
      s.fact('Bravo holds', lamps(box.nodes.bravo));
      s.fact('Open conflicts', `${open(box.nodes.alpha)} on Alpha, ${open(box.nodes.bravo)} on Bravo`);
      s.set('Bravo applied the repairs and closed its own conflict for the same rows. Nobody had to resolve it twice.');
    });
    ctx.outcome('A duplicate SKU written during a partition was detected on both nodes, resolved once by a person, and both replicas ended identical.');
  },
};

// ---------------------------------------------------------------- 3. out-of-order delivery (sandbox)

const outOfOrder = {
  id: 'out-of-order',
  title: 'Out-of-order delivery is held back',
  where: 'sandbox',
  summary: 'A category and an item that depends on it are sent in order, but the network delays the category. The receiver holds the item back until the category arrives, then applies both in causal order.',
  shows: ['Causal delivery with vector clocks', 'The hold-back queue', 'No foreign-key failure from reordering'],
  async run(ctx) {
    let box;
    ctx.onCleanup(() => box?.stop());
    await ctx.step('Start a sandbox mesh', async (s) => {
      box = await createSandbox([{ id: 'alpha', name: 'Alpha', role: 'peer' }, { id: 'bravo', name: 'Bravo', role: 'peer' }]);
      s.set('Two peer nodes on an in-memory network that can delay individual messages.');
    });
    await ctx.step('Delay the category on its way to Bravo', async (s) => {
      box.network.delayFor = (from, to, topic, message) => {
        if (from !== box.peer('alpha') || to !== box.peer('bravo')) return 0;
        if (topic === Topics.TRANSACTIONS && message.op?.table === 'categories') return 2500;
        if (topic === Topics.SYNC) return 2500; // catch-up sync must not overtake the delayed message
        return 0;
      };
      s.set('Messages from Alpha to Bravo that carry the new category arrive 2.5 s late.');
    });
    let envelopes;
    await ctx.step('Alpha adds the Garden category, then a Trowel in it', async (s) => {
      envelopes = box.commit('alpha', [
        { op: 'INSERT', table: 'categories', data: { name: 'Garden' } },
        { op: 'INSERT', table: 'items', data: { name: 'Trowel', sku: 'TRW-01', price: 7.5, category: 'Garden' } },
      ]);
      s.set('Alpha commits both and sends them in order. Each carries Alpha’s vector clock.');
      s.fact('Category clock', clockText(envelopes[0].clock));
      s.fact('Item clock', clockText(envelopes[1].clock));
    });
    await ctx.step('The item reaches Bravo first and waits', async (s) => {
      await waitUntil(() => box.nodes.bravo.replicator.holdback.size >= 1, { what: 'the item to be held back' });
      const held = box.nodes.bravo.replicator.holdbackSummary()[0];
      s.set(`The item says it is Alpha’s change ${held.seq}, but Bravo has not seen change ${held.seq - 1}. Applying it now would point at a category Bravo does not have, so it waits in the hold-back queue.`);
      s.fact('Bravo clock', clockText(box.nodes.bravo.replicator.getClock()));
      s.fact('Held back', `${held.operation} ${held.table} (Alpha ${held.seq})`);
      s.fact('Items on Bravo', box.nodes.bravo.db.prepare('SELECT COUNT(*) AS n FROM items').get().n);
    });
    await ctx.step('The category arrives; both apply in causal order', async (s) => {
      await waitUntil(() => box.nodes.bravo.db.prepare("SELECT COUNT(*) AS n FROM items WHERE sku = 'TRW-01'").get().n === 1, { what: 'the item to be applied' });
      const order = box.nodes.bravo.db.prepare('SELECT table_name, status FROM mesh_log ORDER BY seq').all();
      const waited = box.nodes.bravo.db.prepare("SELECT queued_ms FROM replication_metrics WHERE queued_ms IS NOT NULL ORDER BY id DESC LIMIT 1").get()?.queued_ms;
      s.set('As soon as the category is applied, Bravo releases the waiting item. No validation failure, no conflict.');
      s.fact('Applied on Bravo, in order', order.map((r) => `${r.table_name} (${r.status})`).join(' → '));
      if (waited) s.fact('Item waited', `${(waited / 1000).toFixed(1)} s`);
      s.fact('Conflicts', box.nodes.bravo.db.prepare('SELECT COUNT(*) AS n FROM mesh_conflicts').get().n);
    });
    ctx.outcome('A dependent change that arrived early was held back and applied right after the change it depends on.');
  },
};

export const SCENARIOS = [partition, sameSku, outOfOrder, disagree, fixPlan, overruled];
