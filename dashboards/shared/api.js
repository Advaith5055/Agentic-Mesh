/**
 * Talks to one mesh node. Served by the node itself, the dashboard uses the same origin; in
 * development (Vite on 5173/5174) it uses the configured node URL, which the operator can change
 * from the sidebar. The choice is kept in localStorage per dashboard.
 */

const STORAGE = {
  node: (app) => `agentic-mesh:${app}:node-url`,
  operator: 'agentic-mesh:operator',
  apiKey: 'agentic-mesh:api-key',
  session: (baseUrl) => `agentic-mesh:session:${baseUrl}`,
};

/** Fired on window when a node says the session is missing or no longer good. */
export const SIGNED_OUT_EVENT = 'agentic-mesh:signed-out';

export class ApiError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function resolveNodeUrl(app, fallback) {
  const fromQuery = new URLSearchParams(window.location.search).get('node');
  if (fromQuery) {
    localStorage.setItem(STORAGE.node(app), fromQuery);
    return fromQuery.replace(/\/$/, '');
  }
  const saved = localStorage.getItem(STORAGE.node(app));
  if (saved) return saved;
  // Built dashboards are served by the node itself.
  if (!import.meta.env.DEV) return window.location.origin;
  return fallback;
}

export function saveNodeUrl(app, url) {
  if (url) localStorage.setItem(STORAGE.node(app), url.replace(/\/$/, ''));
  else localStorage.removeItem(STORAGE.node(app));
}

export const getOperator = () => localStorage.getItem(STORAGE.operator) || '';
export const setOperator = (name) => localStorage.setItem(STORAGE.operator, name.trim().slice(0, 60));
export const getApiKey = () => sessionStorage.getItem(STORAGE.apiKey) || '';
export const setApiKey = (key) => (key ? sessionStorage.setItem(STORAGE.apiKey, key) : sessionStorage.removeItem(STORAGE.apiKey));

// A signed-in operator's session, kept for this browser tab only and per node.
export const getSession = (baseUrl) => sessionStorage.getItem(STORAGE.session(baseUrl)) || '';
export const setSession = (baseUrl, token) => (token ? sessionStorage.setItem(STORAGE.session(baseUrl), token) : sessionStorage.removeItem(STORAGE.session(baseUrl)));

export function createApi(baseUrl) {
  /** Who is asking: the operator's name and, when the node wants one, its API key. */
  function identity() {
    const headers = {};
    const operator = getOperator();
    if (operator) headers['x-operator'] = operator;
    const key = getApiKey();
    if (key) headers['x-api-key'] = key;
    const session = getSession(baseUrl);
    if (session) headers.authorization = `Bearer ${session}`;
    return headers;
  }

  /** The node no longer accepts this session: forget it and let the sign-in screen take over. */
  function signedOut() {
    setSession(baseUrl, '');
    window.dispatchEvent(new Event(SIGNED_OUT_EVENT));
  }

  async function request(method, path, body) {
    const headers = { accept: 'application/json', ...identity() };
    if (body !== undefined) headers['content-type'] = 'application/json';

    let res;
    try {
      res = await fetch(`${baseUrl}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    } catch {
      throw new ApiError(0, 'NETWORK', `Cannot reach the node at ${baseUrl}. Check that it is running.`);
    }
    let data = null;
    try {
      data = await res.json();
    } catch {
      /* empty or non-JSON body */
    }
    if (!res.ok) {
      const e = data?.error ?? {};
      if (res.status === 401 && e.code === 'SIGN_IN_REQUIRED') signedOut();
      const message =
        e.code === 'API_KEY_REQUIRED'
          ? `${getApiKey() ? 'The API key is not accepted' : 'This node needs its API key for changes'}. Enter it under “API key” in the sidebar.`
          : e.message ?? `Request failed (HTTP ${res.status})`;
      throw new ApiError(res.status, e.code ?? `HTTP_${res.status}`, message, e.details);
    }
    return data;
  }

  return {
    baseUrl,
    wsUrl: () => {
      const url = new URL('/ws', baseUrl);
      url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
      const key = getApiKey();
      if (key) url.searchParams.set('apiKey', key);
      const session = getSession(baseUrl);
      if (session) url.searchParams.set('token', session);
      return url.toString();
    },
    session: () => request('GET', '/api/session'),
    signIn: async (name, password) => {
      const session = await request('POST', '/api/login', { name, password });
      setSession(baseUrl, session.token);
      return session;
    },
    signOut: () => signedOut(),
    status: () => request('GET', '/api/status'),
    peers: () => request('GET', '/api/peers'),
    tasks: (status) => request('GET', `/api/tasks${status ? `?status=${encodeURIComponent(status)}` : ''}`),
    task: (id) => request('GET', `/api/tasks/${encodeURIComponent(id)}`),
    createTask: (prompt) => request('POST', '/api/tasks', { prompt }),
    approve: (id, note) => request('POST', `/api/tasks/${encodeURIComponent(id)}/approve`, { note }),
    reject: (id, note) => request('POST', `/api/tasks/${encodeURIComponent(id)}/reject`, { note }),
    cancel: (id) => request('POST', `/api/tasks/${encodeURIComponent(id)}/cancel`, {}),
    execute: (id) => request('POST', `/api/tasks/${encodeURIComponent(id)}/execute`, {}),
    activity: ({ limit = 200, before, taskId } = {}) => {
      const q = new URLSearchParams({ limit: String(limit) });
      if (before) q.set('before', before);
      if (taskId) q.set('taskId', taskId);
      return request('GET', `/api/activity?${q}`);
    },
    tables: () => request('GET', '/api/data'),
    rows: (table, search) => request('GET', `/api/data/${table}?limit=500${search ? `&search=${encodeURIComponent(search)}` : ''}`),
    inventory: (at, category) => {
      const q = new URLSearchParams({ tzOffset: String(new Date().getTimezoneOffset()) });
      if (at) q.set('at', at);
      if (category) q.set('category', category);
      return request('GET', `/api/inventory?${q}`);
    },
    /** Downloads one table as a CSV file through a temporary link, so the request can carry headers. */
    exportCsv: async (table) => {
      let res;
      try {
        res = await fetch(`${baseUrl}/api/export/${encodeURIComponent(table)}.csv`, { headers: identity() });
      } catch {
        throw new ApiError(0, 'NETWORK', `Cannot reach the node at ${baseUrl}. Check that it is running.`);
      }
      if (res.status === 401) signedOut();
      if (!res.ok) throw new ApiError(res.status, `HTTP_${res.status}`, res.status === 401 ? 'Sign in again to export' : `The export failed (HTTP ${res.status})`);
      const name = /filename="([^"]+)"/.exec(res.headers.get('content-disposition') ?? '')?.[1] ?? `${table}.csv`;
      const url = URL.createObjectURL(await res.blob());
      const link = Object.assign(document.createElement('a'), { href: url, download: name });
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
      return { name, rows: Number(res.headers.get('x-rows') ?? 0) };
    },
    importItems: (csv, dryRun = true) => request('POST', '/api/import/items', { csv, dryRun }),
    storage: () => request('GET', '/api/storage'),
    archiveLogs: (days, dryRun) => request('POST', '/api/storage/archive', { days, dryRun }),
    reorders: () => request('GET', '/api/reorders'),
    draftReorder: () => request('POST', '/api/reorders/draft', {}),
    mutate: (operations) => request('POST', '/api/mutations', { operations }),
    history: (table, id) => request('GET', `/api/data/${encodeURIComponent(table)}/${encodeURIComponent(id)}/history`),
    ledger: (limit = 100, filters = {}) => {
      const q = new URLSearchParams({ limit: String(limit) });
      for (const [k, v] of Object.entries(filters)) if (v) q.set(k, v);
      return request('GET', `/api/ledger?${q}`);
    },
    replication: () => request('GET', '/api/replication'),
    syncNow: () => request('POST', '/api/replication/sync', {}),
    conflict: (id) => request('GET', `/api/conflicts/${encodeURIComponent(id)}`),
    resolveConflict: (id, body) => request('POST', `/api/conflicts/${encodeURIComponent(id)}/resolve`, body),
    model: () => request('GET', '/api/model'),
    checkModel: () => request('POST', '/api/model/check', {}),
    audit: (taskId) => request('GET', `/api/audit${taskId ? `?taskId=${encodeURIComponent(taskId)}` : ''}`),
    agents: () => request('GET', '/api/agents'),
    conversations: ({ taskId, limit = 100 } = {}) => {
      const q = new URLSearchParams({ limit: String(limit) });
      if (taskId) q.set('task', taskId);
      return request('GET', `/api/conversations?${q}`);
    },
    conversation: (id) => request('GET', `/api/conversations/${encodeURIComponent(id)}`),
    startDiscussion: ({ topic, withNode, maxTurns }) => request('POST', '/api/conversations', { topic, with: withNode || undefined, maxTurns: maxTurns || undefined }),
    stopConversation: (id) => request('POST', `/api/conversations/${encodeURIComponent(id)}/stop`, {}),
    scenarios: () => request('GET', '/api/scenarios'),
    runScenario: (id, options = {}) => request('POST', `/api/scenarios/${encodeURIComponent(id)}/run`, options),
    heal: () => request('POST', '/api/faults', { heal: true }),
  };
}
