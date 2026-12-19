import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';

/**
 * One Vite config per dashboard. Both share dashboards/shared.
 * DASHBOARD_NODE_URL overrides which node the dev server talks to by default;
 * the dashboard also accepts ?node=http://host:port at runtime.
 */
export function dashboardConfig({ app, port, nodeUrl }) {
  const root = fileURLToPath(new URL(`./dashboards/${app}`, import.meta.url));
  return {
    root,
    base: './',
    plugins: [react()],
    define: {
      __DEFAULT_NODE_URL__: JSON.stringify(process.env.DASHBOARD_NODE_URL || nodeUrl),
    },
    server: {
      host: process.env.DASHBOARD_HOST || 'localhost',
      port: Number(process.env.DASHBOARD_PORT) || port,
      strictPort: true,
      fs: { allow: [fileURLToPath(new URL('./dashboards', import.meta.url))] },
    },
    preview: { port: Number(process.env.DASHBOARD_PORT) || port, strictPort: true },
    build: {
      outDir: fileURLToPath(new URL(`./dist/${app}`, import.meta.url)),
      emptyOutDir: true,
      sourcemap: false,
    },
  };
}
