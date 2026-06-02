import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';

export default defineConfig({
  test: {
    environment: 'node',
  },
  resolve: {
    alias: {
      '@ship/sdk': fileURLToPath(new URL('../../sdk/src/index.ts', import.meta.url)),
    },
  },
});
