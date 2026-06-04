import type { ITokenStore, ShipTokenSet } from '../types.js';

export type BrowserStorageLike = {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
};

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

function getDefaultLocalStorage(): BrowserStorageLike {
  const storage = globalThis.localStorage as BrowserStorageLike | undefined;
  if (!storage) {
    throw new Error('BrowserLocalStorageTokenStore requires globalThis.localStorage or an injected storage.');
  }

  return storage;
}
