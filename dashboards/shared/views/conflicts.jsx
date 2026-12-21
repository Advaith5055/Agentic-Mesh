/**
 * Resolve dialog for one replication conflict: both versions side by side, the possible
 * outcomes as the node describes them, and the choice sent back to the node. The node turns the
 * choice into repairs that every node applies; the dashboard decides nothing.
 */
import { useEffect, useId, useRef, useState } from 'react';
import { useLoader, useMesh } from '../store.jsx';
import { Loading, Notice } from '../ui.jsx';
import { formatDateTime } from '../format.js';

const HIDDEN = new Set(['id', 'created_at', 'updated_at', 'category_id', 'item_id', 'supplier_id']);
const LABELS = { sku: 'SKU', reorder_level: 'Reorder level', contact_email: 'Email', stock_after: 'Stock after', occurred_at: 'When' };
const label = (column) => LABELS[column] ?? column.charAt(0).toUpperCase() + column.slice(1).replace(/_/g, ' ');

export function ConflictDialog({ id, onClose, onResolved }) {
  const { api } = useMesh();
  const ref = useRef(null);
  const opener = useRef(null);
  const titleId = useId();
  const detail = useLoader(() => (id ? api.conflict(id) : Promise.resolve(null)), [api, id]);
  const [choice, setChoice] = useState('');
  const [target, setTarget] = useState('theirs');
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const d = detail.data;

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (id && !dialog.open) {
      opener.current = document.activeElement;
      dialog.showModal();
    } else if (!id && dialog.open) {
      dialog.close();
      opener.current?.focus?.();
    }
  }, [id]);
  useEffect(() => {
    setChoice('');
    setError(null);
    setTarget('theirs');
    setValue(d?.choices.find((c) => c.id === 'both')?.suggestion ?? '');
  }, [d?.conflict.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const send = async (body, done) => {
    setBusy(true);
    setError(null);
    try {
      const result = await api.resolveConflict(id, body);
      onResolved(done(result));
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };
  const both = d?.choices.find((c) => c.id === 'both');
  const columns = d ? [...new Set([...Object.keys(d.mine.row ?? {}), ...Object.keys(d.theirs.row ?? {})])].filter((c) => !HIDDEN.has(c)) : [];
  const differs = (c) => d.mine.row && d.theirs.row && d.mine.row[c] !== d.theirs.row[c];
  const cell = (row, c) => (row?.[c] === null || row?.[c] === undefined || row?.[c] === '' ? '—' : String(row[c]));

  return (
    <dialog ref={ref} className="dialog wide" aria-labelledby={titleId} onCancel={(e) => { e.preventDefault(); onClose(); }}>
      <div className="dialog-body">
        <h2 id={titleId}>Resolve conflict</h2>
        {detail.error ? (
          <Notice tone="bad">{detail.error.message}</Notice>
        ) : !d ? (
          <Loading />
        ) : (
          <>
            <p className="secondary">
              On {formatDateTime(d.conflict.detected_at)} this node refused a change from <strong translate="no">{d.conflict.peer_name}</strong>: {d.conflict.reason}. Until this is resolved, the two nodes hold different data.
            </p>

            <div className="table-wrap">
              <table className="table versions-table">
                <thead>
                  <tr>
                    <th scope="col"><span className="sr-only">Field</span></th>
                    <th scope="col">This node has</th>
                    <th scope="col"><span translate="no">{d.conflict.peer_name}</span> has</th>
                  </tr>
                </thead>
                <tbody>
                  {columns.map((c) => (
                    <tr key={c} data-differs={differs(c) || undefined}>
                      <th scope="row">{label(c)}</th>
                      <td className="break">{d.mine.row ? cell(d.mine.row, c) : <span className="muted">no such row</span>}</td>
                      <td className="break">{d.theirs.deleted ? <span className="muted">deleted</span> : cell(d.theirs.row, c)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {d.clash && <p className="muted small">Both rows want {label(d.clash.column)} “{d.clash.value}”, which must be unique.</p>}

            {d.conflict.resolved ? (
              <Notice tone="ok">Resolved: {d.conflict.resolution}</Notice>
            ) : d.choices.length === 0 ? (
              <Notice tone="info">This entry belongs to a row that has its own conflict. Resolve that one and this closes with it, or mark it reviewed.</Notice>
            ) : (
              <fieldset className="choices">
                <legend>What should every node end up with?</legend>
                {d.choices.map((c) => (
                  <label key={c.id} className="choice" data-selected={choice === c.id || undefined}>
                    <input type="radio" name="choice" value={c.id} checked={choice === c.id} onChange={() => setChoice(c.id)} />
                    <span>
                      <strong>{c.label}</strong>
                      <span className="secondary">{c.effect}</span>
                    </span>
                  </label>
                ))}
                {choice === 'both' && both && (
                  <div className="choice-extra">
                    <label className="field">
                      <span>Which row gets the new {label(both.column)}?</span>
                      <select className="select" name="target" value={target} onChange={(e) => setTarget(e.target.value)}>
                        <option value="theirs">{d.theirs.label} (from {d.conflict.peer_name})</option>
                        <option value="mine">{d.mine.label} (this node)</option>
                      </select>
                    </label>
                    <label className="field">
                      <span>New {label(both.column)}</span>
                      <input className="input" name="value" autoComplete="off" spellCheck={false} value={value} onChange={(e) => setValue(e.target.value)} />
                    </label>
                  </div>
                )}
              </fieldset>
            )}
            {error && <Notice tone="bad">{error}</Notice>}
          </>
        )}
        <div className="dialog-actions">
          <button type="button" className="btn ghost" onClick={onClose}>{d?.conflict.resolved ? 'Close' : 'Go Back'}</button>
          {d && !d.conflict.resolved && (
            <>
              <button type="button" className="btn" disabled={busy} onClick={() => send({ note: 'Reviewed; nothing changed' }, () => 'Marked as reviewed. The nodes still differ for this row.')}>
                Mark Reviewed Only
              </button>
              {d.choices.length > 0 && (
                <button
                  type="button"
                  className="btn primary"
                  disabled={busy || !choice || (choice === 'both' && !value.trim())}
                  onClick={() => send({ choice, rename: choice === 'both' ? { target, value: value.trim() } : undefined }, (r) => `${r.summary}. ${r.operations} repair${r.operations === 1 ? '' : 's'} sent to every node.`)}
                >
                  {busy ? 'Resolving…' : 'Resolve on Every Node'}
                </button>
              )}
            </>
          )}
        </div>
      </div>
    </dialog>
  );
}
