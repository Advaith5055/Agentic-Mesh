/**
 * Data explorer: stock levels against each item's reorder level, category totals, the week's
 * movements, every table of the replica, and a row inspector that rebuilds any row's history
 * from the replication ledger (who changed it, when, old → new, vector clock) and shows the row
 * as it was at any version. "Stock on" moves the whole view to the end of an earlier day, using
 * the stock movement ledger.
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { AlertTriangle, CircleAlert, History, X } from 'lucide-react';
import { useLoader, useMesh } from '../store.jsx';
import { href, useQueryParam } from '../router.js';
import { formatDateTime, formatInt, formatNumber } from '../format.js';
import { Empty, Loading, Notice, Panel, Reading, RelativeTime, ROLE_LABELS } from '../ui.jsx';
import { DraftReorder, OrdersView, useReorders } from './orders.jsx';
import { niceMax, useWidth } from '../viz.js';
import { ExportButton, ImportButton } from './import.jsx';

const TABS = [
  ['stock', 'Stock'],
  ['stock_movements', 'Movements'],
  ['purchase_orders', 'Orders'],
  ['items', 'Items'],
  ['categories', 'Categories'],
  ['suppliers', 'Suppliers'],
  ['item_suppliers', 'Supplier links'],
];

const TABLE_SINGULAR = { items: 'Item', categories: 'Category', suppliers: 'Supplier', stock_movements: 'Stock movement', purchase_orders: 'Purchase order' };
const REASONS = { sale: 'Sale', delivery: 'Delivery', waste: 'Waste', return: 'Return', correction: 'Correction' };
// Chart series: identity colours validated for colour-blind separation (see styles.css --viz-*).
const SERIES = [
  { key: 'delivery', label: 'Delivered', color: 'var(--viz-1)' },
  { key: 'sale', label: 'Sold', color: 'var(--viz-2)' },
  { key: 'waste', label: 'Wasted', color: 'var(--viz-3)' },
];

const locale = typeof navigator !== 'undefined' ? navigator.language : 'en';
const dayShort = new Intl.DateTimeFormat(locale, { weekday: 'short', day: 'numeric' });
const dayLong = new Intl.DateTimeFormat(locale, { weekday: 'long', day: 'numeric', month: 'long' });
const dayTime = new Intl.DateTimeFormat(locale, { weekday: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
const signed = (n) => (n > 0 ? `+${formatInt(n)}` : `−${formatInt(Math.abs(n))}`);
const localKey = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

/** Today and the seven days before it, each with the ISO time of its close (end of the local day). */
function recentDays(count = 8) {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  return Array.from({ length: count }, (_, i) => {
    const start = new Date(today);
    start.setDate(today.getDate() - (count - 1 - i));
    const end = new Date(start);
    end.setDate(start.getDate() + 1);
    return { key: localKey(start), date: start, short: dayShort.format(start), long: dayLong.format(start), close: new Date(end.getTime() - 1).toISOString(), today: i === count - 1 };
  });
}

// ================================================================ view

export function DataView({ note }) {
  const { api, ledgerVersion } = useMesh();
  const [tab, setTab] = useQueryParam('table', 'stock');
  const [row, setRow] = useQueryParam('row', '');
  const tables = useLoader(() => api.tables(), [api, ledgerVersion]);
  const counts = Object.fromEntries((tables.data?.tables ?? []).map((t) => [t.name, t.rows]));
  counts.stock = counts.items;
  const [rowTable, rowId] = row ? row.split(':') : [null, null];
  const open = useCallback((table, id) => setRow(`${table}:${id}`), [setRow]);
  const baseId = useId();

  return (
    <>
      {note && <Notice tone="info" slim>{note}</Notice>}
      <div className="tabs data-tabs" role="tablist" aria-label="Data views">
        {TABS.map(([key, label]) => (
          <button key={key} id={`${baseId}-${key}`} type="button" role="tab" className="tab" aria-selected={tab === key} aria-controls={`${baseId}-panel`} onClick={() => setTab(key)}>
            {label} {counts[key] !== undefined && <span className="muted tabular">{formatInt(counts[key])}</span>}
          </button>
        ))}
      </div>
      <div id={`${baseId}-panel`} role="tabpanel" aria-labelledby={`${baseId}-${tab}`} className="data-panel">
        {tab === 'stock' ? <StockView onOpen={open} /> : tab === 'purchase_orders' ? <OrdersView onOpen={open} /> : <TableView key={tab} table={tab} onOpen={open} />}
      </div>
      <RowSheet table={rowTable} id={rowId} onClose={() => setRow('')} />
    </>
  );
}

// ================================================================ overview panel

/** Lowest first: how far each item is above its own reorder level. */
const byHeadroom = (a, b) => a.stock / Math.max(1, a.reorder_level) - b.stock / Math.max(1, b.reorder_level) || a.name.localeCompare(b.name);

/** Current inventory for an overview; reloads with every ledger change. */
export function useInventory() {
  const { api, ledgerVersion } = useMesh();
  return useLoader(() => api.inventory(null, null), [api, ledgerVersion]);
}

/** The items at or below their reorder level, for the overviews. Rows open the item's history. */
export function StockWatch({ inventory, limit = 6 }) {
  const data = inventory.data;
  const low = useMemo(() => (data?.items ?? []).filter((i) => i.low).sort(byHeadroom), [data]);
  const total = data?.items.length ?? 0;
  const sold = (data?.items ?? []).reduce((n, i) => n + i.sold_7d, 0);
  const reorders = useReorders();
  return (
    <Panel
      title="Stock to watch"
      hint={data && total ? `${formatInt(low.length)} of ${formatInt(total)} items at or below their reorder level` : undefined}
      actions={<a className="btn ghost small" href={href('/data')}>All stock</a>}
      className="stock-watch"
    >
      {inventory.error && !data ? (
        <Notice tone="bad" slim>{inventory.error.message}</Notice>
      ) : !data ? (
        <Loading />
      ) : total === 0 ? (
        <Empty title="No items yet">
          Load the sample café with <code>npm run seed</code> while the mesh is running, or add items through a request.
        </Empty>
      ) : low.length === 0 ? (
        <Empty title="Nothing is low">Every item is above its reorder level.</Empty>
      ) : (
        <>
          <ul className="stock-list">
            {low.slice(0, limit).map((item) => (
              <StockRow
                key={item.id}
                item={item}
                sub={`${item.sku} · ${item.sold_7d ? `${formatInt(item.sold_7d)} sold in 7 days` : 'no sales in 7 days'}${item.on_order ? ` · ${formatInt(item.on_order)} on order` : ''}`}
                link
              />
            ))}
          </ul>
          <p className="stock-watch-foot muted small">
            {low.length > limit && <><a href={href('/data', { sort: 'low' })}>{formatInt(low.length - limit)} more low {low.length - limit === 1 ? 'item' : 'items'}</a> · </>}
            {formatInt(sold)} units sold across all items in the last 7 days
          </p>
          <div className="stock-watch-action">
            {reorders.data && reorders.data.suggestions.length === 0 && !reorders.data.pending_task ? (
              <p className="muted small">Every low item has enough on order. <a href={href('/data', { table: 'purchase_orders' })}>See the orders</a></p>
            ) : (
              <DraftReorder view={reorders.data} onChanged={reorders.reload} compact />
            )}
          </div>
        </>
      )}
    </Panel>
  );
}

/**
 * Example requests written from the node's own data, in phrasings the planner's templates
 * understand. Falls back to the fixed list when there is too little data.
 */
export function exampleRequests(items, fallback) {
  if (!items?.length) return fallback;
  const low = items.filter((i) => i.low).sort(byHeadroom);
  const bestSeller = [...items].sort((a, b) => b.sold_7d - a.sold_7d)[0];
  const out = [];
  const first = low[0];
  if (first) {
    const raw = Math.max(first.reorder_level * 2, first.sold_7d) - first.stock;
    const qty = raw >= 6 ? Math.ceil(raw / 6) * 6 : Math.max(1, raw);
    out.push(`Restock ${qty} ${first.name}`);
  }
  if (bestSeller?.sold_7d > 0 && bestSeller.stock >= 2) out.push(`We sold 2 ${bestSeller.name}`);
  const relevel = low[1] ?? first ?? items[0];
  out.push(`Set the reorder level of ${relevel.name} to ${relevel.reorder_level + 5}`);
  const counts = new Map();
  for (const i of items) counts.set(i.category, (counts.get(i.category) ?? 0) + 1);
  const biggest = [...counts].sort((a, b) => b[1] - a[1])[0]?.[0];
  if (biggest) out.push(`Make all ${biggest} 5% more expensive`);
  out.push('How many items are in each category?');
  return out.length >= 3 ? out : fallback;
}

// ================================================================ stock

function StockView({ onOpen }) {
  const { api, ledgerVersion } = useMesh();
  const [at, setAt] = useQueryParam('at', '');
  const [category, setCategory] = useQueryParam('category', '');
  const [sort, setSort] = useQueryParam('sort', 'low');
  const days = useMemo(() => recentDays(8), []);
  const inventory = useLoader(() => api.inventory(at || null, category || null), [api, at, category, ledgerVersion]);
  const data = inventory.data;
  const selectedDay = at ? days.find((d) => d.close === at) : null;

  const items = useMemo(() => {
    const list = (data?.items ?? []).filter((i) => !category || i.category_id === category);
    const byName = (a, b) => a.name.localeCompare(b.name);
    if (sort === 'name') return [...list].sort(byName);
    if (sort === 'category') return [...list].sort((a, b) => a.category.localeCompare(b.category) || byName(a, b));
    return [...list].sort(byHeadroom);
  }, [data, category, sort]);

  const totals = useMemo(() => ({
    items: items.length,
    units: items.reduce((n, i) => n + i.stock, 0),
    value: items.reduce((n, i) => n + i.value, 0),
    low: items.filter((i) => i.low).length,
    out: items.filter((i) => i.stock === 0).length,
  }), [items]);
  const when = selectedDay ? `at the end of ${selectedDay.long}` : 'now';

  return (
    <div className="stack">
      <div className="filter-row" role="group" aria-label="Filters for the stock view">
        <fieldset className="as-of">
          <legend>Stock on</legend>
          <div className="segmented">
            <button type="button" aria-pressed={!at} onClick={() => setAt('')}>Now</button>
            {days.slice(0, -1).reverse().map((d) => (
              <button key={d.key} type="button" aria-pressed={at === d.close} onClick={() => setAt(d.close)} title={`Stock at the end of ${d.long}`}>
                {d.short}
              </button>
            ))}
          </div>
        </fieldset>
        <label className="field-inline">
          <span>Category</span>
          <select className="select" name="category" value={category} onChange={(e) => setCategory(e.target.value)}>
            <option value="">All categories</option>
            {(data?.categories ?? []).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
        </label>
      </div>

      {inventory.error && <Notice tone="bad">{inventory.error.message}</Notice>}
      {!data && inventory.loading ? (
        <Loading />
      ) : data && data.items.length === 0 && !at ? (
        <Panel>
          <Empty title="No items yet">
            Load the sample café data with <code>npm run seed</code> while the mesh is running, or add items through a request.
          </Empty>
        </Panel>
      ) : data ? (
        <div className={`stack${inventory.loading ? ' refetching' : ''}`} aria-busy={inventory.loading}>
          <section className="panel" aria-label={`Totals ${when}`}>
            <div className="readings flat">
              <Reading label="Items" value={formatInt(totals.items)} note={selectedDay ? `as of ${selectedDay.short}` : 'in stock list'} />
              <Reading label="Units in stock" value={formatInt(totals.units)} />
              <Reading label="Stock value" value={formatNumber(Math.round(totals.value))} note="at today’s prices" />
              <Reading label="At or below reorder level" value={formatInt(totals.low)} note={totals.low ? 'listed first' : 'none'} />
              <Reading label="Out of stock" value={formatInt(totals.out)} />
            </div>
          </section>

          <div className="grid grid-main">
            <Panel
              title={selectedDay ? `Stock at the end of ${selectedDay.long}` : 'Stock levels'}
              hint="Bar: stock against the item’s highest recorded level. Tick: reorder level."
              actions={
                <label className="field-inline compact">
                  <span>Sort</span>
                  <select className="select" name="sort" value={sort} onChange={(e) => setSort(e.target.value)}>
                    <option value="low">Lowest first</option>
                    <option value="name">Name</option>
                    <option value="category">Category</option>
                  </select>
                </label>
              }
            >
              {items.length === 0 ? (
                <Empty title="No items for this choice">Pick another day or category.</Empty>
              ) : (
                <ul className="stock-list">
                  {items.map((item) => <StockRow key={item.id} item={item} past={Boolean(at)} onOpen={onOpen} />)}
                </ul>
              )}
            </Panel>

            <div className="stack data-side">
              <CategoryPanel categories={data.categories} selected={category} onSelect={(id) => setCategory(id === category ? '' : id)} />
              <Panel title="Units moved per day" hint={category ? 'This category only' : 'All items'}>
                <MovementChart days={days} values={data.days ?? []} selected={selectedDay?.key ?? (at ? null : days.at(-1).key)} onSelect={(d) => setAt(d.today ? '' : d.close)} />
              </Panel>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}

/** One item's stock bar. With `link`, the row is a link to the item's history (overviews). */
export function StockRow({ item, past = false, onOpen, sub, link = false }) {
  const state = item.stock === 0 ? 'out' : item.low ? 'low' : 'ok';
  const pct = (n) => `${Math.min(100, (n / item.peak) * 100).toFixed(1)}%`;
  const Tag = link ? 'a' : 'button';
  const props = link ? { href: href('/data', { row: `items:${item.id}` }) } : { type: 'button', onClick: () => onOpen('items', item.id) };
  return (
    <li>
      <Tag {...props} className="stock-row" data-state={state}>
        <span className="stock-name">
          <strong>{item.name}</strong>
          <span className="muted small">{sub ?? `${item.sku} · ${item.category}`}</span>
        </span>
        <span className="stock-meter" aria-hidden="true">
          <span className="stock-fill" style={{ width: pct(item.stock) }} />
          <span className="stock-tick" style={{ left: pct(item.reorder_level) }} />
        </span>
        <span className="stock-figure">
          <strong className="tabular">{formatInt(item.stock)}</strong>
          <span className="small stock-note">
            {state === 'out' ? (
              <><CircleAlert size={14} aria-hidden="true" /> Out of stock</>
            ) : state === 'low' ? (
              <><AlertTriangle size={14} aria-hidden="true" /> Reorder (at {item.reorder_level})</>
            ) : (
              <span className="muted">reorder at {item.reorder_level}</span>
            )}
          </span>
          {past && item.stock_now !== item.stock && <span className="small muted">now {formatInt(item.stock_now)}</span>}
        </span>
      </Tag>
    </li>
  );
}

function CategoryPanel({ categories, selected, onSelect }) {
  const max = Math.max(1, ...categories.map((c) => c.value));
  const ranked = [...categories].sort((a, b) => b.value - a.value);
  return (
    <Panel title="Categories" hint="By stock value; select one to filter">
      <div className="table-wrap">
      <table className="table category-table">
        <thead>
          <tr><th>Category</th><th className="num">Items</th><th className="num">Units</th><th className="num">Value</th><th className="num">Low</th></tr>
        </thead>
        <tbody>
          {ranked.map((c) => (
            <tr key={c.id} aria-current={selected === c.id ? 'true' : undefined}>
              <td>
                <button type="button" className="link-btn" onClick={() => onSelect(c.id)} aria-pressed={selected === c.id}>{c.name}</button>
                <span className="value-bar" aria-hidden="true"><i style={{ width: `${(c.value / max) * 100}%` }} /></span>
              </td>
              <td className="num">{formatInt(c.items)}</td>
              <td className="num">{formatInt(c.units)}</td>
              <td className="num">{formatNumber(Math.round(c.value))}</td>
              <td className="num">{c.low ? <span className="warn-text">{formatInt(c.low)}</span> : <span className="muted">0</span>}</td>
            </tr>
          ))}
        </tbody>
      </table>
      </div>
    </Panel>
  );
}

// ================================================================ movement chart

function MovementChart({ days, values, selected, onSelect }) {
  const [ref, width] = useWidth(420);
  const [active, setActive] = useState(null);
  const rows = days.map((d) => ({ ...d, ...(values.find((v) => v.day === d.key) ?? {}) }));
  const H = 220;
  const pad = { top: 14, right: 6, bottom: 30, left: 38 };
  const plotW = width - pad.left - pad.right;
  const plotH = H - pad.top - pad.bottom;
  const max = niceMax(Math.max(0, ...rows.flatMap((r) => SERIES.map((s) => r[s.key] ?? 0))));
  const ticks = [0, 1, 2, 3, 4].map((i) => (max / 4) * i);
  const band = plotW / rows.length;
  const gap = 2;
  const barW = Math.max(3, Math.min(24, (band - 10 - gap * 2) / 3));
  const y = (v) => pad.top + plotH - (v / max) * plotH;
  const barPath = (x, v) => {
    const h = (v / max) * plotH;
    if (h <= 0) return null;
    const r = Math.min(4, barW / 2, h);
    const top = pad.top + plotH - h;
    const bottom = pad.top + plotH;
    return `M${x},${bottom}V${top + r}Q${x},${top} ${x + r},${top}H${x + barW - r}Q${x + barW},${top} ${x + barW},${top + r}V${bottom}Z`;
  };
  const describe = (r) => `${r.long}: ${SERIES.map((s) => `${formatInt(r[s.key] ?? 0)} ${s.label.toLowerCase()}`).join(', ')}`;
  const shown = active !== null ? rows[active] : null;

  return (
    <div className="viz">
      <ul className="legend" aria-label="Series">
        {SERIES.map((s) => (
          <li key={s.key}><i style={{ background: s.color }} aria-hidden="true" />{s.label}</li>
        ))}
      </ul>
      <div className="viz-plot" ref={ref} onMouseLeave={() => setActive(null)}>
        <svg width={width} height={H} role="group" aria-label="Units delivered, sold and wasted per day. Select a day to see stock at its end.">
          {ticks.map((t) => (
            <g key={t}>
              <line x1={pad.left} x2={width - pad.right} y1={y(t)} y2={y(t)} className={t === 0 ? 'viz-axis' : 'viz-grid'} />
              <text x={pad.left - 6} y={y(t)} dy="0.32em" textAnchor="end" className="viz-tick">{formatInt(t)}</text>
            </g>
          ))}
          {rows.map((r, i) => {
            const x0 = pad.left + i * band;
            const groupW = barW * 3 + gap * 2;
            const start = x0 + (band - groupW) / 2;
            const isSelected = selected === r.key;
            return (
              <g key={r.key}>
                {isSelected && <rect x={x0 + 1} y={pad.top} width={band - 2} height={plotH} className="viz-selected" rx="4" />}
                {SERIES.map((s, k) => {
                  const d = barPath(start + k * (barW + gap), r[s.key] ?? 0);
                  return d ? <path key={s.key} d={d} fill={s.color} className={active === i ? 'viz-bar hot' : 'viz-bar'} /> : null;
                })}
                <text x={x0 + band / 2} y={H - 10} textAnchor="middle" className={`viz-tick${isSelected ? ' strong' : ''}`}>
                  {band < 46 ? r.date.getDate() : r.today ? 'Today' : r.short}
                </text>
                <rect
                  x={x0}
                  y={pad.top}
                  width={band}
                  height={plotH + pad.bottom}
                  className="viz-hit"
                  tabIndex={0}
                  role="button"
                  aria-pressed={isSelected}
                  aria-label={`${describe(r)}. Show stock ${r.today ? 'now' : 'at the end of this day'}.`}
                  onMouseEnter={() => setActive(i)}
                  onFocus={() => setActive(i)}
                  onBlur={() => setActive(null)}
                  onClick={() => onSelect(r)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      onSelect(r);
                    }
                  }}
                />
              </g>
            );
          })}
        </svg>
        {shown && (
          <div className="viz-tip" style={{ left: Math.min(Math.max(pad.left + (active + 0.5) * band, 70), width - 70) }} aria-hidden="true">
            <span className="viz-tip-title">{shown.long}</span>
            {SERIES.map((s) => (
              <span key={s.key} className="viz-tip-row"><i style={{ background: s.color }} /><strong>{formatInt(shown[s.key] ?? 0)}</strong> {s.label.toLowerCase()}</span>
            ))}
          </div>
        )}
      </div>
      <details className="table-view">
        <summary>Show as a table</summary>
        <div className="table-wrap">
          <table className="table">
            <thead><tr><th>Day</th>{SERIES.map((s) => <th key={s.key} className="num">{s.label}</th>)}<th className="num">Returned</th><th className="num">Corrected</th></tr></thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.key}>
                  <td>{r.long}</td>
                  {SERIES.map((s) => <td key={s.key} className="num">{formatInt(r[s.key] ?? 0)}</td>)}
                  <td className="num">{formatInt(r.return ?? 0)}</td>
                  <td className="num">{formatInt(r.correction ?? 0)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </div>
  );
}

// ================================================================ tables

const COLUMNS = {
  items: [['name', 'Name', 'open'], ['sku', 'SKU'], ['category_name', 'Category'], ['price', 'Price', 'num'], ['stock', 'Stock', 'int'], ['reorder_level', 'Reorder at', 'int'], ['created_at', 'Created', 'date']],
  categories: [['name', 'Name', 'open'], ['description', 'Description'], ['item_count', 'Items', 'int'], ['created_at', 'Created', 'date']],
  suppliers: [['name', 'Name', 'open'], ['contact_email', 'Email'], ['item_count', 'Items supplied', 'int'], ['created_at', 'Created', 'date']],
  item_suppliers: [['item_name', 'Item', 'open'], ['item_sku', 'SKU'], ['supplier_name', 'Supplier']],
  stock_movements: [['occurred_at', 'When', 'date'], ['item_name', 'Item', 'open'], ['reason', 'Reason', 'reason'], ['change', 'Change', 'signed'], ['stock_after', 'Stock after', 'int'], ['note', 'Note']],
};
const SEARCH_HINT = { stock_movements: 'Search by item, SKU, reason or note…', suppliers: 'Search by name…', categories: 'Search by name…' };

function TableView({ table, onOpen }) {
  const { api, ledgerVersion } = useMesh();
  const [search, setSearch] = useQueryParam('search', '');
  const rows = useLoader(() => api.rows(table, search), [api, table, search, ledgerVersion]);
  const columns = COLUMNS[table] ?? [];
  const target = (row) => (table === 'stock_movements' || table === 'item_suppliers' ? ['items', row.item_id] : [table, row.id]);

  return (
    <Panel>
      <div className="table-tools">
        <label className="search-field">
          <span className="sr-only">Search this table</span>
          <input className="input" type="search" name="search" autoComplete="off" placeholder={SEARCH_HINT[table] ?? 'Search by name or SKU…'} defaultValue={search} onChange={(e) => setSearch(e.target.value)} />
        </label>
        {table === 'items' && <ImportButton onImported={rows.reload} />}
        <ExportButton table={table} />
      </div>
      {rows.error && <Notice tone="bad">{rows.error.message}</Notice>}
      {!rows.data && rows.loading ? (
        <Loading />
      ) : rows.data?.rows.length === 0 ? (
        <Empty title={search ? 'No rows match your search' : 'This table is empty'}>{search ? 'Try a shorter search.' : 'Rows appear when a plan is executed or a peer replicates its changes here.'}</Empty>
      ) : (
        <>
          <p className="muted small" aria-live="polite">
            Showing {formatInt(rows.data?.rows.length ?? 0)} of {formatInt(rows.data?.total ?? 0)} rows. Open a row to see its history.
          </p>
          <div className="table-wrap">
            <table className="table">
              <thead><tr>{columns.map(([key, label, type]) => <th key={key} className={['num', 'int', 'signed'].includes(type) ? 'num' : undefined}>{label}</th>)}</tr></thead>
              <tbody>
                {rows.data?.rows.map((row) => (
                  <tr key={row.id ?? `${row.item_id}:${row.supplier_id}`}>
                    {columns.map(([key, , type]) => (
                      <td key={key} className={['num', 'int', 'signed'].includes(type) ? 'num' : type === 'date' ? 'nowrap' : undefined}>
                        {type === 'open' ? (
                          <button type="button" className="link-btn" onClick={() => onOpen(...target(row))}>{row[key]}</button>
                        ) : type === 'num' ? formatNumber(row[key])
                          : type === 'int' ? formatInt(row[key])
                            : type === 'signed' ? <span className={row[key] < 0 ? 'out-text' : 'in-text'}>{signed(row[key])}</span>
                              : type === 'reason' ? REASONS[row[key]] ?? row[key]
                                : type === 'date' ? formatDateTime(row[key])
                                  : row[key] ?? <span className="muted">—</span>}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </Panel>
  );
}

// ================================================================ row inspector

function RowSheet({ table, id, onClose }) {
  const { api, ledgerVersion } = useMesh();
  const open = Boolean(table && id);
  const ref = useRef(null);
  const opener = useRef(null);
  const titleId = useId();
  const history = useLoader(() => (open ? api.history(table, id) : Promise.resolve(null)), [api, table, id, ledgerVersion]);
  const [picked, setPicked] = useState(null);
  useEffect(() => setPicked(null), [table, id]);

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      opener.current = document.activeElement;
      dialog.showModal();
    } else if (!open && dialog.open) {
      dialog.close();
      opener.current?.focus?.();
    }
  }, [open]);

  const data = history.data && history.data.id === id ? history.data : null;
  const versions = data?.versions ?? [];
  const applied = versions.filter((v) => v.status === 'applied');
  const latest = applied.at(-1) ?? null;
  const chosen = (picked !== null && versions.find((v) => v.seq === picked)) || latest;
  const isPast = chosen && latest && chosen.seq !== latest.seq;

  return (
    <dialog ref={ref} className="sheet" aria-labelledby={titleId} onCancel={(e) => { e.preventDefault(); onClose(); }} onClick={(e) => e.target === ref.current && onClose()}>
      <div className="sheet-body">
        <header className="sheet-head">
          <div>
            <p className="muted small">{TABLE_SINGULAR[table] ?? table}</p>
            <h2 id={titleId}>{data?.label ?? (history.loading ? 'Loading…' : 'Row')}</h2>
          </div>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Close the row history">
            <X size={18} aria-hidden="true" />
          </button>
        </header>

        {history.error && <Notice tone="bad">{history.error.message}</Notice>}
        {!data && history.loading && <Loading />}
        {data && (
          <>
            {data.removed_with_parent && <Notice tone="warn" slim>This row no longer exists: it was removed when the row it belongs to was deleted. Its ledger history is below.</Notice>}
            {!data.current && !data.removed_with_parent && versions.length > 0 && <Notice tone="warn" slim>This row has been deleted. Its ledger history is below.</Notice>}

            {table === 'items' && data.movements?.length > 0 && (
              <section className="sheet-section" aria-labelledby={`${titleId}-line`}>
                <h3 id={`${titleId}-line`}>Stock over time</h3>
                <p className="muted small">Plotted at the time each sale, delivery or write-off happened. The ledger below is in the order the changes reached this node.</p>
                <StockLine movements={data.movements} reorder={data.current?.reorder_level ?? 0} />
              </section>
            )}

            {chosen?.state && (
              <section className="sheet-section" aria-labelledby={`${titleId}-state`}>
                <div className="row">
                  <h3 id={`${titleId}-state`}>{isPast ? `As it was at version ${chosen.version}` : 'Current values'}</h3>
                  <span className="spacer" />
                  {isPast && <button type="button" className="btn ghost small" onClick={() => setPicked(null)}>Back to Latest</button>}
                </div>
                {isPast && <p className="muted small">{formatDateTime(chosen.origin_ts)}. Values that have changed since are marked.</p>}
                <dl className="facts state-facts">
                  {Object.entries(chosen.state).filter(([k]) => k !== 'id').map(([key, value]) => {
                    const now = data.current?.[key];
                    const differs = isPast && data.current && now !== value;
                    return (
                      <div key={key} className={differs ? 'differs' : undefined}>
                        <dt>{key}</dt>
                        <dd>
                          <FieldValue column={key} value={value} />
                          {differs && <span className="small muted"> · now <FieldValue column={key} value={now} /></span>}
                        </dd>
                      </div>
                    );
                  })}
                </dl>
              </section>
            )}

            <section className="sheet-section" aria-labelledby={`${titleId}-versions`}>
              <h3 id={`${titleId}-versions`}><History size={16} aria-hidden="true" /> History from the replication ledger</h3>
              <p className="muted small">Each entry is one replicated change, in the order this node applied it. Select a version to see the row as it was then.</p>
              {versions.length === 0 ? (
                <Empty title="No ledger entries">This row has no replicated changes on this node.</Empty>
              ) : (
                <ol className="versions" reversed>
                  {[...versions].reverse().map((v) => (
                    <VersionEntry key={v.seq} v={v} selected={chosen?.seq === v.seq} onSelect={() => setPicked(v.seq === latest?.seq ? null : v.seq)} />
                  ))}
                </ol>
              )}
            </section>

            {table === 'items' && data.movements?.length > 0 && (
              <section className="sheet-section" aria-labelledby={`${titleId}-moves`}>
                <h3 id={`${titleId}-moves`}>Stock movements</h3>
                <div className="table-wrap">
                  <table className="table compact">
                    <thead><tr><th>When</th><th>Reason</th><th className="num">Change</th><th className="num">Stock after</th><th>Note</th></tr></thead>
                    <tbody>
                      {[...data.movements].reverse().slice(0, 60).map((m) => (
                        <tr key={m.id}>
                          <td className="nowrap">{dayTime.format(new Date(m.occurred_at))}</td>
                          <td>{REASONS[m.reason] ?? m.reason}</td>
                          <td className="num"><span className={m.change < 0 ? 'out-text' : 'in-text'}>{signed(m.change)}</span></td>
                          <td className="num">{formatInt(m.stock_after)}</td>
                          <td className="muted">{m.note ?? '—'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                {data.movements.length > 60 && <p className="muted small">Showing the latest 60 of {formatInt(data.movements.length)} movements.</p>}
              </section>
            )}
          </>
        )}
      </div>
    </dialog>
  );
}

function FieldValue({ column, value }) {
  if (value === null || value === undefined || value === '') return <span className="muted">—</span>;
  if (typeof value === 'number') return <span className="tabular">{formatNumber(value)}</span>;
  if (/_at$/.test(column)) return <time dateTime={value}>{formatDateTime(value)}</time>;
  if (/_id$/.test(column)) return <code title={value}>{String(value).slice(0, 8)}</code>;
  return <span>{String(value)}</span>;
}

const VERB = { INSERT: 'Created', UPDATE: 'Changed', DELETE: 'Deleted' };

function VersionEntry({ v, selected, onSelect }) {
  const role = ROLE_LABELS[v.origin_role] ?? v.origin_role;
  const who = v.origin_name ? `${v.origin_name}${role && role.toLowerCase() !== v.origin_name.toLowerCase() ? ` (${role})` : ''}` : v.origin;
  const refused = v.status !== 'applied';
  const body = (
    <>
      <span className="version-head">
        <strong>{refused ? `${VERB[v.operation]} by ${who}, refused here` : `${v.version}. ${VERB[v.operation]} by ${who}`}</strong>
        <span className="muted small"><RelativeTime iso={v.origin_ts} /></span>
      </span>
      {refused && <span className="small bad-text">{v.reason}</span>}
      {v.operation === 'UPDATE' && (
        <span className="changes">
          {v.changes.map((c) => (
            <span key={c.column} className="change">
              <span className="muted">{c.column}</span> <FieldValue column={c.column} value={c.from} /> → <FieldValue column={c.column} value={c.to} />
            </span>
          ))}
        </span>
      )}
      {v.movement && (
        <span className="small">
          {REASONS[v.movement.reason] ?? v.movement.reason} {signed(v.movement.change)}
          <span className="muted">{v.movement.note ? ` · ${v.movement.note}` : ''} · happened {dayTime.format(new Date(v.movement.occurred_at))}</span>
        </span>
      )}
      {v.operation === 'INSERT' && <span className="small muted">With {v.changes.length} values</span>}
      <span className="clock small" title="Vector clock carried by this change: how many changes from each node its origin had seen">
        Clock {Object.entries(v.clock).map(([node, n]) => `${node} ${n}`).join(' · ')}
      </span>
    </>
  );
  return (
    <li className="version" data-status={v.status}>
      {refused ? (
        <div className="version-body">{body}</div>
      ) : (
        <button type="button" className="version-body" aria-pressed={selected} onClick={onSelect}>{body}</button>
      )}
      {v.task && (
        <a className="small version-task" href={href(`/tasks/${v.task.id}`)}>
          From the request “{v.task.prompt.length > 70 ? `${v.task.prompt.slice(0, 70)}…` : v.task.prompt}”
        </a>
      )}
    </li>
  );
}

// ================================================================ stock line

function StockLine({ movements, reorder }) {
  const [ref, width] = useWidth(460);
  const [active, setActive] = useState(null);
  const points = movements.map((m) => ({ t: new Date(m.occurred_at).getTime(), stock: m.stock_after, m }));
  const now = Date.now();
  const t0 = points[0].t;
  const t1 = Math.max(now, points.at(-1).t + 1);
  const H = 190;
  const pad = { top: 16, right: 72, bottom: 26, left: 34 };
  const plotW = width - pad.left - pad.right;
  const plotH = H - pad.top - pad.bottom;
  const max = niceMax(Math.max(reorder * 1.2, ...points.map((p) => p.stock)));
  const x = (t) => pad.left + ((t - t0) / (t1 - t0)) * plotW;
  const y = (v) => pad.top + plotH - (v / max) * plotH;
  let d = `M${x(points[0].t)},${y(points[0].stock)}`;
  for (const p of points.slice(1)) d += `H${x(p.t)}V${y(p.stock)}`;
  d += `H${x(t1)}`;
  const last = points.at(-1);

  // Midnight ticks, thinned to fit.
  const ticks = [];
  const day = new Date(t0);
  day.setHours(0, 0, 0, 0);
  for (day.setDate(day.getDate() + 1); day.getTime() < t1; day.setDate(day.getDate() + 1)) ticks.push(day.getTime());
  const every = Math.max(1, Math.ceil(ticks.length / Math.max(1, Math.floor(plotW / 56))));

  const pick = (clientX) => {
    const box = ref.current?.getBoundingClientRect();
    if (!box) return;
    const t = t0 + ((clientX - box.left - pad.left) / plotW) * (t1 - t0);
    let index = 0;
    points.forEach((p, i) => { if (p.t <= t) index = i; });
    setActive(index);
  };
  const shown = active !== null ? points[active] : null;

  return (
    <div className="viz">
      <div className="viz-plot" ref={ref} onPointerMove={(e) => pick(e.clientX)} onPointerLeave={() => setActive(null)}>
        <svg
          width={width}
          height={H}
          role="img"
          tabIndex={0}
          aria-label={`Stock over time, now ${last.stock}, reorder level ${reorder}. Use the arrow keys to step through movements; the table below lists them.`}
          onKeyDown={(e) => {
            if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
            e.preventDefault();
            setActive((i) => Math.max(0, Math.min(points.length - 1, (i ?? points.length) + (e.key === 'ArrowLeft' ? -1 : 1))));
          }}
          onBlur={() => setActive(null)}
        >
          {[0, 0.5, 1].map((f) => (
            <g key={f}>
              <line x1={pad.left} x2={pad.left + plotW} y1={y(max * f)} y2={y(max * f)} className={f === 0 ? 'viz-axis' : 'viz-grid'} />
              <text x={pad.left - 6} y={y(max * f)} dy="0.32em" textAnchor="end" className="viz-tick">{formatInt(max * f)}</text>
            </g>
          ))}
          {ticks.map((t, i) => (i % every === 0 ? <text key={t} x={x(t)} y={H - 8} textAnchor="middle" className="viz-tick">{dayShort.format(new Date(t))}</text> : null))}
          <path d={`${d}V${y(0)}H${x(points[0].t)}Z`} className="viz-area" />
          <line x1={pad.left} x2={pad.left + plotW} y1={y(reorder)} y2={y(reorder)} className="viz-ref" />
          <text x={pad.left + plotW + 4} y={y(reorder)} dy="0.32em" className="viz-tick">Reorder {reorder}</text>
          <path d={d} className="viz-line" />
          <circle cx={x(t1)} cy={y(last.stock)} r="4" className="viz-dot" />
          <text x={x(t1) + 8} y={y(last.stock)} dy={Math.abs(y(last.stock) - y(reorder)) < 12 ? '-0.6em' : '0.32em'} className="viz-label">{formatInt(last.stock)}</text>
          {shown && (
            <g>
              <line x1={x(shown.t)} x2={x(shown.t)} y1={pad.top} y2={pad.top + plotH} className="viz-cross" />
              <circle cx={x(shown.t)} cy={y(shown.stock)} r="4" className="viz-dot" />
            </g>
          )}
        </svg>
        {shown && (
          <div className="viz-tip" style={{ left: Math.min(Math.max(x(shown.t), 80), width - 80) }} role="status">
            <span className="viz-tip-title">{dayTime.format(new Date(shown.t))}</span>
            <span className="viz-tip-row"><strong>{formatInt(shown.stock)}</strong> in stock</span>
            <span className="viz-tip-row muted">{REASONS[shown.m.reason] ?? shown.m.reason} {signed(shown.m.change)}{shown.m.note ? ` · ${shown.m.note}` : ''}</span>
          </div>
        )}
      </div>
    </div>
  );
}
