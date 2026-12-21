/**
 * Prompt templates and context selection for the planner model. Written for a small model
 * (qwen2.5-coder:1.5b): short rules, a compact schema, two examples, and only the rows that the
 * request is likely to be about.
 */
import { PLANNER_SCHEMA_TEXT } from '../db/schema.js';

const str = { type: 'string' };
const relative = {
  anyOf: [
    { type: 'number' },
    { type: 'object', properties: { $mul: { type: 'number' } }, required: ['$mul'], additionalProperties: false },
    { type: 'object', properties: { $add: { type: 'number' } }, required: ['$add'], additionalProperties: false },
  ],
};

/**
 * JSON schema passed to Ollama's `format`. Ollama turns it into a grammar, so the model can only
 * emit these keys, each at most once. That stops the repetition loops small models fall into
 * with free-form objects (e.g. "where": {"sku": ..., "sku": ..., ...}).
 */
export const PLAN_SCHEMA = {
  type: 'object',
  properties: {
    summary: str,
    operations: {
      type: 'array',
      maxItems: 12,
      items: {
        type: 'object',
        properties: {
          op: { type: 'string', enum: ['INSERT', 'UPDATE', 'DELETE'] },
          table: { type: 'string', enum: ['categories', 'items', 'suppliers', 'item_suppliers', 'stock_movements', 'purchase_orders'] },
          where: {
            type: 'object',
            properties: { sku: str, name: str, category: str, item_sku: str, supplier: str, status: { type: 'string', enum: ['ordered', 'received', 'cancelled'] } },
            additionalProperties: false,
          },
          data: {
            type: 'object',
            properties: {
              name: str,
              sku: str,
              price: relative,
              stock: relative,
              reorder_level: relative,
              category: str,
              description: str,
              contact_email: str,
              item_sku: str,
              supplier: str,
              change: { type: 'integer' },
              reason: { type: 'string', enum: ['sale', 'delivery', 'correction', 'waste', 'return'] },
              note: str,
              quantity: { type: 'integer' },
              status: { type: 'string', enum: ['ordered', 'received', 'cancelled'] },
            },
            additionalProperties: false,
          },
        },
        required: ['op', 'table'],
        additionalProperties: false,
      },
    },
  },
  required: ['summary', 'operations'],
  additionalProperties: false,
};

export const PLANNER_SYSTEM_PROMPT = `You convert inventory requests into JSON database operations. You never write SQL.

Tables:
${PLANNER_SCHEMA_TEXT}

Reply with JSON only: {"summary": "<one short sentence>", "operations": [ ... ]}
Each operation is {"op": "INSERT"|"UPDATE"|"DELETE", "table": "<table>", "data": {...}, "where": {...}}

Rules:
- INSERT uses "data". DELETE uses "where". Every UPDATE needs both "where" and "data".
- In "where", find items by "sku", and categories and suppliers by "name".
- To change every item in a category, use "where": {"category": "<category name>"}.
- To link an item to a supplier, INSERT into item_suppliers {"item_sku": "<sku>", "supplier": "<supplier name>"}.
- Give an item's category by name: "category": "<category name>".
- If a category or supplier does not exist yet, INSERT it before the rows that use it.
- When stock is sold, delivered, wasted or returned, INSERT into stock_movements {"item_sku": "<sku>", "change": <units>, "reason": "sale"|"delivery"|"waste"|"return"}. Do not also UPDATE the stock; the movement does that.
- To order more of an item from its supplier, INSERT into purchase_orders {"item_sku": "<sku>", "quantity": <units>}. This does not change stock. When the order arrives, UPDATE purchase_orders with "where": {"item_sku": "<sku>", "status": "ordered"} and "data": {"status": "received"}.
- reorder_level is the stock at or below which an item counts as low.
- For relative changes write {"$mul": 1.1} (10% more) or {"$add": -5} (5 less).
- Prices are numbers greater than 0. Stock is a whole number, 0 or more.
- If the request only asks a question or needs no change, answer it in "summary" and return "operations": [].
- Do only what the request asks. Never add rows, links or changes the request does not mention.
- Never repeat the same operation.
- Do not invent ids. Do not include id or created_at.`;

const EXAMPLES = [
  {
    user: 'Existing data:\nCategories: Beverages (1 item)\nSuppliers: none\nItems (sku: name, price, stock): TEA-01: Green Tea, 4.5, 10\n\nRequest: Add a Snacks category with Salted Peanuts (SKU NUT-01) at 2.99, 40 in stock, and make green tea 10% cheaper',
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
    user: 'Existing data:\nCategories: Beverages (1 item), Snacks (2 items)\nSuppliers: Acme Foods\nItems (sku: name, price, stock): CHP-01: Potato Chips, 1.5, 20; NUT-02: Cashews, 6, 8; TEA-01: Green Tea, 4.5, 10\n\nRequest: Make all snacks 5% cheaper and link cashews to Acme Foods',
    assistant: {
      summary: 'Lower every snack price by 5% and record Acme Foods as the cashew supplier.',
      operations: [
        { op: 'UPDATE', table: 'items', where: { category: 'Snacks' }, data: { price: { $mul: 0.95 } } },
        { op: 'INSERT', table: 'item_suppliers', data: { item_sku: 'NUT-02', supplier: 'Acme Foods' } },
      ],
    },
  },
  {
    user: 'Existing data:\nCategories: Beverages (2 items)\nSuppliers: none\nItems (sku: name, price, stock): MLK-01: Oat Milk, 2.2, 4; TEA-01: Green Tea, 4.5, 10\nLow stock: MLK-01\n\nRequest: We sold 3 green tea and 24 oat milk arrived',
    assistant: {
      summary: 'Record the sale of 3 Green Tea and the delivery of 24 Oat Milk.',
      operations: [
        { op: 'INSERT', table: 'stock_movements', data: { item_sku: 'TEA-01', change: -3, reason: 'sale' } },
        { op: 'INSERT', table: 'stock_movements', data: { item_sku: 'MLK-01', change: 24, reason: 'delivery' } },
      ],
    },
  },
  {
    user: 'Existing data:\nCategories: Beverages (1 item)\nSuppliers: Acme Foods\nItems (sku: name, price, stock): TEA-01: Green Tea, 4.5, 10\n\nRequest: Which supplier do we have?',
    assistant: { summary: 'There is one supplier: Acme Foods.', operations: [] },
  },
];

const MAX_ITEMS = 40;

/** Builds the "Existing data" block: all categories/suppliers (capped) and relevant items. */
export function buildContext(db, prompt) {
  const categories = db
    .prepare('SELECT c.name, (SELECT COUNT(*) FROM items i WHERE i.category_id = c.id) AS n FROM categories c ORDER BY c.name LIMIT 60')
    .all()
    .map((r) => `${r.name} (${r.n} item${r.n === 1 ? '' : 's'})`);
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
  const low = db.prepare('SELECT sku FROM items WHERE stock <= reorder_level ORDER BY stock, name LIMIT 20').all().map((r) => r.sku);
  return {
    text:
      `Categories: ${categories.join(', ') || 'none'}\nSuppliers: ${suppliers.join(', ') || 'none'}\nItems (sku: name, price, stock)${more}: ${itemText}` +
      (low.length ? `\nLow stock: ${low.join(', ')}` : ''),
    counts: { categories: categories.length, suppliers: suppliers.length, items: items.length, totalItems },
  };
}

/**
 * feedback (optional): a reviewing agent's objection to an earlier plan, used when the planner
 * agent decides to revise. The earlier plan is described in plain steps, not as JSON, so the
 * model writes a fresh plan instead of copying the old one.
 */
export function buildPlannerMessages(contextText, prompt, feedback = null) {
  const messages = [{ role: 'system', content: PLANNER_SYSTEM_PROMPT }];
  for (const example of EXAMPLES) {
    messages.push({ role: 'user', content: example.user });
    messages.push({ role: 'assistant', content: JSON.stringify(example.assistant) });
  }
  let content = `Existing data:\n${contextText}\n\nRequest: ${prompt}`;
  if (feedback) {
    const previous = (feedback.previousSteps ?? []).map((d, i) => `${i + 1}. ${d}`).join('\n') || '(none)';
    content +=
      `\n\nAn earlier plan for this request was:\n${previous}\n` +
      `The reviewing agent objected: "${String(feedback.text).slice(0, 500)}"\n` +
      'Write a corrected plan that still does exactly what the request asks and addresses the objection.';
  }
  messages.push({ role: 'user', content });
  return messages;
}

/** A short, concrete hint per error kind; small models fix a named field far more reliably. */
function repairHint(error) {
  const field = error.field ?? '';
  if (field === 'category_id') return 'give the item "category": "<category name>" (an existing category, or one this plan inserts first)';
  if (field === 'item_id') return 'use "item_sku" with the SKU of an existing item, or one this plan inserts first';
  if (field === 'supplier_id') return 'use "supplier" with the name of an existing supplier, or one this plan inserts first';
  if (error.code === 'RANGE' && /Not enough stock/.test(error.message)) return 'the item does not have that many units; check the number in the request';
  switch (error.code) {
    case 'UNIQUE':
    case 'DUPLICATE_KEY':
      return 'that value already exists; use UPDATE on the existing row or choose a new value';
    case 'NOT_FOUND':
      return 'match an existing row by its exact sku or name from the inventory list';
    case 'UNKNOWN_COLUMN':
      return 'use only the fields shown in the examples';
    default:
      return null;
  }
}

export function buildRepairMessage(errors) {
  const list = errors
    .slice(0, 6)
    .map((e) => {
      const hint = repairHint(e);
      return `- step ${e.step + 1}: ${e.message}${hint ? ` (fix: ${hint})` : ''}`;
    })
    .join('\n');
  return (
    `That plan failed validation:\n${list}\n` +
    'Fix only these problems and keep every other operation. Do not return an empty operations list. ' +
    'Return the corrected JSON only, same format.'
  );
}
