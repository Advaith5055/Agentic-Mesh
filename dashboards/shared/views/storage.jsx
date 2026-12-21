/**
 * Storage: how large this node's logs are, which are kept in full and why, and a control that
 * moves old diagnostic rows into archive files next to the database.
 */
import { useId, useState } from 'react';
import { useLoader, useMesh } from '../store.jsx';
import { formatBytes, formatInt } from '../format.js';
import { ConfirmDialog, Loading, Notice, Panel, RelativeTime, useToast } from '../ui.jsx';

export function StoragePanel() {
  const { api } = useMesh();
  const toast = useToast();
  const storage = useLoader(() => api.storage(), [api]);
  const [days, setDays] = useState('30');
  const [preview, setPreview] = useState(null);
  const [busy, setBusy] = useState(false);
  const daysId = useId();
  const data = storage.data;
  const valid = /^\d{1,4}$/.test(days) && Number(days) >= 1;

  const check = async (event) => {
    event.preventDefault();
    if (!valid) return;
    setBusy(true);
    try {
      const result = await api.archiveLogs(Number(days), true);
      if (result.rows === 0) toast(`Nothing is older than ${days} days. No rows to archive.`);
      else setPreview(result);
    } catch (error) {
      toast(error.message, { tone: 'bad' });
    } finally {
      setBusy(false);
    }
  };
  const archive = async () => {
    setBusy(true);
    try {
      const result = await api.archiveLogs(preview.days, false);
      toast(`Moved ${formatInt(result.rows)} rows into ${formatInt(result.tables.filter((t) => t.file).length)} archive files.`);
      setPreview(null);
      storage.reload();
    } catch (error) {
      toast(error.message, { tone: 'bad' });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Panel
      title="Storage"
      hint={data ? `Database ${formatBytes(data.database_bytes)} · ${formatInt(data.archive.files.length)} archive ${data.archive.files.length === 1 ? 'file' : 'files'}${data.archive.bytes ? `, ${formatBytes(data.archive.bytes)}` : ''}` : undefined}
    >
      {storage.error && !data ? (
        <Notice tone="bad" slim>{storage.error.message}</Notice>
      ) : !data ? (
        <Loading />
      ) : (
        <>
          <div className="table-wrap">
            <table className="table">
              <thead><tr><th>Log</th><th className="num">Rows</th><th>Oldest entry</th><th>Kept</th></tr></thead>
              <tbody>
                {data.logs.map((log) => (
                  <tr key={log.table}>
                    <td>{log.label}</td>
                    <td className="num">{formatInt(log.rows)}</td>
                    <td className="nowrap">{log.oldest ? <RelativeTime iso={log.oldest} /> : <span className="muted">—</span>}</td>
                    <td>{log.archivable ? (data.after_days ? `${data.after_days} days, then archived` : 'Until archived') : <>In full. <span className="muted">{log.why}.</span></>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {data.archive.dir ? (
            <form className="archive-form" onSubmit={check}>
              <label htmlFor={daysId}>Archive activity, timings and model calls older than</label>
              <input id={daysId} className="input" name="days" type="number" inputMode="numeric" min="1" max="3650" autoComplete="off" value={days} onChange={(e) => setDays(e.target.value)} aria-invalid={!valid} />
              <span>days</span>
              <button type="submit" className="btn small" disabled={busy || !valid}>{busy && !preview ? 'Checking…' : 'Check…'}</button>
            </form>
          ) : (
            <p className="muted small order-rule">This node keeps its database in memory, so it has nowhere to write archive files.</p>
          )}
          {data.archive.dir && (
            <p className="muted small order-rule">
              Archived rows leave the dashboard and are written as gzip JSON Lines files in <span translate="no">{data.archive.dir}</span>.
              {data.after_days ? ` This node archives by itself after ${data.after_days} days.` : ' Set ARCHIVE_AFTER_DAYS to archive automatically.'}
            </p>
          )}
        </>
      )}
      <ConfirmDialog open={Boolean(preview)} title={`Archive ${formatInt(preview?.rows ?? 0)} rows?`} confirmLabel="Archive Rows" busy={busy} onCancel={() => setPreview(null)} onConfirm={archive}>
        {preview && (
          <>
            <p>
              Rows older than {preview.days} days are written to files next to the database and removed from it:{' '}
              {preview.tables.filter((t) => t.rows).map((t) => `${formatInt(t.rows)} ${t.label.toLowerCase()}`).join(', ')}.
            </p>
            <p>They no longer appear in the dashboard. The replication ledger and the audit trail are not touched.</p>
          </>
        )}
      </ConfirmDialog>
    </Panel>
  );
}
