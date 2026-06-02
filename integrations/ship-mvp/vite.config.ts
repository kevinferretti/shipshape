import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const shipProxyTarget = process.env.SHIP_PROXY_TARGET || 'http://localhost:3000';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5174,
    strictPort: true,
    proxy: {
      '/ship': {
        target: shipProxyTarget,
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/ship/, ''),
      },
    },
  },
  preview: {
    port: 4174,
    strictPort: true,
    proxy: {
      '/ship': {
        target: shipProxyTarget,
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/ship/, ''),
      },
    },
  },
});
