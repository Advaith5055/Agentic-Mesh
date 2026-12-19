/**
 * Prompt templates and context selection for the planner model. Written for a small model
 * (qwen2.5-coder:1.5b): short rules, a compact schema, two examples, and only the rows that the
 * request is likely to be about.
 */
import { PLANNER_SCHEMA_TEXT } from '../db/schema.js';

export const PLAN_SCHEMA = {
  type: 'object',
  properties: {
    summary: { type: 'string' },
    operations: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          op: { type: 'string', enum: ['INSERT', 'UPDATE', 'DELETE'] },
          table: { type: 'string', enum: ['categories', 'items', 'suppliers', 'item_suppliers'] },
          data: { type: 'object' },
          where: { type: 'object' },
        },
        required: ['op', 'table'],
      },
    },
  },
  required: ['summary', 'operations'],
};

export const PLANNER_SYSTEM_PROMPT = `You convert inventory requests into JSON database operations. You never write SQL.

Tables:
${PLANNER_SCHEMA_TEXT}

Reply with JSON only: {"summary": "<one short sentence>", "operations": [ ... ]}
Each operation is {"op": "INSERT"|"UPDATE"|"DELETE", "table": "<table>", "data": {...}, "where": {...}}

Rules:
- INSERT uses "data". UPDATE uses "where" and "data". DELETE uses "where".
- In "where", find items by "sku", and categories and suppliers by "name".
- Give an item's category by name: "category": "<category name>".
- If a category or supplier does not exist yet, INSERT it before the rows that use it.
- For relative changes write {"$mul": 1.1} (10% more) or {"$add": -5} (5 less).
- Prices are numbers greater than 0. Stock is a whole number, 0 or more.
- If the request only asks a question or needs no change, answer it in "summary" and return "operations": [].
- Do not invent ids. Do not include id or created_at.`;

const EXAMPLES = [
  {
    user: 'Existing data:\nCategories: Beverages\nSuppliers: none\nItems (sku: name, price, stock): TEA-01: Green Tea, 4.5, 10\n\nRequest: Add a Snacks category with Salted Peanuts (SKU NUT-01) at 2.99, 40 in stock, and make green tea 10% cheaper',
    assistant: {
      summary: 'Create Snacks with Salted Peanuts and lower the price of Green Tea by 10%.',
      operations: [
        { op: 'INSERT', table: 'categories', data: { name: 'Snacks' } },
        { op: 'INSERT', table: 'items', data: { name: 'Salted Peanuts', sku: 'NUT-01', price: 2.99, stock: 40, category: 'Snacks' } },
        { op: 'UPDATE', table: 'items', where: { sku: 'TEA-01' }, data: { price: { $mul: 0.9 } } },
      ],
    },
  },
  {
    user: 'Existing data:\nCategories: Beverages\nSuppliers: Acme Foods\nItems (sku: name, price, stock): TEA-01: Green Tea, 4.5, 10\n\nRequest: Which supplier do we have?',
    assistant: { summary: 'There is one supplier: Acme Foods.', operations: [] },
  },
];

const MAX_ITEMS = 40;

/** Builds the "Existing data" block: all categories/suppliers (capped) and relevant items. */
export function buildContext(db, prompt) {
  const categories = db.prepare('SELECT name FROM categories ORDER BY name LIMIT 60').all().map((r) => r.name);
  const suppliers = db.prepare('SELECT name FROM suppliers ORDER BY name LIMIT 40').all().map((r) => r.name);
  const totalItems = db.prepare('SELECT COUNT(*) AS n FROM items').get().n;

  let items;
  if (totalItems <= MAX_ITEMS) {
    items = db.prepare('SELECT sku, name, price, stock FROM items ORDER BY name').all();
  } else {
    // Prefer items whose name or SKU shares a word with the request, then the most recent ones.
    const words = [...new Set(String(prompt).toLowerCase().match(/[a-z0-9][a-z0-9-]{2,}/g) ?? [])].slice(0, 12);
    const relevant = words.length
      ? db
          .prepare(
            `SELECT sku, name, price, stock FROM items WHERE ${words.map(() => '(lower(name) LIKE ? OR lower(sku) LIKE ?)').join(' OR ')} LIMIT ${MAX_ITEMS}`,
          )
          .all(...words.flatMap((w) => [`%${w}%`, `%${w}%`]))
      : [];
    const seen = new Set(relevant.map((r) => r.sku));
    const recent = db
      .prepare(`SELECT sku, name, price, stock FROM items ORDER BY created_at DESC LIMIT ${MAX_ITEMS}`)
      .all()
      .filter((r) => !seen.has(r.sku));
    items = [...relevant, ...recent].slice(0, MAX_ITEMS);
  }

  const itemText = items.length ? items.map((i) => `${i.sku}: ${i.name}, ${i.price}, ${i.stock}`).join('; ') : 'none';
  const more = totalItems > items.length ? ` (showing ${items.length} of ${totalItems})` : '';
  return {
    text: `Categories: ${categories.join(', ') || 'none'}\nSuppliers: ${suppliers.join(', ') || 'none'}\nItems (sku: name, price, stock)${more}: ${itemText}`,
    counts: { categories: categories.length, suppliers: suppliers.length, items: items.length, totalItems },
  };
}

export function buildPlannerMessages(contextText, prompt) {
  const messages = [{ role: 'system', content: PLANNER_SYSTEM_PROMPT }];
  for (const example of EXAMPLES) {
    messages.push({ role: 'user', content: example.user });
    messages.push({ role: 'assistant', content: JSON.stringify(example.assistant) });
  }
  messages.push({ role: 'user', content: `Existing data:\n${contextText}\n\nRequest: ${prompt}` });
  return messages;
}

export function buildRepairMessage(errors) {
  const list = errors.slice(0, 6).map((e) => `- step ${e.step + 1}: ${e.message}`).join('\n');
  return `That plan failed validation:\n${list}\nReturn the corrected JSON only, same format.`;
}
