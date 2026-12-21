import { useEffect, useRef, useState } from 'react';
import { Menu, Monitor, Moon, Search, Sun, Unplug } from 'lucide-react';
import { useMesh } from './store.jsx';
import { useRoute } from './router.js';
import { MeshMark, Notice, ROLE_LABELS, useToast } from './ui.jsx';
import { formatTime } from './format.js';
import { getApiKey, getOperator, saveNodeUrl, setApiKey, setOperator } from './api.js';
import { accountRole, useSession } from './session.jsx';
import { useTheme } from './theme.js';
import { Palette, PALETTE_KEYS } from './Palette.jsx';

const CONNECTION_TEXT = {
  connecting: 'Connecting…',
  live: 'Live',
  reconnecting: 'Reconnecting…',
  offline: 'Node unreachable',
};

export function Shell({ app, consoleName, nav, title, actions, children }) {
  const { status, connection, error, api } = useMesh();
  const { path } = useRoute();
  const [menu, setMenu] = useState(false);
  const [palette, setPalette] = useState(false);

  const toggleRef = useRef(null);
  const sidebarRef = useRef(null);

  useEffect(() => setMenu(false), [path]);
  useEffect(() => {
    const onKey = (e) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setPalette((open) => !open);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  useEffect(() => {
    if (!menu) return;
    // Opening the menu moves focus into it; Esc closes it and returns focus to the menu button.
    sidebarRef.current?.querySelector('a, button, input')?.focus();
    const onKey = (e) => {
      if (e.key !== 'Escape') return;
      setMenu(false);
      toggleRef.current?.focus();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [menu]);
  useEffect(() => {
    document.title = `${title} · ${consoleName}${status ? ` · ${status.name}` : ''}`;
  }, [title, consoleName, status]);

  const roleMismatch = status && ((app === 'planner' && status.role === 'executor') || (app === 'executor' && !['executor', 'peer'].includes(status.role)));

  return (
    <div className="app" data-menu={menu ? 'open' : 'closed'}>
      <a href="#main" className="skip-link">Skip to Content</a>
      <aside ref={sidebarRef} className="sidebar" aria-label="Console navigation">
        <a className="brand" href="#/">
          <MeshMark className="brand-mark" />
          <span>
            <span className="brand-name" translate="no">Agentic Mesh</span>
            <br />
            <span className="brand-sub">{consoleName}</span>
          </span>
        </a>
        <nav className="nav" aria-label="Views">
          {nav.map((item) => {
            const active = item.path === '/' ? path === '/' : path === item.path || path.startsWith(`${item.path}/`);
            const Icon = item.icon;
            return (
              <a key={item.path} href={`#${item.path}`} aria-current={active ? 'page' : undefined}>
                <Icon aria-hidden="true" />
                {item.label}
                {item.count ? (
                  <span className="count" aria-label={`${item.count} waiting`}>
                    {item.count}
                  </span>
                ) : null}
              </a>
            );
          })}
        </nav>
        <SidebarFoot app={app} status={status} connection={connection} baseUrl={api.baseUrl} />
      </aside>
      {menu && <div className="scrim" onClick={() => setMenu(false)} aria-hidden="true" />}

      <div className="main">
        <header className="topbar">
          <button ref={toggleRef} type="button" className="btn ghost icon-btn menu-toggle" aria-label="Open navigation" aria-expanded={menu} onClick={() => setMenu(true)}>
            <Menu aria-hidden="true" />
          </button>
          <h1>{title}</h1>
          {actions}
          <button type="button" className="palette-trigger" onClick={() => setPalette(true)} aria-keyshortcuts={PALETTE_KEYS === '⌘K' ? 'Meta+K' : 'Control+K'}>
            <Search aria-hidden="true" />
            <span className="palette-trigger-text">Jump to…</span>
            <kbd>{PALETTE_KEYS}</kbd>
          </button>
          <span className="conn" data-state={connection} role="status" aria-live="polite">
            <span className="dot" aria-hidden="true" />
            {CONNECTION_TEXT[connection]}
          </span>
        </header>
        <main id="main" className="content" tabIndex={-1}>
          {connection === 'offline' && (
            <Notice tone="bad">
              <strong>Cannot reach the node at {api.baseUrl}.</strong>
              <span>{error} Start it with <code>npm start</code> (or <code>npm run mesh</code>) or change the node address in the sidebar. The page retries on its own.</span>
            </Notice>
          )}
          {connection === 'reconnecting' && status && (
            <Notice tone="warn">Live updates paused. Showing the last known state while the connection comes back.</Notice>
          )}
          {roleMismatch && (
            <Notice tone="warn">
              This node is a <strong>{ROLE_LABELS[status.role]}</strong>. The {consoleName.toLowerCase()} is meant for{' '}
              {app === 'planner' ? 'planner or peer' : 'executor or peer'} nodes, so some actions will be refused.
            </Notice>
          )}
          {status?.faults?.isolated && <IsolationNotice until={status.faults.until} />}
          {status?.warnings?.map((w) => (
            <Notice key={w} tone="warn" slim>{w}</Notice>
          ))}
          {children}
        </main>
      </div>
      <Palette open={palette} onClose={() => setPalette(false)} nav={nav} />
    </div>
  );
}

function SidebarFoot({ app, status, connection, baseUrl }) {
  const [address, setAddress] = useState(baseUrl);
  const [operator, setOperatorState] = useState(getOperator());
  const session = useSession();

  const connect = (e) => {
    e.preventDefault();
    const value = address.trim();
    if (!/^https?:\/\/[^\s]+$/i.test(value)) return;
    saveNodeUrl(app, value);
    window.location.reload();
  };

  return (
    <div className="sidebar-foot">
      <div>
        <div className="row tight">
          <span className="conn" data-state={connection}>
            <span className="dot" aria-hidden="true" />
          </span>
          <strong className="truncate" translate="no">{status?.name ?? 'No node'}</strong>
        </div>
        <div className="muted">
          {status ? `${ROLE_LABELS[status.role]} node · ${status.node_id}` : 'Not connected'}
        </div>
      </div>
      {session.operator && (
        <div className="signed-in">
          <span>
            Signed in as <strong translate="no">{session.operator.name}</strong>
            <span className="muted"> · {accountRole(session.operator.role)}</span>
          </span>
          <button type="button" className="btn small ghost" onClick={session.signOut}>Sign Out</button>
        </div>
      )}
      <ThemeSwitch />
      <details open={!status || status.api_key_required || undefined}>
        <summary>{session.operator ? 'Connection' : 'Connection and operator'}</summary>
        <div className="stack" style={{ gap: '.75rem' }}>
      <form onSubmit={connect} className="stack" style={{ gap: '.375rem' }}>
        <label>
          Node address
          <input
            className="input"
            name="node-url"
            type="url"
            inputMode="url"
            autoComplete="off"
            spellCheck={false}
            value={address}
            onChange={(e) => setAddress(e.target.value)}
            placeholder="http://localhost:3001…"
          />
        </label>
        {address.trim() !== baseUrl && (
          <button type="submit" className="btn small">Connect to Node</button>
        )}
      </form>
      {!session.operator && (
      <label>
        Operator name (for the audit trail)
        <input
          className="input"
          name="operator"
          autoComplete="off"
          value={operator}
          onChange={(e) => {
            setOperatorState(e.target.value);
            setOperator(e.target.value);
          }}
          placeholder="e.g. Lab operator…"
        />
      </label>
      )}
      {status?.api_key_required && <ApiKeyField />}
        </div>
      </details>
    </div>
  );
}

/** Shown only when the node sets MESH_API_KEY. Kept for this browser tab only (sessionStorage). */
function ApiKeyField() {
  const [key, setKey] = useState(getApiKey());
  return (
    <label>
      API key (this node requires one for changes)
      <input
        className="input"
        name="api-key"
        type="password"
        autoComplete="off"
        spellCheck={false}
        value={key}
        onChange={(e) => {
          setKey(e.target.value);
          setApiKey(e.target.value.trim());
        }}
        aria-invalid={!key || undefined}
        placeholder="MESH_API_KEY value…"
      />
    </label>
  );
}

/** Shown on every page while a scenario has cut this node off from the mesh. */
function IsolationNotice({ until }) {
  const { api, reload } = useMesh();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  return (
    <Notice
      tone="warn"
      role="status"
      action={
        <button
          type="button"
          className="btn small"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            try {
              await api.heal();
              await reload();
            } catch (e) {
              toast(e.message, { tone: 'bad' });
            } finally {
              setBusy(false);
            }
          }}
        >
          <Unplug aria-hidden="true" />
          Reconnect now
        </button>
      }
    >
      <strong>This node is cut off from the mesh.</strong>
      <span>The fault switch (used by the partition scenario) is dropping its mesh messages. It reconnects on its own at {formatTime(until)}.</span>
    </Notice>
  );
}

const THEME_CHOICES = [
  { id: 'system', label: 'System', icon: Monitor },
  { id: 'light', label: 'Light', icon: Sun },
  { id: 'dark', label: 'Dark', icon: Moon },
];

function ThemeSwitch() {
  const [theme, setTheme] = useTheme();
  return (
    <div className="theme-switch" role="group" aria-label="Colour theme">
      {THEME_CHOICES.map(({ id, label, icon: Icon }) => (
        <button key={id} type="button" aria-pressed={theme === id} onClick={() => setTheme(id)}>
          <Icon aria-hidden="true" />
          {label}
        </button>
      ))}
    </div>
  );
}
