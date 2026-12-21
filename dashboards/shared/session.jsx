/**
 * Operator sign-in for the dashboards. A node asks for it once it has operator accounts
 * (`npm run operator -- add <name>`); until then the dashboards open straight away.
 * The session lives in this browser tab only and ends when the tab closes or after the node's
 * session time.
 */
import { createContext, useCallback, useContext, useEffect, useId, useMemo, useRef, useState } from 'react';
import { createApi, SIGNED_OUT_EVENT } from './api.js';
import { MeshMark, Notice, ROLE_LABELS } from './ui.jsx';

const SessionContext = createContext({ operator: null, required: false, signOut: () => {} });
export const useSession = () => useContext(SessionContext);

const ACCOUNT_ROLES = { viewer: 'Viewer', operator: 'Operator', admin: 'Admin' };
export const accountRole = (role) => ACCOUNT_ROLES[role] ?? role;

export function SessionGate({ baseUrl, consoleName, children }) {
  const api = useMemo(() => createApi(baseUrl), [baseUrl]);
  // checking -> open (no sign-in on this node, or node unreachable) | signed-in | signed-out
  const [state, setState] = useState({ phase: 'checking', operator: null, node: null });

  const check = useCallback(async () => {
    try {
      const info = await api.session();
      if (!info.required) setState({ phase: 'open', operator: null, node: info.node });
      else if (info.operator) setState({ phase: 'signed-in', operator: info.operator, node: info.node });
      else setState({ phase: 'signed-out', operator: null, node: info.node });
    } catch {
      // Unreachable or an older node: let the dashboard show its own "node unreachable" state.
      setState({ phase: 'open', operator: null, node: null });
    }
  }, [api]);

  useEffect(() => {
    check();
    const onSignedOut = () => check();
    window.addEventListener(SIGNED_OUT_EVENT, onSignedOut);
    return () => window.removeEventListener(SIGNED_OUT_EVENT, onSignedOut);
  }, [check]);

  const value = useMemo(
    () => ({ operator: state.operator, required: state.phase !== 'open', signOut: () => api.signOut() }),
    [state, api],
  );

  if (state.phase === 'checking') return <div className="signin-wait" role="status">Connecting…</div>;
  if (state.phase === 'signed-out') return <SignIn api={api} node={state.node} consoleName={consoleName} onDone={check} />;
  // The key makes the dashboard start again with a fresh connection after signing in or out.
  return <SessionContext.Provider value={value} key={state.operator?.name ?? 'open'}>{children}</SessionContext.Provider>;
}

function SignIn({ api, node, consoleName, onDone }) {
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const nameRef = useRef(null);
  const nameId = useId();
  const passwordId = useId();
  const errorId = useId();

  useEffect(() => {
    document.title = `Sign in · ${consoleName}`;
    nameRef.current?.focus();
  }, [consoleName]);

  const submit = async (event) => {
    event.preventDefault();
    if (!name.trim() || !password) return setError('Enter your name and password.');
    setBusy(true);
    setError(null);
    try {
      await api.signIn(name.trim(), password);
      onDone();
    } catch (e) {
      setError(e.message);
      setBusy(false);
    }
  };

  return (
    <main className="signin">
      <form className="signin-card" onSubmit={submit} noValidate>
        <div className="signin-brand">
          <MeshMark className="brand-mark" aria-hidden="true" />
          <div>
            <h1>Sign in</h1>
            <p className="muted">
              {consoleName}
              {node ? ` · ${node.name} (${ROLE_LABELS[node.role] ?? node.role} node)` : ''}
            </p>
          </div>
        </div>
        <div className="field">
          <label htmlFor={nameId}>Name</label>
          <input ref={nameRef} id={nameId} className="input" name="username" autoComplete="username" spellCheck={false} autoCapitalize="none" value={name} onChange={(e) => setName(e.target.value)} aria-describedby={error ? errorId : undefined} />
        </div>
        <div className="field">
          <label htmlFor={passwordId}>Password</label>
          <input id={passwordId} className="input" name="password" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} aria-describedby={error ? errorId : undefined} />
        </div>
        <div id={errorId} aria-live="polite">{error && <Notice tone="bad" slim>{error}</Notice>}</div>
        <button type="submit" className="btn primary" disabled={busy}>{busy ? 'Signing In…' : 'Sign In'}</button>
        <p className="muted small">
          Accounts are made on the node’s own machine with <code>npm run operator -- add &lt;name&gt;</code>. What you do here is recorded under your name.
        </p>
      </form>
    </main>
  );
}
