import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  base: process.env.VITE_AUDIT_BASE_PATH || '/',
  plugins: [react()],
  server: {
    port: 5178,
    host: '127.0.0.1',
  },
});
