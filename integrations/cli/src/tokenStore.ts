import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import type { ITokenStore, ShipTokenSet } from '@ship/sdk';

export class FileTokenStore implements ITokenStore {
  constructor(private readonly filePath: string = defaultTokenPath()) {}

  async save(tokens: ShipTokenSet): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true, mode: 0o700 });
    await writeFile(this.filePath, `${JSON.stringify(tokens, null, 2)}\n`, {
      mode: 0o600,
    });
  }

  async load(): Promise<ShipTokenSet | null> {
    try {
      const contents = await readFile(this.filePath, 'utf8');
      return JSON.parse(contents) as ShipTokenSet;
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
        return null;
      }

      throw error;
    }
  }

  async clear(): Promise<void> {
    await rm(this.filePath, { force: true });
  }
}

function defaultTokenPath(): string {
  return process.env.SHIP_TOKEN_STORE_PATH ?? join(homedir(), '.ship', 'tokens.json');
}
