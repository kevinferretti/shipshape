import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    root: './sdk',
    globals: true,
    environment: 'node',
    include: ['src/**/*.test.ts'],
  },
});
