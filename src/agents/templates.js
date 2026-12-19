/**
 * Template cache: routine, stylized requests are turned into operations with regular expressions
 * in a few milliseconds, without calling the model (Section V, "fast path" for prompts).
 * A template only fires when the target it names actually exists, otherwise the request goes to
 * the model, which can handle the wording more flexibly.
 */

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

export const TEMPLATES = [
  {
    name: 'set-item-field',
    pattern: new RegExp(`^(?:set|update|change|make)\\s+(?:the\\s+)?(stock|quantity|qty|inventory|price)\\s+(?:of|for)\\s+(.+?)\\s+(?:to|=)\\s+(?:rs\\.?|₹|\\$)?${NUM}$`, 'i'),
    build(db, m) {
      const where = itemWhere(db, m[2]);
      if (!where) return null;
      const field = m[1].toLowerCase() === 'price' ? 'price' : 'stock';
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
    pattern: new RegExp(`^(?:restock|add)\\s+${NUM}\\s+(?:more\\s+)?(?:units?\\s+|pcs\\s+|pieces\\s+)?(?:of\\s+|to\\s+)?(.+)$`, 'i'),
    build(db, m) {
      const where = itemWhere(db, m[2]);
      if (!where) return null;
      return { summary: `Add ${m[1]} units to ${where.sku}`, operations: [{ op: 'UPDATE', table: 'items', where, data: { stock: { $add: num(m[1]) } } }] };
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
