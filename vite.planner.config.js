import { defineConfig } from 'vite';
import { dashboardConfig } from './vite.config.shared.js';

export default defineConfig(dashboardConfig({ app: 'planner', port: 5173, nodeUrl: 'http://localhost:3001' }));
