/**
 * CSV for the data explorer: a download button for any table and the item import dialog.
 * The import is always checked first: the dialog shows what would be added and changed, and
 * every problem by line, before anything is written.
 */
import { useEffect, useId, useRef, useState } from 'react';
import { Download, Upload } from 'lucide-react';
import { useMesh } from '../store.jsx';
import { formatInt, formatNumber } from '../format.js';
import { Notice, useToast } from '../ui.jsx';

const SHOWN = 40;
const FIELD = { name: 'name', price: 'price', stock: 'stock', reorder_level: 'reorder level', category: 'category' };
const plural = (n, one, many = `${one}s`) => `${formatInt(n)} ${n === 1 ? one : many}`;
const show = (v) => (typeof v === 'number' ? formatNumber(v) : `“${v}”`);

export function ExportButton({ table, label = 'Export CSV' }) {
  const { api } = useMesh();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const run = async () => {
    setBusy(true);
    try {
      const file = await api.exportCsv(table);
      toast(`Saved ${file.name} (${plural(file.rows, 'row')}).`);
    } catch (error) {
      toast(error.message, { tone: 'bad' });
    } finally {
      setBusy(false);
    }
  };
  return (
    <button type="button" className="btn ghost small" onClick={run} disabled={busy}>
      <Download size={16} aria-hidden="true" /> {busy ? 'Exporting…' : label}
    </button>
  );
}

export function ImportButton({ onImported }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" className="btn small" onClick={() => setOpen(true)}>
        <Upload size={16} aria-hidden="true" /> Import CSV…
      </button>
      {open && <ImportDialog onClose={() => setOpen(false)} onImported={onImported} />}
    </>
  );
}

function ImportDialog({ onClose, onImported }) {
  const { api } = useMesh();
  const toast = useToast();
  const ref = useRef(null);
  const titleId = useId();
  const fileId = useId();
  const [file, setFile] = useState(null); // { name, text }
  const [plan, setPlan] = useState(null);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const dialog = ref.current;
    const opener = document.activeElement;
    dialog.showModal();
    return () => {
      dialog.close();
      opener?.focus?.();
    };
  }, []);

  const choose = async (event) => {
    const picked = event.target.files?.[0];
    setPlan(null);
    setError(null);
    if (!picked) return setFile(null);
    if (picked.size > 200_000) return setError('This file is larger than 200 KB. Split it into files of at most 1,000 rows.');
    setBusy(true);
    try {
      const text = await picked.text();
      setFile({ name: picked.name, text });
      setPlan(await api.importItems(text, true));
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };

  const commit = async () => {
    setBusy(true);
    setError(null);
    try {
      const done = await api.importItems(file.text, false);
      toast(`Imported ${file.name}: ${plural(done.creates.length, 'item')} added, ${formatInt(done.updates.length)} changed.`);
      onImported?.();
      onClose();
    } catch (e) {
      setError(e.message);
      setBusy(false);
    }
  };

  const changes = plan ? [...plan.creates.map((c) => ({ ...c, kind: 'new' })), ...plan.updates.map((u) => ({ ...u, kind: 'change' }))].sort((a, b) => a.line - b.line) : [];
  const count = plan ? plan.creates.length + plan.updates.length : 0;

  return (
    <dialog ref={ref} className="dialog wide" aria-labelledby={titleId} onCancel={(e) => { e.preventDefault(); onClose(); }}>
      <div className="dialog-body">
        <h2 id={titleId}>Import items from a CSV file</h2>
        <p className="secondary">
          Rows are matched to items by SKU. A new SKU is added and needs a name, price and category. An existing item gets only the values that differ, and a
          changed stock is recorded as a correction. The first line names the columns: sku, name, category, price, stock, reorder_level.
        </p>
        <div className="field">
          <label htmlFor={fileId}>CSV file</label>
          <input id={fileId} className="input" type="file" name="csv" accept=".csv,text/csv" onChange={choose} />
        </div>

        <div aria-live="polite">
          {busy && !plan && <p className="muted small">Checking the file…</p>}
          {error && <Notice tone="bad" slim>{error}</Notice>}
          {plan && (
            <>
              <p className="import-summary">
                <strong>{plural(plan.rows, 'row')}</strong>: {plural(plan.creates.length, 'new item')}, {formatInt(plan.updates.length)} changed, {formatInt(plan.unchanged)} unchanged.
                {plan.newCategories.length > 0 && ` ${plural(plan.newCategories.length, 'new category', 'new categories')}: ${plan.newCategories.join(', ')}.`}
                {plan.ignored.length > 0 && ` Columns not used: ${plan.ignored.join(', ')}.`}
              </p>
              {plan.errors.length > 0 && (
                <Notice tone="bad" slim>
                  <span>
                    {plural(plan.errors.length, 'line has', 'lines have')} a problem. Nothing is imported until the file is fixed.
                    <ul className="import-errors">
                      {plan.errors.slice(0, SHOWN).map((e, i) => (
                        <li key={i}>{e.line ? `Line ${e.line}: ` : ''}{e.message}</li>
                      ))}
                      {plan.errors.length > SHOWN && <li>…and {formatInt(plan.errors.length - SHOWN)} more.</li>}
                    </ul>
                  </span>
                </Notice>
              )}
              {plan.ok && count === 0 && <Notice tone="ok" slim>The file matches the data already here. There is nothing to import.</Notice>}
              {plan.ok && count > 0 && (
                <div className="table-wrap import-preview">
                  <table className="table">
                    <thead><tr><th className="num">Line</th><th>SKU</th><th>What changes</th></tr></thead>
                    <tbody>
                      {changes.slice(0, SHOWN).map((c) => (
                        <tr key={c.line}>
                          <td className="num">{c.line}</td>
                          <td className="nowrap">{c.sku}</td>
                          <td>
                            {c.kind === 'new'
                              ? `New item “${c.name}” in ${c.category} at ${formatNumber(c.price)}, stock ${formatInt(c.stock)}`
                              : Object.entries(c.changes).map(([f, v]) => `${FIELD[f] ?? f} ${show(v.from)} → ${show(v.to)}`).join(', ')}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  {changes.length > SHOWN && <p className="muted small">…and {formatInt(changes.length - SHOWN)} more.</p>}
                </div>
              )}
              {plan.ok && count > 0 && !plan.can_import && (
                <Notice tone="warn" slim>This node cannot write data. Open the executor’s dashboard to import this file.</Notice>
              )}
            </>
          )}
        </div>

        <div className="dialog-actions">
          <button type="button" className="btn ghost" onClick={onClose}>Go Back</button>
          <button type="button" className="btn primary" onClick={commit} disabled={busy || !plan?.ok || count === 0 || !plan?.can_import}>
            {busy && plan ? 'Importing…' : plan?.ok && count > 0 ? `Import ${plural(count, 'Change')}` : 'Import'}
          </button>
        </div>
      </div>
    </dialog>
  );
}
