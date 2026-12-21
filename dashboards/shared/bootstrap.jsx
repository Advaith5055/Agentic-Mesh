import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { MeshProvider, useMesh } from './store.jsx';
import { resolveNodeUrl } from './api.js';
import { match, useRoute } from './router.js';
import { Shell } from './Shell.jsx';
import { Notice, ToastProvider } from './ui.jsx';
import { SessionGate } from './session.jsx';
import './styles.css';

/**
 * routes: [{ path: '/tasks/:id', title: 'Task' | (params) => string, render: (params) => element }]
 * nav:    (state) => [{ path, label, icon, count }]
 */
export function startDashboard({ app, consoleName, defaultNodeUrl, routes, nav }) {
  const baseUrl = resolveNodeUrl(app, defaultNodeUrl);
  createRoot(document.getElementById('root')).render(
    <StrictMode>
      <ToastProvider>
        <SessionGate baseUrl={baseUrl} consoleName={consoleName}>
          <MeshProvider baseUrl={baseUrl}>
            <Router app={app} consoleName={consoleName} routes={routes} nav={nav} />
          </MeshProvider>
        </SessionGate>
      </ToastProvider>
    </StrictMode>,
  );
}

function Router({ app, consoleName, routes, nav }) {
  const { path } = useRoute();
  const mesh = useMesh();
  let found = null;
  for (const route of routes) {
    const params = match(route.path, path);
    if (params) {
      found = { route, params };
      break;
    }
  }
  const title = found ? (typeof found.route.title === 'function' ? found.route.title(found.params, mesh) : found.route.title) : 'Not found';
  return (
    <Shell app={app} consoleName={consoleName} nav={nav(mesh)} title={title} actions={found?.route.actions?.(mesh)}>
      {found ? found.route.render(found.params) : <Notice tone="warn">There is no page at “{path}”. <a href="#/">Go to the overview</a>.</Notice>}
    </Shell>
  );
}
