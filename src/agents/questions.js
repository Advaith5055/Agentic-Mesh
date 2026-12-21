/**
 * Questions. A request that only asks something must never become a change to the data.
 *
 *  - answerQuestion: common questions are answered straight from this node's replica, with exact
 *    numbers and no model call ("How many items are in each category?", "What is low on stock?").
 *  - isQuestionOnly: any other question still goes to the model for its wording, but the planner
 *    drops every operation the model proposes for it (see planner.js).
 *
 * Both are deliberately conservative: a request that also asks for a change ("Can you add…",
 * "What if we set…") is not treated as a question and is planned as usual.
 */
import { onOrder } from '../db/reorder.js';

// How a question starts. "Do …", "Count …" and the like are left out: they are often instructions.
// Anything else that ends with "?" also counts as asking.
const ASKS = /^(?:how (?:many|much)|how is|how are|what(?:'s| is| are| was| were| did| does| do)?|which|who(?:'s| is| are)?|whose|when|where|why|is|are|list|show(?: me)?|tell me|give me|can you (?:tell|show|list|give)|could you (?:tell|show|list|give)|please (?:tell|show|list))\b/i;

// Wording that asks for a change, in its usual forms ("add", "adding", "added").
const forms = (stems) => stems.map((s) => `${s}(?:s|es|d|ed|ing)?`).join('|');
const CHANGES = new RegExp(
  `\\b(?:${forms(['add', 'creat', 'create', 'insert', 'set', 'chang', 'change', 'updat', 'update', 'edit', 'renam', 'rename', 'delet', 'delete', 'remov', 'remove', 'drop', 'dropp', 'increas', 'increase', 'decreas', 'decrease', 'rais', 'raise', 'lower', 'reduc', 'reduce', 'doubl', 'double', 'halv', 'halve', 'mak', 'make', 'mark', 'mov', 'move', 'link', 'unlink', 'assign', 'record', 'sell', 'deliver', 'arriv', 'arrive', 'receiv', 'receive', 'restock', 'cancel', 'cancell', 'replac', 'replace', 'discount', 'import'])}|sold|put|cut|new)\\b` +
    '|\\b(?:place|draft) (?:an? |the )?orders?\\b|\\border (?!level)\\d|\\border(?:ing)? (?:more|some|\\d)',
  'i',
);
// Ways of asking about what happened, which use change words without asking for a change.
const ASKED_ABOUT = /\b(?:did we|have we|has it been|was|were|got|is|are|it was) (?:sell|sold|selling|waste|wasted|receive|received|deliver|delivered|order|ordered|cancelled|added|changed|removed|deleted)\b|\bon order\b|\breorder levels?\b|\bwhen was .+ (?:added|changed|created)\b/gi;

/** True when the request only asks a question and asks for no change. */
export function isQuestionOnly(prompt) {
  const text = normal(prompt);
  if (!text) return false;
  if (!ASKS.test(text) && !text.endsWith('?')) return false;
  if (/^(?:what if|what about|how about|why don'?t we|is it ok to|can we|could we|should we|shall we)\b/i.test(text)) return false;
  return !CHANGES.test(text.replace(ASKED_ABOUT, ' '));
}

const normal = (prompt) => String(prompt).trim().replace(/\s+/g, ' ');
const strip = (s) => String(s).trim().replace(/^(?:the|our|a|an)\s+/i, '').replace(/["'“”?.!]+/g, '').trim();
const plural = (n, word, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;
const money = (n) => Number(n).toFixed(2);
const list = (parts) => (parts.length <= 1 ? parts.join('') : `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`);

/** One item by SKU, exact name, or a name that only one item contains. */
function findItem(db, phrase) {
  const t = strip(phrase).replace(/\s+(?:left|in stock|do we have|are there|have we got)$/i, '').trim();
  if (!t || t.length > 80) return null;
  const exact = db.prepare('SELECT * FROM items WHERE sku = ? COLLATE NOCASE OR name = ? COLLATE NOCASE').all(t, t);
  if (exact.length === 1) return exact[0];
  const singular = t.replace(/(?:es|s)$/i, '');
  const like = db.prepare("SELECT * FROM items WHERE name LIKE '%' || ? || '%' COLLATE NOCASE").all(singular.length >= 3 ? singular : t);
  return like.length === 1 ? like[0] : null;
}

function lowItems(db) {
  const orders = onOrder(db);
  return db
    .prepare('SELECT id, name, sku, stock, reorder_level FROM items WHERE stock <= reorder_level ORDER BY stock - reorder_level, name')
    .all()
    .map((i) => ({ ...i, on_order: orders.get(i.id)?.units ?? 0 }));
}

function sinceFor(word, now) {
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  if (word === 'yesterday') {
    const from = new Date(start);
    from.setDate(from.getDate() - 1);
    return { from, to: start, label: 'yesterday' };
  }
  if (word === 'today') return { from: start, to: null, label: 'today' };
  const from = new Date(start);
  from.setDate(from.getDate() - 6);
  return { from, to: null, label: 'in the last 7 days' };
}

const QUESTIONS = [
  {
    name: 'answer-items-per-category',
    pattern: /^(?:how many (?:items|products)(?: are there| do we have)? (?:are )?(?:in|per|for|by) (?:each|every|per)? ?categor(?:y|ies)|(?:show|list|give)(?: me)? (?:the )?(?:number of )?(?:items|products) (?:in|per|by) (?:each )?categor(?:y|ies)|how many (?:items|products) does each category have|what is the (?:item|product) count (?:per|by|for each) category)\b/i,
    answer(db) {
      const rows = db
        .prepare('SELECT c.name, COUNT(i.id) AS items, COALESCE(SUM(i.stock), 0) AS units FROM categories c LEFT JOIN items i ON i.category_id = c.id GROUP BY c.id ORDER BY items DESC, c.name')
        .all();
      if (!rows.length) return 'There are no categories yet.';
      const total = rows.reduce((n, r) => n + r.items, 0);
      return `${plural(total, 'item')} in ${plural(rows.length, 'category', 'categories')}: ${list(rows.map((r) => `${r.name} ${r.items}`))}.`;
    },
  },
  {
    name: 'answer-low-stock',
    pattern: /^(?:what|which)(?: items?| products?)?(?: is| are)? (?:low|running low|running out|below (?:their|the) reorder levels?|at or below (?:their|the) reorder levels?)\b|^(?:what|which)(?: items?)?(?: is| are)? low on stock\b|^(?:what|which) items? (?:need|needs|should we) (?:re)?order(?:ing)?\b|^what needs (?:re)?order(?:ing)?\b|^(?:show|list)(?: me)? (?:the )?(?:low[- ]stock|low) items\b|^(?:are|is) (?:there )?(?:any(?:thing| items?)?|something) (?:low|running low)\b/i,
    answer(db) {
      const low = lowItems(db);
      if (!low.length) return 'No item is at or below its reorder level.';
      const covered = low.filter((i) => i.stock + i.on_order > i.reorder_level).length;
      const parts = low.map((i) => `${i.name} (${i.sku}) ${i.stock} of ${i.reorder_level}${i.on_order ? `, ${i.on_order} on order` : ''}`);
      return `${plural(low.length, 'item is', 'items are')} at or below the reorder level: ${list(parts)}.${covered ? ` ${plural(covered, 'of them has', 'of them have')} enough on order.` : ''}`;
    },
  },
  {
    name: 'answer-open-orders',
    pattern: /^(?:what|which)(?: items?| orders?)? (?:is|are) on order\b|^(?:what|which) orders? (?:are|is) (?:open|pending|outstanding|still open)\b|^(?:show|list)(?: me)? (?:the |all )?(?:open|pending|outstanding) (?:purchase )?orders\b|^(?:are|is) (?:there )?(?:any )?(?:open|pending|outstanding) (?:purchase )?orders?\b|^how many (?:open |pending |outstanding )?(?:purchase )?orders (?:are|is) (?:open|pending|outstanding|there)\b/i,
    answer(db) {
      const rows = db
        .prepare("SELECT i.name, i.sku, o.quantity, s.name AS supplier FROM purchase_orders o JOIN items i ON i.id = o.item_id LEFT JOIN suppliers s ON s.id = o.supplier_id WHERE o.status = 'ordered' ORDER BY o.ordered_at, i.name")
        .all();
      if (!rows.length) return 'There are no open orders.';
      return `${plural(rows.length, 'order is', 'orders are')} open: ${list(rows.map((r) => `${r.quantity} ${r.name} (${r.sku})${r.supplier ? ` from ${r.supplier}` : ''}`))}.`;
    },
  },
  {
    name: 'answer-counts',
    pattern: /^how many (items|products|categories|suppliers)(?: are there| do we have| have we got| in total| altogether| exist)?$/i,
    answer(db, m) {
      const what = m[1].toLowerCase();
      if (what === 'categories') {
        const names = db.prepare('SELECT name FROM categories ORDER BY name').all().map((r) => r.name);
        return names.length ? `There ${names.length === 1 ? 'is' : 'are'} ${plural(names.length, 'category', 'categories')}: ${list(names)}.` : 'There are no categories yet.';
      }
      if (what === 'suppliers') {
        const names = db.prepare('SELECT name FROM suppliers ORDER BY name').all().map((r) => r.name);
        return names.length ? `There ${names.length === 1 ? 'is' : 'are'} ${plural(names.length, 'supplier')}: ${list(names)}.` : 'There are no suppliers yet.';
      }
      const { n, units } = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(stock), 0) AS units FROM items').get();
      const categories = db.prepare('SELECT COUNT(*) AS n FROM categories').get().n;
      return `There ${n === 1 ? 'is' : 'are'} ${plural(n, 'item')} in ${plural(categories, 'category', 'categories')}, with ${plural(units, 'unit')} in stock.`;
    },
  },
  {
    name: 'answer-sales',
    pattern: /^(?:what|how much|how many(?: items| units)?) (?:did we sell|have we sold|was sold|were sold|got sold|did we waste|was wasted|have we wasted)(?: (today|yesterday|this week|in the last (?:7|seven) days|over the last week))?$/i,
    answer(db, m, now) {
      const waste = /wast/i.test(m[0]);
      const window = sinceFor((m[1] ?? 'this week').toLowerCase(), now);
      const rows = db
        .prepare(`SELECT i.name, -SUM(sm.change) AS units FROM stock_movements sm JOIN items i ON i.id = sm.item_id
          WHERE sm.reason = ? AND sm.occurred_at >= ? ${window.to ? 'AND sm.occurred_at < ?' : ''}
          GROUP BY i.id ORDER BY units DESC, i.name`)
        .all(waste ? 'waste' : 'sale', window.from.toISOString(), ...(window.to ? [window.to.toISOString()] : []));
      const verb = waste ? 'wasted' : 'sold';
      if (!rows.length) return `Nothing was ${verb} ${window.label}.`;
      const total = rows.reduce((n, r) => n + r.units, 0);
      const top = rows.slice(0, 8).map((r) => `${r.units} ${r.name}`);
      return `${plural(total, 'unit')} of ${plural(rows.length, 'item')} ${rows.length === 1 && total === 1 ? 'was' : 'were'} ${verb} ${window.label}: ${list(top)}${rows.length > 8 ? `, and ${rows.length - 8} more` : ''}.`;
    },
  },
  {
    name: 'answer-item-suppliers',
    pattern: /^(?:who supplies|who sells us|which suppliers? (?:supply|supplies|sells?|carr(?:y|ies))|what suppliers? (?:supply|supplies|sells?)|who is the supplier (?:of|for)|what is the supplier (?:of|for)) (.+)$/i,
    answer(db, m) {
      const item = findItem(db, m[1]);
      if (!item) return null;
      const names = db.prepare('SELECT s.name FROM item_suppliers x JOIN suppliers s ON s.id = x.supplier_id WHERE x.item_id = ? ORDER BY s.name').all(item.id).map((r) => r.name);
      return names.length ? `${item.name} (${item.sku}) comes from ${list(names)}.` : `${item.name} (${item.sku}) has no supplier linked.`;
    },
  },
  {
    name: 'answer-item-price',
    pattern: /^(?:what(?:'s| is) the price (?:of|for)|how much (?:is|does|do)|what does|what do) (.+?)(?: cost| costs| sell for| go for)?$/i,
    answer(db, m) {
      const item = findItem(db, m[1]);
      return item ? `${item.name} (${item.sku}) costs ${money(item.price)}.` : null;
    },
  },
  {
    name: 'answer-item-stock',
    pattern: /^(?:how many|how much) (.+?) (?:do we have|have we got|is left|are left|is there|are there|is in stock|are in stock|in stock|left)$|^(?:what(?:'s| is) the stock (?:of|for|level of)|what(?:'s| is) the reorder level (?:of|for)|how is (?:the )?stock (?:of|for)|(?:is|are) (?:we|there) (?:low|short) on) (.+)$/i,
    answer(db, m) {
      const item = findItem(db, m[1] ?? m[2]);
      if (!item) return null;
      const order = onOrder(db).get(item.id)?.units ?? 0;
      const state = item.stock <= item.reorder_level ? 'at or below' : 'above';
      return `${item.name} (${item.sku}): ${plural(item.stock, 'unit')} in stock, ${state} its reorder level of ${item.reorder_level}${order ? `, with ${order} on order` : ''}.`;
    },
  },
];

/**
 * A deterministic answer, or null when the question is not one of the forms above (or names an
 * item that cannot be found unambiguously).
 * @returns {{ template: string, summary: string, operations: [] } | null}
 */
export function answerQuestion(db, prompt, { now = new Date() } = {}) {
  const text = normal(prompt).replace(/[?.!]+$/, '').trim();
  if (!isQuestionOnly(prompt)) return null;
  for (const q of QUESTIONS) {
    const m = text.match(q.pattern);
    if (!m) continue;
    const summary = q.answer(db, m, now);
    if (summary) return { template: q.name, summary, operations: [] };
  }
  return null;
}
