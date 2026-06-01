import type { NextFunction, Request, Response } from 'express';
import { ApiError } from '../api-errors/ApiError.js';

export type PublicAuthContext = {
  scopes: readonly string[];
};

export type PublicAuthenticatedRequest = Request & {
  publicAuth?: PublicAuthContext;
};

export function requireScope(requiredScope: string) {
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
