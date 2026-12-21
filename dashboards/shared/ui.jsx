import { createContext, useCallback, useContext, useEffect, useId, useRef, useState } from 'react';
import { AlertTriangle, CircleAlert, CircleCheck, Info, Inbox, X } from 'lucide-react';
import { formatDateTime, formatRelative } from './format.js';
import { useNow } from './store.jsx';

export const STATUS_LABELS = {
  QUEUED: 'Queued',
  PLANNED: 'Planned',
  AWAITING_APPROVAL: 'Awaiting approval',
  APPROVED: 'Approved',
  EXECUTING: 'Executing',
  COMPLETED: 'Completed',
  FAILED: 'Failed',
  REJECTED: 'Rejected',
  CANCELLED: 'Cancelled',
};

export const ROLE_LABELS = { peer: 'Peer', router: 'Router', planner: 'Planner', executor: 'Executor', validator: 'Validator' };

export function StatusLabel({ status }) {
  return (
    <span className="status" data-s={status}>
      <span className="dot" aria-hidden="true" />
      {STATUS_LABELS[status] ?? status}
    </span>
  );
}

export function RiskLabel({ level }) {
  if (!level) return null;
  return (
    <span className="risk" data-r={level}>
      <span className="bar" aria-hidden="true"><i /><i /><i /></span>
      {level[0].toUpperCase() + level.slice(1)} risk
    </span>
  );
}

export function PeerStatus({ status }) {
  const label = { online: 'Online', reconnecting: 'Reconnecting', offline: 'Offline' }[status] ?? status;
  return (
    <span className="peer-status" data-p={status}>
      <span className="dot" aria-hidden="true" />
      {label}
    </span>
  );
}

export function RelativeTime({ iso }) {
  const now = useNow(15_000);
  if (!iso) return <span className="muted">—</span>;
  return (
    <time dateTime={iso} title={formatDateTime(iso)}>
      {formatRelative(iso, now)}
    </time>
  );
}

export function Panel({ title, hint, actions, children, flush = false, as: Tag = 'section', id, className = '' }) {
  const headingId = useId();
  return (
    <Tag className={`panel ${className}`} aria-labelledby={title ? headingId : undefined} id={id}>
      {(title || actions) && (
        <div className="panel-head">
          {title && <h2 id={headingId}>{title}</h2>}
          {hint && <span className="hint">{hint}</span>}
          {actions}
        </div>
      )}
      <div className={`panel-body${flush ? ' flush' : ''}`}>{children}</div>
    </Tag>
  );
}

export function Empty({ title, children, icon: Icon = Inbox }) {
  return (
    <div className="empty">
      <Icon aria-hidden="true" />
      <strong>{title}</strong>
      {children && <p>{children}</p>}
    </div>
  );
}

export function Loading({ label = 'Loading…' }) {
  return (
    <p className="loading" role="status">
      {label}
    </p>
  );
}

export function Notice({ tone = 'info', children, action, slim = false, role }) {
  const Icon = { info: Info, warn: AlertTriangle, bad: CircleAlert, ok: CircleCheck }[tone];
  return (
    <div className={`notice ${tone}${slim ? ' slim' : ''}`} role={role ?? (tone === 'bad' ? 'alert' : undefined)}>
      <Icon aria-hidden="true" />
      <div className="stack" style={{ gap: '.25rem' }}>{children}</div>
      {action}
    </div>
  );
}

export function Reading({ label, value, unit, note }) {
  return (
    <div className="reading">
      <span className="label">{label}</span>
      <span className="value">
        {value}
        {unit && <span className="unit">{unit}</span>}
      </span>
      {note && <span className="note">{note}</span>}
    </div>
  );
}

// ---------------------------------------------------------------- toasts

const ToastContext = createContext(null);

export function ToastProvider({ children }) {
  const [toasts, setToasts] = useState([]);
  const dismiss = useCallback((id) => setToasts((t) => t.filter((x) => x.id !== id)), []);
  const push = useCallback(
    (message, { tone = 'info', timeout = 5000 } = {}) => {
      const id = Math.random().toString(36).slice(2);
      setToasts((t) => [...t.slice(-3), { id, message, tone }]);
      if (timeout) setTimeout(() => dismiss(id), timeout);
    },
    [dismiss],
  );
  return (
    <ToastContext.Provider value={push}>
      {children}
      <div className="toasts" aria-live="polite" aria-atomic="false">
        {toasts.map((t) => (
          <div key={t.id} className={`toast ${t.tone}`} role={t.tone === 'bad' ? 'alert' : 'status'}>
            <span>{t.message}</span>
            <button type="button" onClick={() => dismiss(t.id)} aria-label="Dismiss notification">
              <X size={16} aria-hidden="true" />
            </button>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}

export const useToast = () => useContext(ToastContext);

// ---------------------------------------------------------------- confirmation dialog

/** Native <dialog> with focus trapping by the browser; returns focus to the opener on close. */
export function ConfirmDialog({ open, title, children, confirmLabel, tone = 'primary', onConfirm, onCancel, busy = false }) {
  const ref = useRef(null);
  const titleId = useId();
  const opener = useRef(null);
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
  return (
    <dialog ref={ref} className="dialog" onCancel={(e) => { e.preventDefault(); onCancel(); }} aria-labelledby={titleId}>
      <div className="dialog-body">
        <h2 id={titleId}>{title}</h2>
        <div className="secondary">{children}</div>
        <div className="dialog-actions">
          <button type="button" className="btn ghost" onClick={onCancel}>
            Go Back
          </button>
          <button type="button" className={`btn ${tone === 'danger' ? 'danger-solid' : 'primary'}`} onClick={onConfirm} disabled={busy}>
            {busy ? 'Working…' : confirmLabel}
          </button>
        </div>
      </div>
    </dialog>
  );
}

/** Mesh mark: three linked nodes. Drawn for this project. */
export function MeshMark(props) {
  return (
    <svg viewBox="0 0 32 32" fill="none" aria-hidden="true" {...props}>
      <path d="M9 22 16 9l7 13H9Z" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" opacity=".55" />
      <circle cx="16" cy="9" r="4" fill="currentColor" />
      <circle cx="9" cy="22" r="4" fill="currentColor" />
      <circle cx="23" cy="22" r="4" fill="currentColor" />
    </svg>
  );
}
