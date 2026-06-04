import {
  PUBLIC_SCOPE_DEFINITIONS,
  type PublicScope,
  type PublicScopeDefinition,
} from '@ship/shared';

export type ScopeDefinition = PublicScopeDefinition;
export type { PublicScope };

export const PUBLIC_SCOPES = PUBLIC_SCOPE_DEFINITIONS.map((definition) => definition.name) as PublicScope[];

const SCOPE_DEFINITIONS: readonly ScopeDefinition[] = PUBLIC_SCOPE_DEFINITIONS;

export class ScopeRegistry {
  private readonly definitions = new Map<PublicScope, ScopeDefinition>();

  constructor(definitions: readonly ScopeDefinition[] = SCOPE_DEFINITIONS) {
    for (const definition of definitions) {
      this.register(definition);
    }
  }

  register(definition: ScopeDefinition): ScopeDefinition {
    if (this.definitions.has(definition.name)) {
      throw new Error(`Duplicate public scope registration: ${definition.name}`);
    }

    this.definitions.set(definition.name, definition);
    return definition;
  }

  list(): ScopeDefinition[] {
    return [...this.definitions.values()];
  }

  names(): PublicScope[] {
    return this.list().map((definition) => definition.name);
  }

  has(scope: string): scope is PublicScope {
    return this.definitions.has(scope as PublicScope);
  }

  assertRegistered(scope: string): asserts scope is PublicScope {
    if (!this.has(scope)) {
      throw new Error(`Unknown public scope: ${scope}`);
    }
  }

  unregistered(scopes: readonly string[]): string[] {
    return scopes.filter((scope) => !this.has(scope));
  }
}

export const scopeRegistry: ScopeRegistry = new ScopeRegistry();
