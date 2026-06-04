import type { NextFunction, Request, Response } from 'express';
import { ApiError } from '../api-errors/ApiError.js';
import { scopeRegistry, type PublicScope } from './ScopeRegistry.js';

export type PublicAuthContext = {
  app: {
    id: string;
    clientId: string;
    name: string;
  };
  user: {
    id: string;
    email: string;
    name: string;
  };
  workspace: {
    id: string;
    name: string;
    role: string;
  };
  scopes: readonly string[];
  tokenId: string;
  requestId: string;
};

export type PublicAuthenticatedRequest = Request & {
  publicAuth?: PublicAuthContext;
};

export function requireScope(requiredScope: PublicScope) {
  scopeRegistry.assertRegistered(requiredScope);

  return (req: Request, _res: Response, next: NextFunction): void => {
    const scopes = (req as PublicAuthenticatedRequest).publicAuth?.scopes ?? [];

    if (scopes.includes(requiredScope)) {
      next();
      return;
    }

    next(new ApiError('forbidden', `Missing required scope: ${requiredScope}`, {
      details: { required_scope: requiredScope },
    }));
  };
}

export function requireScopes(requiredScopes: readonly PublicScope[]) {
  for (const requiredScope of requiredScopes) {
    scopeRegistry.assertRegistered(requiredScope);
  }

  return (req: Request, _res: Response, next: NextFunction): void => {
    const granted = new Set((req as PublicAuthenticatedRequest).publicAuth?.scopes ?? []);
    const missingScope = requiredScopes.find((scope) => !granted.has(scope));

    if (!missingScope) {
      next();
      return;
    }

    next(new ApiError('forbidden', `Missing required scope: ${missingScope}`, {
      details: {
        required_scope: missingScope,
        required_scopes: requiredScopes,
      },
    }));
  };
}
