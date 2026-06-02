import type { ITokenStore, ShipTokenSet } from '../types.js';

export type BrowserStorageLike = {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
};

export class MemoryTokenStore implements ITokenStore {
  private tokens: ShipTokenSet | null;

  constructor(initialTokens: ShipTokenSet | null = null) {
    this.tokens = initialTokens;
  }

  async save(tokens: ShipTokenSet): Promise<void> {
    this.tokens = tokens;
  }

  async load(): Promise<ShipTokenSet | null> {
    return this.tokens;
  }

  async clear(): Promise<void> {
    this.tokens = null;
  }
}

export class BrowserLocalStorageTokenStore implements ITokenStore {
  constructor(
    private readonly key = 'ship.tokens',
    private readonly storage: BrowserStorageLike = getDefaultLocalStorage(),
  ) {}

  async save(tokens: ShipTokenSet): Promise<void> {
    this.storage.setItem(this.key, JSON.stringify(tokens));
  }

  async load(): Promise<ShipTokenSet | null> {
    const value = this.storage.getItem(this.key);
    return value ? JSON.parse(value) as ShipTokenSet : null;
  }

  async clear(): Promise<void> {
    this.storage.removeItem(this.key);
  }
}

export class FileTokenStore implements ITokenStore {
  constructor(private readonly filePath: string = defaultTokenPath()) {}

  async save(tokens: ShipTokenSet): Promise<void> {
    const [{ chmod, mkdir, writeFile }, { dirname }] = await Promise.all([
      import('node:fs/promises'),
      import('node:path'),
    ]);

    await mkdir(dirname(this.filePath), { recursive: true, mode: 0o700 });
    await writeFile(this.filePath, `${JSON.stringify(tokens, null, 2)}\n`, {
      mode: 0o600,
    });
    await chmod(this.filePath, 0o600);
  }

  async load(): Promise<ShipTokenSet | null> {
    const { readFile } = await import('node:fs/promises');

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
    const { rm } = await import('node:fs/promises');
    await rm(this.filePath, { force: true });
  }
}

function getDefaultLocalStorage(): BrowserStorageLike {
  const storage = globalThis.localStorage as BrowserStorageLike | undefined;
  if (!storage) {
    throw new Error('BrowserLocalStorageTokenStore requires globalThis.localStorage or an injected storage.');
  }

  return storage;
}

function defaultTokenPath(): string {
  const envPath = typeof process !== 'undefined' ? process.env.SHIP_TOKEN_STORE_PATH : undefined;
  if (envPath) {
    return envPath;
  }

  const home = typeof process !== 'undefined'
    ? process.env.HOME ?? process.env.USERPROFILE
    : undefined;
  if (!home) {
    throw new Error('FileTokenStore requires a file path when no home directory is available.');
  }

  return `${home}/.ship/tokens.json`;
}
