import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

describe('SDK dependency boundary', () => {
  it('does not import API source or the API package', () => {
    const sdkRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
    const files = listTypeScriptFiles(join(sdkRoot, 'src')).map((file) => relative(sdkRoot, file));

    const violations = files.flatMap((file) => {
      const absolutePath = join(sdkRoot, file);
      const source = readFileSync(absolutePath, 'utf8');
      const matches = [...source.matchAll(/\b(?:import|export)\b[^'"]*['"]([^'"]+)['"]/g)];

      return matches
        .map((match) => match[1])
        .filter((specifier): specifier is string => specifier !== undefined)
        .filter((specifier) => (
          specifier === '@ship/api'
          || specifier.startsWith('@ship/api/')
          || specifier.includes('/api/src/')
          || specifier.includes('../api/src')
        ))
        .map((specifier) => `${relative(sdkRoot, absolutePath)} imports ${specifier}`);
    });

    expect(violations).toEqual([]);
  });
});

function listTypeScriptFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const entryPath = join(directory, entry.name);

    if (entry.isDirectory()) {
      return listTypeScriptFiles(entryPath);
    }

    return entry.isFile() && entry.name.endsWith('.ts') ? [entryPath] : [];
  });
}
