import { defineConfig } from 'vite';
import { dashboardConfig } from './vite.config.shared.js';

export default defineConfig(dashboardConfig({ app: 'executor', port: 5174, nodeUrl: 'http://localhost:3002' }));
