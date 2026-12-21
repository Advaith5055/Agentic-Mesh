/**
 * Template cache: routine, stylized requests are turned into operations with regular expressions
 * in a few milliseconds, without calling the model (Section V, "fast path" for prompts).
 * A template only fires when the target it names actually exists, otherwise the request goes to
 * the model, which can handle the wording more flexibly.
 */
import { reorderSuggestions } from '../db/reorder.js';

/** A drafted reorder covers at most this many items, most urgent first, so the plan stays reviewable. */
const MAX_REORDER_ITEMS = 12;

const NUM = '([0-9][0-9,]*(?:\\.[0-9]+)?)';
const num = (s) => Number(String(s).replace(/,/g, ''));
const clean = (s) => String(s).trim().replace(/^["'“”]|["'“”.]$/g, '').trim();

/** Finds a unique item by SKU or exact name; returns a `where` object or null. */
function itemWhere(db, target) {
  const t = clean(target);
  if (db.prepare('SELECT 1 FROM items WHERE sku = ? COLLATE NOCASE').get(t)) return { sku: t };
  const byName = db.prepare('SELECT sku FROM items WHERE name = ? COLLATE NOCASE').all(t);
  return byName.length === 1 ? { sku: byName[0].sku } : null;
}

/** Compound requests ("X and Y", lists, notes in brackets) are left to the model. */
const COMPOUND = /\b(and|then|also|plus|with)\b|[,;()&]/i;
const simpleName = (s) => {
  const name = clean(s);
  return name && name.length <= 80 && !COMPOUND.test(name) ? name : null;
};

const exists = (db, table, name) => Boolean(db.prepare(`SELECT 1 FROM ${table} WHERE name = ? COLLATE NOCASE`).get(clean(name)));

const hasOpenOrder = (db, sku) =>
  Boolean(db.prepare("SELECT 1 FROM purchase_orders o JOIN items i ON i.id = o.item_id WHERE i.sku = ? COLLATE NOCASE AND o.status = 'ordered'").get(sku));

export const TEMPLATES = [
  {
    name: 'reorder-low-stock',
    // "reorder everything that is low on stock", "draft purchase orders for low stock items", "order more of the items running low"
    pattern: /^(?:please\s+)?(?:re-?order|order|restock|replenish|top up|(?:draft|raise|place|create)\s+(?:purchase\s+)?orders?\s+for)\s+(?:more\s+of\s+)?(?:all\s+|every\s+|everything\s+)?(?:the\s+)?(?:items?\s+|products?\s+|stock\s+)?(?:that(?:'s|\s+is|\s+are)\s+|which\s+(?:is|are)\s+)?(?:running\s+)?low(?:[\s-](?:on\s+|in\s+)?stock)?(?:\s+items?)?$/i,
    build(db) {
      const all = reorderSuggestions(db);
      const chosen = all.slice(0, MAX_REORDER_ITEMS);
      if (!chosen.length) return { summary: 'Nothing needs ordering: every low item already has enough on order.', operations: [] };
      const rest = all.length - chosen.length;
      return {
        summary: `Order more of ${chosen.length} low item${chosen.length === 1 ? '' : 's'}: ${chosen.map((s) => `${s.quantity} ${s.name}`).join(', ')}${rest ? ` (${rest} more are low and can follow in a second request)` : ''}`,
        operations: chosen.map((s) => ({ op: 'INSERT', table: 'purchase_orders', data: { item_sku: s.sku, quantity: s.quantity, ...(s.supplier ? { supplier: s.supplier } : {}) } })),
      };
    },
  },
  {
    name: 'place-order',
    // "order 24 Oat Drink 1L", "order 24 units of OAT-01 from Northfield Dairy"
    pattern: new RegExp(`^(?:order|re-?order|buy|purchase)\\s+${NUM}\\s+(?:more\\s+)?(?:units?\\s+(?:of\\s+)?|x\\s+)?(.+?)(?:\\s+from\\s+(.+))?$`, 'i'),
    build(db, m) {
      const where = itemWhere(db, m[2]);
      if (!where) return null;
      const supplier = m[3] ? clean(m[3]) : null;
      if (supplier && !exists(db, 'suppliers', supplier)) return null;
      return {
        summary: `Order ${m[1]} units of ${where.sku}${supplier ? ` from ${supplier}` : ''}`,
        operations: [{ op: 'INSERT', table: 'purchase_orders', data: { item_sku: where.sku, quantity: num(m[1]), ...(supplier ? { supplier } : {}) } }],
      };
    },
  },
  {
    name: 'close-order',
    // "receive the order for Oat Drink 1L", "cancel the order of OAT-01", "the order for Oat Drink 1L arrived"
    pattern: /^(?:(receive|cancel)\s+(?:the\s+)?(?:purchase\s+)?orders?\s+(?:for|of)\s+(.+)|(?:the\s+)?(?:purchase\s+)?orders?\s+(?:for|of)\s+(.+?)\s+(?:has\s+|have\s+|was\s+|were\s+|is\s+)?(arrived|came in|been received|received|been cancelled|cancelled|canceled))$/i,
    build(db, m) {
      const where = itemWhere(db, m[2] ?? m[3]);
      if (!where || !hasOpenOrder(db, where.sku)) return null;
      const cancel = /cancel/i.test(m[1] ?? m[4]);
      return {
        summary: cancel ? `Cancel the open order for ${where.sku}` : `Receive the open order for ${where.sku}`,
        operations: [{ op: 'UPDATE', table: 'purchase_orders', where: { item_sku: where.sku, status: 'ordered' }, data: { status: cancel ? 'cancelled' : 'received' } }],
      };
    },
  },
  {
    name: 'set-item-field',
    pattern: new RegExp(`^(?:set|update|change|make)\\s+(?:the\\s+)?(stock|quantity|qty|inventory|price|reorder level|reorder point)\\s+(?:of|for)\\s+(.+?)\\s+(?:to|=)\\s+(?:rs\\.?|₹|\\$)?${NUM}$`, 'i'),
    build(db, m) {
      const where = itemWhere(db, m[2]);
      if (!where) return null;
      const word = m[1].toLowerCase();
      const field = word === 'price' ? 'price' : word.startsWith('reorder') ? 'reorder_level' : 'stock';
      return { summary: `Set ${field} of ${where.sku} to ${m[3]}`, operations: [{ op: 'UPDATE', table: 'items', where, data: { [field]: num(m[3]) } }] };
    },
  },
  {
    name: 'adjust-item-field',
    pattern: new RegExp(`^(increase|raise|add to|reduce|decrease|lower|cut)\\s+(?:the\\s+)?(price|stock)\\s+(?:of|for)\\s+(.+?)\\s+by\\s+(?:rs\\.?|₹|\\$)?${NUM}\\s*(%|percent)?$`, 'i'),
    build(db, m) {
      const where = itemWhere(db, m[3]);
      if (!where) return null;
      const down = /reduce|decrease|lower|cut/i.test(m[1]);
      const amount = num(m[4]);
      const field = m[2].toLowerCase();
      const change = m[5] ? { $mul: down ? 1 - amount / 100 : 1 + amount / 100 } : { $add: down ? -amount : amount };
      return { summary: `${down ? 'Lower' : 'Raise'} ${field} of ${where.sku} by ${m[4]}${m[5] ? '%' : ''}`, operations: [{ op: 'UPDATE', table: 'items', where, data: { [field]: change } }] };
    },
  },
  {
    name: 'restock',
    pattern: new RegExp(`^(restock|add|receive[d]?|got)\\s+${NUM}\\s+(?:more\\s+)?(?:units?\\s+|pcs\\s+|pieces\\s+)?(?:of\\s+|to\\s+)?(.+)$`, 'i'),
    build(db, m) {
      const where = itemWhere(db, m[3]);
      if (!where) return null;
      const reason = /^add$/i.test(m[1]) ? 'correction' : 'delivery';
      return {
        summary: reason === 'delivery' ? `Record a delivery of ${m[2]} units of ${where.sku}` : `Add ${m[2]} units to ${where.sku}`,
        operations: [{ op: 'INSERT', table: 'stock_movements', data: { item_sku: where.sku, change: num(m[2]), reason } }],
      };
    },
  },
  {
    name: 'record-movement',
    // "sold 3 green tea", "record a sale of 3 TEA-01", "log waste of 2 oat milk", "2 oat milk were returned"
    pattern: new RegExp(`^(?:(?:we\\s+)?(sold)|(?:record|log)\\s+(?:an?\\s+)?(sale|delivery|waste|return)\\s+of)\\s+${NUM}\\s+(?:units?\\s+|x\\s+)?(?:of\\s+)?(.+)$`, 'i'),
    build(db, m) {
      const where = itemWhere(db, m[4]);
      if (!where) return null;
      const reason = m[1] ? 'sale' : m[2].toLowerCase();
      const sign = reason === 'sale' || reason === 'waste' ? -1 : 1;
      return {
        summary: `Record ${reason === 'waste' ? 'waste' : `a ${reason}`} of ${m[3]} units of ${where.sku}`,
        operations: [{ op: 'INSERT', table: 'stock_movements', data: { item_sku: where.sku, change: sign * num(m[3]), reason } }],
      };
    },
  },
  {
    name: 'movement-after',
    pattern: new RegExp(`^${NUM}\\s+(?:units?\\s+(?:of\\s+)?)?(.+?)\\s+(?:were|was|got)\\s+(sold|delivered|wasted|spoiled|thrown away|returned)$`, 'i'),
    build(db, m) {
      const where = itemWhere(db, m[2]);
      if (!where) return null;
      const reason = { sold: 'sale', delivered: 'delivery', wasted: 'waste', spoiled: 'waste', 'thrown away': 'waste', returned: 'return' }[m[3].toLowerCase()];
      const sign = reason === 'sale' || reason === 'waste' ? -1 : 1;
      return {
        summary: `Record ${reason === 'waste' ? 'waste' : `a ${reason}`} of ${m[1]} units of ${where.sku}`,
        operations: [{ op: 'INSERT', table: 'stock_movements', data: { item_sku: where.sku, change: sign * num(m[1]), reason } }],
      };
    },
  },
  {
    name: 'add-category',
    pattern: /^(?:add|create)\s+(?:a\s+)?(?:new\s+)?category\s+(?:called\s+|named\s+)?(.+?)(?:\s+(?:described as|with description)\s+(.+))?$/i,
    build(db, m) {
      const name = simpleName(m[1]);
      if (!name || exists(db, 'categories', name) || (m[2] && COMPOUND.test(m[2]))) return null;
      const data = { name };
      if (m[2]) data.description = clean(m[2]);
      return { summary: `Create category ${name}`, operations: [{ op: 'INSERT', table: 'categories', data }] };
    },
  },
  {
    name: 'add-supplier',
    pattern: /^(?:add|create)\s+(?:a\s+)?(?:new\s+)?supplier\s+(?:called\s+|named\s+)?(.+?)(?:\s*(?:,|with)\s*(?:email|contact)\s+(\S+@\S+))?$/i,
    build(db, m) {
      const name = simpleName(m[1]);
      if (!name || exists(db, 'suppliers', name)) return null;
      const data = { name };
      if (m[2]) data.contact_email = clean(m[2]);
      return { summary: `Create supplier ${name}`, operations: [{ op: 'INSERT', table: 'suppliers', data }] };
    },
  },
  {
    name: 'delete-item',
    pattern: /^(?:delete|remove)\s+(?:the\s+)?(?:item|product)\s+(.+)$/i,
    build(db, m) {
      const where = itemWhere(db, m[1]);
      if (!where) return null;
      return { summary: `Delete item ${where.sku}`, operations: [{ op: 'DELETE', table: 'items', where }] };
    },
  },
  {
    name: 'delete-named',
    pattern: /^(?:delete|remove)\s+(?:the\s+)?(category|supplier)\s+(.+)$/i,
    build(db, m) {
      const table = m[1].toLowerCase() === 'category' ? 'categories' : 'suppliers';
      const name = clean(m[2]);
      if (!exists(db, table, name)) return null;
      return { summary: `Delete ${m[1].toLowerCase()} ${name}`, operations: [{ op: 'DELETE', table, where: { name } }] };
    },
  },
];

/** @returns {{ template: string, summary: string, operations: object[] } | null} */
export function matchTemplate(db, prompt) {
  const text = String(prompt).trim().replace(/\s+/g, ' ').replace(/[.!]+$/, '');
  for (const template of TEMPLATES) {
    const m = text.match(template.pattern);
    if (!m) continue;
    const plan = template.build(db, m);
    if (plan) return { template: template.name, ...plan };
  }
  return null;
}
