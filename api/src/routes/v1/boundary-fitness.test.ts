import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

type ImportViolation = {
  filePath: string;
  importPath: string;
  resolvedPath: string;
};

const currentFilePath = fileURLToPath(import.meta.url);
const publicRoutesDir = path.dirname(currentFilePath);
const internalRoutesDir = path.resolve(publicRoutesDir, '..');

function collectTypeScriptFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const entryPath = path.join(dir, entry);
    const stat = statSync(entryPath);

    if (stat.isDirectory()) {
      return collectTypeScriptFiles(entryPath);
    }

    return entryPath.endsWith('.ts') && !entryPath.endsWith('.test.ts') ? [entryPath] : [];
  });
}

export function findInternalRouteImports(source: string, filePath: string): ImportViolation[] {
  const importPattern = /\b(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/g;
  const violations: ImportViolation[] = [];

  for (const match of source.matchAll(importPattern)) {
    const importPath = match[1];
    if (!importPath?.startsWith('.')) {
      continue;
    }

    const resolvedPath = path.resolve(path.dirname(filePath), importPath);
    const isRouteImport = resolvedPath.startsWith(`${internalRoutesDir}${path.sep}`);
    const isPublicV1Import = resolvedPath.startsWith(`${publicRoutesDir}${path.sep}`);

    if (isRouteImport && !isPublicV1Import) {
      violations.push({ filePath, importPath, resolvedPath });
    }
  }

  return violations;
}

describe('public v1 route boundary', () => {
  it('does not import internal route handlers', () => {
    const violations = collectTypeScriptFiles(publicRoutesDir).flatMap((filePath) =>
      findInternalRouteImports(readFileSync(filePath, 'utf8'), filePath)
    );

    expect(violations).toEqual([]);
  });

  it('flags a deliberate internal route import', () => {
    const deliberateImport = "import documentsRouter from '../documents.js';";
    const violations = findInternalRouteImports(deliberateImport, path.join(publicRoutesDir, 'example.ts'));

    expect(violations).toEqual([
      expect.objectContaining({
        importPath: '../documents.js',
      }),
    ]);
  });
});
