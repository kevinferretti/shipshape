import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

describe('CLI dependency boundary', () => {
  it('imports the SDK package but not API source', () => {
    const cliRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
    const files = listTypeScriptFiles(join(cliRoot, 'src')).map((file) => relative(cliRoot, file));

    const violations = files.flatMap((file) => {
      const absolutePath = join(cliRoot, file);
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
          || specifier.startsWith('../../api/')
        ))
        .map((specifier) => `${relative(cliRoot, absolutePath)} imports ${specifier}`);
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
