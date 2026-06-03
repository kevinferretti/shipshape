import type { Plugin } from 'vite';
import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import svgr from 'vite-plugin-svgr';
import { dirname, resolve } from 'path';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';

// Read API port from environment or .ports file (created by scripts/dev.sh)
function getApiPort(): number {
  // Check for explicit API_PORT env var first (used by testcontainers)
  if (process.env.API_PORT) {
    return parseInt(process.env.API_PORT, 10);
  }

  const portsFile = resolve(__dirname, '../.ports');
  if (existsSync(portsFile)) {
    const content = readFileSync(portsFile, 'utf-8');
    const match = content.match(/^API=(\d+)/m);
    if (match) return parseInt(match[1], 10);
  }
  // Fallback to default
  return 3000;
}

function auditBundleStatsPlugin(statsPath: string | undefined): Plugin | null {
  if (!statsPath) return null;

  return {
    name: 'ship-audit-bundle-stats',
    apply: 'build',
    generateBundle(_options, bundle) {
      const chunks = Object.entries(bundle)
        .filter((entry): entry is [string, Extract<(typeof bundle)[string], { type: 'chunk' }>] => entry[1].type === 'chunk')
        .map(([fileName, chunk]) => ({
          fileName,
          name: chunk.name,
          isEntry: chunk.isEntry,
          isDynamicEntry: chunk.isDynamicEntry,
          facadeModuleId: normalizeModuleId(chunk.facadeModuleId),
          imports: chunk.imports,
          dynamicImports: chunk.dynamicImports,
          modules: Object.entries(chunk.modules).map(([id, moduleInfo]) => ({
            id: normalizeModuleId(id),
            renderedLength: moduleInfo.renderedLength,
            originalLength: moduleInfo.originalLength,
            renderedExports: moduleInfo.renderedExports,
            removedExports: moduleInfo.removedExports,
          })),
        }));

      const assets = Object.entries(bundle)
        .filter((entry): entry is [string, Extract<(typeof bundle)[string], { type: 'asset' }>] => entry[1].type === 'asset')
        .map(([fileName, asset]) => ({
          fileName,
          name: asset.name,
          originalFileNames: asset.originalFileNames,
          sourceLength: typeof asset.source === 'string' ? asset.source.length : asset.source.byteLength,
        }));

      mkdirSync(dirname(statsPath), { recursive: true });
      writeFileSync(statsPath, JSON.stringify({
        generatedAt: new Date().toISOString(),
        chunks,
        assets,
      }, null, 2));
    },
  };
}

function normalizeModuleId(id: string | null): string | null {
  if (!id) return null;

  const repoRoot = resolve(__dirname, '..').replaceAll('\\', '/');
  const normalized = id.replaceAll('\\', '/');
  return normalized.startsWith(`${repoRoot}/`) ? normalized.slice(repoRoot.length + 1) : normalized;
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), 'VITE_');
  const apiPort = getApiPort();
  const apiHost = process.env.API_HOST || '127.0.0.1';

  // Proxy configuration shared between dev and preview servers
  const proxyConfig = {
    '/api': {
      target: `http://${apiHost}:${apiPort}`,
      changeOrigin: true,
    },
    '/collaboration': {
      target: `http://${apiHost}:${apiPort}`,
      changeOrigin: true,
      ws: true,
    },
    '/events': {
      target: `http://${apiHost}:${apiPort}`,
      changeOrigin: true,
      ws: true,
    },
    '/oauth': {
      target: `http://${apiHost}:${apiPort}`,
      changeOrigin: true,
    },
  };

  return {
    plugins: [
      react(),
      svgr({
        // Allow importing SVGs as React components with ?react suffix
        // e.g., import CheckIcon from '@uswds/uswds/dist/img/usa-icons/check.svg?react'
        svgrOptions: {
          // Use currentColor for fill to match existing icon patterns
          plugins: ['@svgr/plugin-svgo', '@svgr/plugin-jsx'],
          svgoConfig: {
            plugins: [
              {
                name: 'preset-default',
                params: {
                  overrides: {
                    removeViewBox: false,
                  },
                },
              },
              // Replace hardcoded colors with currentColor
              {
                name: 'convertColors',
                params: {
                  currentColor: true,
                },
              },
            ],
          },
        },
      }),
      auditBundleStatsPlugin(process.env.AUDIT_BUNDLE_STATS_PATH),
    ],
    resolve: {
      alias: {
        '@': resolve(__dirname, './src'),
      },
    },
    server: {
      port: parseInt(env.VITE_PORT || '5173'),
      strictPort: true,
      proxy: proxyConfig,
    },
    // Preview server config - used by `vite preview` for E2E tests
    // This is MUCH lighter weight than the dev server (no HMR, no watchers)
    preview: {
      port: parseInt(env.VITE_PORT || '4173'),
      strictPort: true,
      proxy: proxyConfig,
    },
  };
});
