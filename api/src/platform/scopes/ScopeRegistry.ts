export type ScopeDefinition = {
  name: PublicScope;
  resource: 'documents' | 'issues' | 'sprints' | 'webhooks';
  action: 'read' | 'write' | 'manage';
  description: string;
};

export const PUBLIC_SCOPES = [
  'documents:read',
  'documents:write',
  'issues:read',
  'issues:write',
  'sprints:read',
  'sprints:write',
  'webhooks:manage',
] as const;

export type PublicScope = typeof PUBLIC_SCOPES[number];

const SCOPE_DEFINITIONS: readonly ScopeDefinition[] = [
  {
    name: 'documents:read',
    resource: 'documents',
    action: 'read',
    description: 'Read workspace-visible public document resources.',
  },
  {
    name: 'documents:write',
    resource: 'documents',
    action: 'write',
    description: 'Create and update public document resources.',
  },
  {
    name: 'issues:read',
    resource: 'issues',
    action: 'read',
    description: 'Read public issue resources.',
  },
  {
    name: 'issues:write',
    resource: 'issues',
    action: 'write',
    description: 'Create and update public issue resources.',
  },
  {
    name: 'sprints:read',
    resource: 'sprints',
    action: 'read',
    description: 'Read public sprint resources.',
  },
  {
    name: 'sprints:write',
    resource: 'sprints',
    action: 'write',
    description: 'Create and update public sprint resources.',
  },
  {
    name: 'webhooks:manage',
    resource: 'webhooks',
    action: 'manage',
    description: 'Manage public webhook subscriptions.',
  },
];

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
