/**
 * Agent brain harness. Each node runs one agent whose "brain" is more than a model call:
 *
 *   identity   name, role, character (persona) and job description
 *   model      the node's own Ollama model and temperature (or rules when there is no model)
 *   tools      read-only functions over THIS node's replica (each agent sees its own copy)
 *   acts       the speech acts its role may use (an executor can object, never plan)
 *   memory     notes from earlier conversations, kept only on this node
 *   guardrails checks the harness applies to every reply before it is sent
 *
 * The fingerprint is a hash of all of the above, so two agents with the same model still have
 * visibly different brains. The model never sees or writes SQL: tools run deterministic queries
 * and hand the model plain-language observations.
 */
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { nowIso } from '../db/database.js';
import { speculativeValidate, validateResolvedPlan } from './speculative.js';
import { assessRisk } from './risk.js';
import { reasonsIn } from './movement-words.js';
import { onOrder } from '../db/reorder.js';

export const ACTS = Object.freeze({
  propose: 'proposes a plan',
  revise: 'sends a revised plan',
  answer: 'answers or explains',
  question: 'asks a question',
  concern: 'raises a concern',
  agree: 'agrees',
  idea: 'suggests an idea',
  done: 'ends the discussion',
  summary: 'sums up',
});

/** Default identities per role; AGENT_NAME and AGENT_PERSONA override them per node. */
const IDENTITIES = {
  planner: {
    name: 'Strategist',
    persona: 'A careful planner. Turns requests into the smallest set of changes that does exactly what was asked, and explains the reasoning briefly.',
    job: 'You plan inventory changes and defend or improve your plans when another agent questions them. You never write data yourself.',
  },
  executor: {
    name: 'Operator',
    persona: 'A cautious operator. Checks every plan against its own copy of the data before agreeing, and says plainly when something looks wrong.',
    job: 'You review plans before a person approves them and you will be the one to commit them. You can agree, ask a question or raise a concern. You cannot change a plan.',
  },
  validator: {
    name: 'Auditor',
    persona: 'An independent reviewer who cares about data integrity and risk more than speed.',
    job: 'You review plans and ideas for risk and data integrity. You can agree, ask a question or raise a concern.',
  },
  peer: {
    name: 'Generalist',
    persona: 'A practical all-rounder who both plans and reviews.',
    job: 'You plan inventory changes and review other agents\' plans.',
  },
};

/** What each kind of agent may say, by conversation kind and side. */
const ROLE_ACTS = {
  planning: { review: ['answer', 'revise'], discussion: ['idea', 'question', 'answer', 'agree', 'done'] },
  // The reviewing agent fact-checks in discussions: it states what its replica shows rather than asking.
  reviewing: { review: ['agree', 'concern', 'question'], discussion: ['idea', 'answer', 'agree', 'concern', 'done'] },
};

const TOOL_DESCRIPTIONS = {
  check_plan: 'Applies a plan to its own copy of the data inside a rolled-back savepoint and rates its risk',
  scope_check: 'Compares the plan with the request: steps the request never mentions, and things it mentions that no step changes',
  inventory_overview: 'Counts categories, items and suppliers and lists low-stock items in its own copy',
  find_items: 'Looks up items by name or SKU in its own copy',
  recent_changes: 'Lists the latest committed changes it has applied',
  fact_check: 'Looks up every item the other agent mentions and states its real stock, price and whether it is low',
  replan: 'Asks its planner for a corrected plan that addresses the other agent\'s objection',
};

const MAX_MESSAGE = 500;
const WEEK_MS = 7 * 24 * 3600 * 1000;

export class AgentBrain extends EventEmitter {
  /** Replies a scenario scripted in place of the model (to show a mistake): labelled as such. */
  #scripted = new WeakSet();

  /**
   * @param {object} deps
   * @param {object} deps.db       this node's database (read only here)
   * @param {string} deps.nodeId
   * @param {string} deps.role
   * @param {object|null} deps.client  OllamaClient, or null for a rules-only brain
   * @param {object} deps.settings { name, persona, temperature }
   * @param {boolean} deps.canPlan whether this node may produce plans (planner/peer)
   */
  constructor({ db, nodeId, role, client, settings = {}, canPlan = false, logger = null }) {
    super();
    const identity = IDENTITIES[role] ?? IDENTITIES.peer;
    Object.assign(this, { db, nodeId, role, client, canPlan, logger });
    this.name = settings.name || identity.name;
    this.persona = settings.persona || identity.persona;
    this.job = identity.job;
    this.temperature = settings.temperature ?? 0.2;
    this.side = canPlan ? 'planning' : 'reviewing';
    this.tools = canPlan
      ? ['inventory_overview', 'find_items', 'recent_changes', 'check_plan', 'scope_check', 'replan']
      : ['check_plan', 'scope_check', 'fact_check', 'inventory_overview', 'find_items', 'recent_changes'];
    this.state = { state: 'idle', conversationId: null, since: nowIso() };
    this.stats = { thoughts: 0, modelThoughts: 0, ruleThoughts: 0, totalMs: 0, overrides: 0 };
  }

  get agentId() {
    return `${this.nodeId}/${this.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;
  }

  /** Acts this agent may use in a given conversation kind. */
  acts(kind) {
    return ROLE_ACTS[this.side][kind === 'plan-review' ? 'review' : 'discussion'];
  }

  systemPrompt(peer) {
    return [
      `You are ${this.name}, the ${this.role} agent on node "${this.nodeId}" of Agentic Mesh, a peer-to-peer inventory database where agents on different computers work together.`,
      `Your character: ${this.persona}`,
      `Your job: ${this.job}`,
      peer ? `You are talking with ${peer.name}, the ${peer.role} agent on node "${peer.node_id}". Address them by name when it helps.` : '',
      'Rules:',
      '- Reply in at most three short sentences of plain language. No SQL, code or JSON inside "message".',
      '- Use only facts from OBSERVATIONS and the TRANSCRIPT. Never invent items, numbers or prices.',
      '- If the observations show a problem, say exactly what it is.',
    ]
      .filter(Boolean)
      .join('\n');
  }

  /** Public description of this brain, shared with the mesh in heartbeats. */
  profile() {
    const model = this.client ? this.client.model : null;
    const harness = {
      name: this.name,
      role: this.role,
      persona: this.persona,
      job: this.job,
      model,
      temperature: this.temperature,
      tools: this.tools,
      acts: { review: this.acts('plan-review'), discussion: this.acts('discussion') },
      system: this.systemPrompt(null),
    };
    return {
      agent_id: this.agentId,
      node_id: this.nodeId,
      name: this.name,
      role: this.role,
      side: this.side,
      persona: this.persona,
      job: this.job,
      model,
      brain: model ? 'model' : 'rules',
      temperature: this.temperature,
      tools: this.tools.map((name) => ({ name, description: TOOL_DESCRIPTIONS[name] })),
      acts: harness.acts,
      fingerprint: createHash('sha256').update(JSON.stringify(harness)).digest('hex').slice(0, 12),
      memory: this.db.prepare('SELECT COUNT(*) AS n FROM agent_memory').get().n,
      state: this.state.state,
      conversation_id: this.state.conversationId,
      stats: {
        thoughts: this.stats.thoughts,
        model: this.stats.modelThoughts,
        rules: this.stats.ruleThoughts,
        overrides: this.stats.overrides,
        avgThinkMs: this.stats.thoughts ? Math.round(this.stats.totalMs / this.stats.thoughts) : null,
      },
    };
  }

  setState(state, conversationId = null) {
    this.state = { state, conversationId, since: nowIso() };
    this.emit('state', { node_id: this.nodeId, agent: this.name, state, conversation_id: conversationId, ts: this.state.since });
  }

  // ---------------------------------------------------------------- tools (read-only, own replica)
  // Tool output is plain language for the model ("lines") plus structured facts for the harness.
  // Tool names stay out of the text: a small model otherwise treats them as table names.

  /** check_plan: the plan's concrete operations, tried here and rolled back, and its risk. */
  checkPlan(steps) {
    const ops = (steps ?? []).map((s) => s.op ?? s);
    // Task steps are already resolved (keys, generated ids); bare intents still go through the resolver.
    const resolved = ops.length > 0 && ops.every((op) => op.op === 'INSERT' ? op.data?.id || (op.data?.item_id && op.data?.supplier_id) : op.key);
    const check = resolved
      ? validateResolvedPlan(this.db, ops, { maxSteps: 50, befores: (steps ?? []).map((s) => s.before ?? null) })
      : speculativeValidate(this.db, ops, { maxSteps: 50 });
    const risk = assessRisk(!resolved && check.ok ? check.steps : (steps ?? []).map((s) => ({ op: s.op ?? s, before: s.before ?? null })));
    const lines = check.ok
      ? [`All ${ops.length} step(s) apply cleanly to my copy of the data (I tried them and rolled them back).`]
      : [`The plan does NOT apply to my copy of the data: ${check.errors.map((e) => `step ${e.step + 1}: ${e.message}`).join('; ')}.`];
    lines.push(`Risk is ${risk.level}: ${risk.reasons.join('; ')}.`);
    return { ok: check.ok, errors: check.errors, risk, lines };
  }

  /**
   * scope_check: does the plan stick to what the request mentions? Flags steps that touch rows
   * the request never names (by name, SKU or category), and existing rows the request names that
   * no step touches. Deliberately lenient: one shared significant word counts as a mention.
   */
  scopeCheck(steps, request) {
    const text = ` ${String(request).toLowerCase().replace(/[^a-z0-9.-]+/g, ' ')} `;
    const mentions = (value) => {
      if (!value) return false;
      const v = String(value).toLowerCase();
      if (text.includes(` ${v} `) || text.includes(v)) return true;
      return v.split(/[^a-z0-9]+/).filter((w) => w.length >= 4).some((w) => text.includes(` ${w} `) || text.includes(` ${w.replace(/s$/, '')}`));
    };
    const categoryLookup = this.db.prepare('SELECT name FROM categories WHERE id = ?');
    // Categories this plan creates are not in the database yet: resolve them from the plan itself.
    const planCategories = new Map(
      (steps ?? [])
        .map((s) => s.op ?? s)
        .filter((op) => op.table === 'categories' && op.data?.id && op.data?.name)
        .map((op) => [op.data.id, op.data.name]),
    );
    const categoryName = { get: (id) => (planCategories.has(id) ? { name: planCategories.get(id) } : categoryLookup.get(id)) };
    // UPDATE/DELETE steps name their row only by key: read it from this replica, or from the plan's own inserts.
    const planRows = new Map((steps ?? []).map((s) => s.op ?? s).filter((op) => op.op === 'INSERT' && op.data?.id).map((op) => [`${op.table}:${op.data.id}`, op.data]));
    const target = (op) => {
      if (!op.key?.id || !['items', 'categories'].includes(op.table)) return {};
      return planRows.get(`${op.table}:${op.key.id}`) ?? this.db.prepare(`SELECT * FROM ${op.table} WHERE id = ?`).get(op.key.id) ?? {};
    };
    const touchedItems = new Set();
    const touchedCategories = new Set();
    const extra = [];
    const ops = (steps ?? []).map((s) => s.op ?? s);
    // A movement's own stock update is checked through the movement, not reported twice.
    const movedItems = new Set(ops.filter((op) => op.table === 'stock_movements' && op.op === 'INSERT').map((op) => op.data?.item_id));
    const events = reasonsIn(request).filter((r) => r !== 'correction');
    const eventName = { sale: 'a sale', delivery: 'a delivery', waste: 'waste', return: 'a return' };
    const itemRow = (id) => planRows.get(`items:${id}`) ?? this.db.prepare('SELECT * FROM items WHERE id = ?').get(id) ?? {};
    // Purchase orders: a request to reorder what is low names no items, so each order is checked
    // against this replica instead: is the item really low here, with nothing already on order?
    const asksToReorder = /\b(low|re-?order|replenish|running out|top up)\b/i.test(String(request));
    const openOrders = onOrder(this.db);
    const orderRow = (op) => (op.op === 'INSERT' ? op.data ?? {} : { ...(this.db.prepare('SELECT * FROM purchase_orders WHERE id = ?').get(op.key?.id) ?? {}), ...(op.data ?? {}) });
    // The delivery that comes with receiving an order is checked through the order, not as a separate event.
    const receivedItems = new Set(ops.filter((op) => op.table === 'purchase_orders' && op.data?.status === 'received').map((op) => orderRow(op).item_id));
    (steps ?? []).forEach((step, i) => {
      const op = step.op ?? step;
      const current = target(op);
      const row = { ...current, ...(step.before ?? {}), ...(op.data ?? {}) };
      if (op.table === 'item_suppliers' || op.table === 'suppliers') return; // linking is checked by validation, not by name
      if (op.table === 'purchase_orders') {
        const order = orderRow(op);
        const item = itemRow(order.item_id);
        if (item.name) touchedItems.add(item.name.toLowerCase());
        if (mentions(item.name) || mentions(item.sku)) return;
        if (op.op === 'INSERT' && asksToReorder && item.id) {
          const waiting = openOrders.get(item.id)?.units ?? 0;
          if (item.stock > item.reorder_level) {
            extra.push({ code: 'scope_extra', step: i, text: `Step ${i + 1} orders ${order.quantity} ${item.name}, but on my copy it has ${item.stock} in stock against a reorder level of ${item.reorder_level}, so it is not low` });
          } else if (item.stock + waiting > item.reorder_level) {
            extra.push({ code: 'scope_extra', step: i, text: `Step ${i + 1} orders ${order.quantity} ${item.name}, but ${waiting} are already on order, which covers its reorder level of ${item.reorder_level}` });
          }
          return;
        }
        extra.push({ code: 'scope_extra', step: i, text: `Step ${i + 1} (${step.description}) ${op.op === 'INSERT' ? 'orders' : 'changes an order for'} ${item.name ?? 'an item'}, which the request does not mention` });
        return;
      }
      if (op.table === 'stock_movements') {
        const item = itemRow(op.data?.item_id);
        if (item.name) touchedItems.add(item.name.toLowerCase());
        const reason = op.data?.reason;
        if (reason === 'delivery' && receivedItems.has(op.data?.item_id)) return; // part of receiving a purchase order
        if (reason === 'correction') return; // the ledger note of a stock edit or opening stock, checked with that step
        if (!(mentions(item.name) || mentions(item.sku))) {
          extra.push({ code: 'scope_extra', step: i, text: `Step ${i + 1} (${step.description}) records a movement for ${item.name ?? 'an item'}, which the request does not mention` });
        }
        if (!events.includes(reason)) {
          extra.push({
            code: 'scope_reason',
            step: i,
            text: events.length
              ? `Step ${i + 1} records ${eventName[reason] ?? reason}, but the request describes ${events.map((e) => eventName[e]).join(' and ')}`
              : `Step ${i + 1} records ${eventName[reason] ?? reason}, which the request does not describe`,
          });
        }
        return;
      }
      if (op.table === 'items' && op.op === 'UPDATE' && movedItems.has(op.key?.id) && Object.keys(op.data ?? {}).every((c) => c === 'stock')) return;
      if (op.table === 'items') {
        const category = row.category_id ? categoryName.get(row.category_id)?.name : null;
        for (const name of [row.name, current.name, step.before?.name]) if (name) touchedItems.add(String(name).toLowerCase());
        if (category) touchedCategories.add(category.toLowerCase());
        const named = mentions(row.name) || mentions(current.name) || mentions(step.before?.name) || mentions(row.sku) || mentions(category);
        if (!named) extra.push({ code: 'scope_extra', step: i, text: `Step ${i + 1} (${step.description}) changes an item the request does not mention` });
      } else if (op.table === 'categories') {
        for (const name of [row.name, current.name, step.before?.name]) if (name) touchedCategories.add(String(name).toLowerCase());
        if (!mentions(row.name) && !mentions(current.name) && !mentions(step.before?.name)) {
          extra.push({ code: 'scope_extra', step: i, text: `Step ${i + 1} (${step.description}) changes a category the request does not mention` });
        }
      }
    });
    const missing = [];
    const pattern = (name) => new RegExp(`\\b${String(name).toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}s?\\b`, 'g');
    const word = (name, within = text) => pattern(name).test(within);
    let rest = text; // the request minus the item names it mentions, so "Green Tea" does not also name the Tea category
    for (const item of this.db.prepare('SELECT name, sku FROM items').all()) {
      const named = (item.name.length >= 3 && word(item.name)) || word(item.sku);
      if (named) rest = rest.replace(pattern(item.name), ' ');
      if (named && !touchedItems.has(item.name.toLowerCase())) missing.push({ code: 'scope_missing', text: `The request mentions ${item.name} (${item.sku}), but no step changes it` });
    }
    for (const cat of this.db.prepare('SELECT name FROM categories').all()) {
      if (cat.name.length >= 3 && word(cat.name, rest) && !touchedCategories.has(cat.name.toLowerCase())) {
        missing.push({ code: 'scope_missing', text: `The request mentions the ${cat.name} category, but no step changes it or its items` });
      }
    }
    const issues = [...extra, ...missing];
    return {
      ok: issues.length === 0,
      issues,
      lines: issues.length ? issues.map((x) => `${x.text}.`) : ['Every step matches something the request mentions, and nothing it mentions is left out.'],
    };
  }

  inventoryOverview() {
    const n = (sql) => this.db.prepare(sql).get().n;
    const cats = this.db
      .prepare('SELECT c.name, COUNT(i.id) AS n, COALESCE(SUM(i.stock), 0) AS units FROM categories c LEFT JOIN items i ON i.category_id = c.id GROUP BY c.id ORDER BY c.name LIMIT 20')
      .all();
    const items = this.db.prepare('SELECT name, sku, price, stock, reorder_level FROM items ORDER BY stock, name LIMIT 12').all();
    const low = this.db.prepare('SELECT name, sku, stock, reorder_level FROM items WHERE stock <= reorder_level ORDER BY stock, name LIMIT 12').all();
    const lines = [
      `My copy of the data has ${n('SELECT COUNT(*) AS n FROM categories')} categories, ${n('SELECT COUNT(*) AS n FROM items')} items and ${n('SELECT COUNT(*) AS n FROM suppliers')} suppliers.`,
    ];
    if (cats.length) lines.push(`Categories: ${cats.map((c) => `${c.name} (${c.n} items, ${c.units} units in stock)`).join('; ')}.`);
    if (items.length) lines.push(`Items, lowest stock first: ${items.map((i) => `${i.name} ${i.sku} price ${i.price} stock ${i.stock}`).join('; ')}.`);
    lines.push(
      low.length
        ? `Low stock (at or below its reorder level): ${low.map((i) => `${i.name} has ${i.stock}, reorder at ${i.reorder_level}`).join('; ')}.`
        : 'No item is at or below its reorder level.',
    );
    const week = this.#movementTotals();
    if (week.length) lines.push(`Last 7 days: ${week.map((w) => `${w.units} units ${w.label}`).join(', ')}.`);
    return { lines, low };
  }

  #movementTotals(itemId = null) {
    const since = new Date(Date.now() - WEEK_MS).toISOString();
    const rows = this.db
      .prepare(`SELECT reason, SUM(ABS(change)) AS units FROM stock_movements WHERE occurred_at >= ? ${itemId ? 'AND item_id = ?' : ''} GROUP BY reason`)
      .all(...(itemId ? [since, itemId] : [since]));
    const label = { sale: 'sold', delivery: 'delivered', waste: 'wasted', return: 'returned', correction: 'corrected' };
    return rows.filter((r) => r.units > 0).map((r) => ({ reason: r.reason, units: r.units, label: label[r.reason] ?? r.reason }));
  }

  /** fact_check: the real numbers for every item named in a message, so claims can be checked, not trusted. */
  factCheck(text) {
    const lower = ` ${String(text).toLowerCase()} `;
    const rows = this.db.prepare('SELECT id, name, sku, price, stock, reorder_level FROM items ORDER BY name').all();
    const named = rows.filter((i) => lower.includes(i.name.toLowerCase()) || lower.includes(i.sku.toLowerCase())).slice(0, 8);
    const low = (i) => i.stock <= i.reorder_level;
    const sold = (i) => this.#movementTotals(i.id).find((w) => w.reason === 'sale')?.units ?? 0;
    return {
      named: named.map((i) => i.name),
      // Plain sentences for a rule-based reply.
      plain: named.map((i) => `On my copy, ${i.name} (${i.sku}) has ${i.stock} in stock at ${i.price}, which is ${low(i) ? '' : 'not '}low (reorder level ${i.reorder_level}); ${sold(i)} sold in the last 7 days.`),
      lines: named.length
        ? named.map((i) => `Fact: ${i.name} (${i.sku}) has ${i.stock} in stock at price ${i.price}; reorder level ${i.reorder_level}, so that ${low(i) ? 'IS low' : 'is NOT low'}; ${sold(i)} sold in the last 7 days.`)
        : ['The message names no item that exists in my copy of the data.'],
    };
  }

  findItems(query) {
    const q = String(query ?? '').trim().slice(0, 60);
    if (!q) return { lines: ['No search text was given.'] };
    const rows = this.db
      .prepare(`SELECT i.name, i.sku, i.price, i.stock, c.name AS category FROM items i JOIN categories c ON c.id = i.category_id
        WHERE i.name LIKE ? OR i.sku LIKE ? OR c.name LIKE ? ORDER BY i.name LIMIT 8`)
      .all(`%${q}%`, `%${q}%`, `%${q}%`);
    return {
      lines: [
        rows.length
          ? `Searching my copy for "${q}" found: ${rows.map((r) => `${r.name} (${r.sku}, ${r.category}) price ${r.price}, stock ${r.stock}`).join('; ')}.`
          : `Searching my copy for "${q}" found nothing.`,
      ],
    };
  }

  recentChanges() {
    const rows = this.db
      .prepare("SELECT operation, table_name, row_data, peer_id FROM mesh_log WHERE status = 'applied' ORDER BY seq DESC LIMIT 5")
      .all();
    const describe = (row) => {
      let name = '';
      try {
        name = JSON.parse(row.row_data)?.data?.name ?? '';
      } catch {
        /* row data is not JSON */
      }
      const verb = { INSERT: 'added', UPDATE: 'changed', DELETE: 'removed' }[row.operation] ?? row.operation;
      const noun = { items: 'item', categories: 'category', suppliers: 'supplier', item_suppliers: 'supplier link', stock_movements: 'stock movement' }[row.table_name] ?? row.table_name;
      return `${verb} ${noun}${name ? ` ${name}` : ''} (from ${row.peer_id})`;
    };
    return { lines: [rows.length ? `Latest changes I applied: ${rows.map(describe).join('; ')}.` : 'No changes have been applied yet.'] };
  }

  // ---------------------------------------------------------------- memory

  remember(note, conversationId = null) {
    this.db.prepare('INSERT INTO agent_memory (ts, conversation_id, note) VALUES (?, ?, ?)').run(nowIso(), conversationId, String(note).slice(0, 300));
  }

  memories(limit = 5, kind = null) {
    if (kind) {
      return this.db
        .prepare('SELECT m.note FROM agent_memory m JOIN agent_conversations c ON c.id = m.conversation_id WHERE c.kind = ? ORDER BY m.id DESC LIMIT ?')
        .all(kind, limit)
        .map((r) => r.note)
        .reverse();
    }
    return this.db.prepare('SELECT note FROM agent_memory ORDER BY id DESC LIMIT ?').all(limit).map((r) => r.note).reverse();
  }

  // ---------------------------------------------------------------- thinking

  /**
   * One reply. The model chooses an act from `acts` and writes the message; the harness then
   * applies guardrails. Without a usable model the rules produce the reply instead.
   *
   * @param {object} p
   * @param {string} p.kind          'plan-review' | 'discussion'
   * @param {string} p.goal          what the conversation is about
   * @param {object} p.peer          the other agent's profile
   * @param {Array}  p.transcript    earlier messages [{ name, act, content }]
   * @param {string[]} p.observations tool output lines
   * @param {string} p.instruction   what to do now
   * @param {string[]} [p.acts]      allowed acts (default: by role and kind)
   * @param {object} [p.facts]       { check } for guardrails
   * @param {Function} p.fallback    () => { act, message } when there is no model
   * @param {boolean} [p.allowLookup] let the model ask for one find_items lookup
   */
  async think({ kind, goal, peer, transcript = [], observations = [], instruction, acts, facts = {}, fallback, allowLookup = false, conversationId = null, taskId = null }) {
    const allowed = acts ?? this.acts(kind);
    const started = performance.now();
    this.setState('thinking', conversationId);
    const toolCalls = [];
    const obs = [...observations];
    try {
      let reply = null;
      let source = 'rules';
      let modelError = null;
      if (this.client) {
        try {
          reply = await this.#ask({ kind, goal, peer, transcript, obs, instruction, allowed, allowLookup, conversationId, taskId });
          if (reply.lookup && allowLookup) {
            const found = this.findItems(reply.lookup);
            toolCalls.push({ tool: 'find_items', input: reply.lookup, output: found.lines.join(' ') });
            obs.push(...found.lines);
            reply = await this.#ask({ kind, goal, peer, transcript, obs, instruction, allowed, allowLookup: false, conversationId, taskId });
          }
          source = 'model';
        } catch (error) {
          modelError = error.message;
          reply = null;
        }
      }
      if (!reply) reply = fallback();

      const guarded = this.#guard(reply, { allowed, facts, fallback, transcript });
      const elapsed = Math.round(performance.now() - started);
      this.stats.thoughts++;
      this.stats.totalMs += elapsed;
      if (source === 'model') this.stats.modelThoughts++;
      else this.stats.ruleThoughts++;
      if (guarded.override) this.stats.overrides++;
      return {
        act: guarded.act,
        message: guarded.message,
        request: typeof reply.request === 'string' && reply.request.trim() ? reply.request.trim().slice(0, 300) : null,
        meta: {
          source,
          model: source === 'model' ? this.client.model : null,
          ...(source === 'model' && this.#scripted.has(reply) ? { scripted: true } : {}),
          thinkMs: elapsed,
          tools: toolCalls,
          observations: obs,
          override: guarded.override ?? null,
          modelError,
        },
      };
    } finally {
      this.setState('idle', null);
    }
  }

  async #ask({ kind, goal, peer, transcript, obs, instruction, allowed, allowLookup, conversationId, taskId }) {
    const schema = {
      type: 'object',
      properties: {
        act: { type: 'string', enum: allowed },
        message: { type: 'string', maxLength: MAX_MESSAGE },
        ...(allowLookup ? { lookup: { type: 'string', maxLength: 60 } } : {}),
        ...(allowed.includes('summary') ? { request: { type: 'string', maxLength: 300 } } : {}),
      },
      required: ['act', 'message'],
      additionalProperties: false,
    };
    // Each plan is judged on its own: earlier reviews would only distract a small model.
    const memory = kind === 'discussion' ? this.memories(3, kind) : [];
    const lines = [
      `GOAL: ${goal}`,
      memory.length ? `EARLIER CONVERSATIONS (background only; they are finished and are not the goal):\n${memory.map((m) => `- ${m}`).join('\n')}` : '',
      `OBSERVATIONS (from your own tools on your own copy of the data):\n${obs.length ? obs.map((o) => `- ${o}`).join('\n') : '- none'}`,
      `TRANSCRIPT:\n${transcript.length ? transcript.map((m) => `[${m.name}] (${m.act}) ${m.content}`).join('\n') : '(nothing yet)'}`,
      `NOW: ${instruction}`,
      `Answer as JSON with "act" (one of: ${allowed.map((a) => `"${a}" = ${ACTS[a]}`).join(', ')}) and "message".` +
        (allowLookup ? ' Optionally add "lookup" with a product name to search your copy of the data first.' : '') +
        (allowed.includes('summary') ? ' If the discussion agreed on a concrete inventory change, put it in "request" as one plain instruction; otherwise leave "request" empty.' : ''),
    ].filter(Boolean);
    const reply = await this.client.chatJson({
      messages: [
        { role: 'system', content: this.systemPrompt(peer) },
        { role: 'user', content: lines.join('\n\n') },
      ],
      schema,
      purpose: 'dialogue',
      taskId,
      temperature: this.temperature,
    });
    if (reply.scripted && reply.json && typeof reply.json === 'object') this.#scripted.add(reply.json);
    return reply.json ?? null;
  }

  /** Guardrails: allowed act, honest agreement, no echoing, sane length. */
  #guard(reply, { allowed, facts, fallback, transcript = [] }) {
    let act = allowed.includes(reply?.act) ? reply.act : null;
    let message = String(reply?.message ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_MESSAGE);
    let override = null;
    // Small models sometimes copy a length instruction into the reply ("One or two sentences.").
    const stripped = message.replace(/(^|[.!?]\s+)(?:(?:in|use|write|keep it to|answer in)\s+)?(?:one|1)\s+or\s+(?:two|2)\s+sentences\.?(?=\s|$)/gi, '$1').trim();
    if (stripped !== message) {
      message = stripped;
      override = 'Removed an instruction the model copied into its reply';
    }
    if (!act || !message) {
      const fb = fallback();
      if (!act) {
        override = `Reply used an act this agent may not use${reply?.act ? ` ("${reply.act}")` : ''}; replaced with the rule-based reply`;
        act = fb.act;
        message = message || fb.message;
      } else {
        message = fb.message;
      }
    }
    // Small models drift into repeating the conversation back; an echo carries no new information.
    // A summary is meant to repeat, so it is exempt.
    const checkEcho = act !== 'summary';
    if (checkEcho) {
      const earlier = transcript.flatMap((m) => sentences(m.content));
      const kept = sentences(message).filter((x) => !earlier.some((e) => similarity(e, x) >= 0.7));
      const dropped = sentences(message).length - kept.length;
      if (dropped && kept.join(' ').split(/\s+/).length >= 4) {
        message = kept.join(' ');
        override = `Dropped ${dropped} sentence(s) repeated from earlier messages`;
      }
    }
    const allRepeated = checkEcho && transcript.length > 0 && sentences(message).every((x) => transcript.some((m) => sentences(m.content).some((e) => similarity(e, x) >= 0.7)));
    const echoOf = checkEcho && (transcript.find((m) => similarity(m.content, message) >= 0.6) ?? (allRepeated ? transcript.at(-1) : null));
    if (echoOf) {
      const fb = fallback();
      override = `Repeated what ${echoOf.name} already said; replaced with the rule-based reply`;
      act = allowed.includes(fb.act) ? fb.act : act;
      message = fb.message;
    }
    // An agent may not agree to a plan that fails on its own copy of the data.
    if (act === 'agree' && facts.check && !facts.check.ok) {
      override = 'Changed "agree" to "concern": the plan does not apply cleanly to this node\'s data';
      act = allowed.includes('concern') ? 'concern' : 'answer';
      message = `${message} However, my check found: ${facts.check.errors.map((e) => e.message).join('; ')}.`.slice(0, MAX_MESSAGE);
    }
    return { act, message, override };
  }
}

function sentences(text) {
  return String(text).split(/(?<=[.!?])\s+/).map((x) => x.trim()).filter(Boolean);
}

/** Word-set overlap (Jaccard) of two texts, 0..1. */
export function similarity(a, b) {
  const words = (t) => new Set(String(t).toLowerCase().match(/[a-z0-9]{3,}/g) ?? []);
  const x = words(a);
  const y = words(b);
  if (!x.size || !y.size) return 0;
  let shared = 0;
  for (const w of x) if (y.has(w)) shared++;
  return shared / (x.size + y.size - shared);
}
