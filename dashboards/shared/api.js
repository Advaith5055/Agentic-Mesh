/**
 * Talks to one mesh node. Served by the node itself, the dashboard uses the same origin; in
 * development (Vite on 5173/5174) it uses the configured node URL, which the operator can change
 * from the sidebar. The choice is kept in localStorage per dashboard.
 */

const STORAGE = {
  node: (app) => `agentic-mesh:${app}:node-url`,
  operator: 'agentic-mesh:operator',
  apiKey: 'agentic-mesh:api-key',
};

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

export function createApi(baseUrl) {
  async function request(method, path, body) {
    const headers = { accept: 'application/json' };
    if (body !== undefined) headers['content-type'] = 'application/json';
    const operator = getOperator();
    if (operator) headers['x-operator'] = operator;
    const key = getApiKey();
    if (key) headers['x-api-key'] = key;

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
      return url.toString();
    },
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
    ledger: (limit = 100) => request('GET', `/api/ledger?limit=${limit}`),
    replication: () => request('GET', '/api/replication'),
    syncNow: () => request('POST', '/api/replication/sync', {}),
    resolveConflict: (id, note) => request('POST', `/api/conflicts/${encodeURIComponent(id)}/resolve`, { note }),
    model: () => request('GET', '/api/model'),
    checkModel: () => request('POST', '/api/model/check', {}),
    audit: (taskId) => request('GET', `/api/audit${taskId ? `?taskId=${encodeURIComponent(taskId)}` : ''}`),
  };
}
