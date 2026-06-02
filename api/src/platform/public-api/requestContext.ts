import type { Request } from 'express';

const PUBLIC_API_CONTEXT_SYMBOL = Symbol.for('ship.publicApiContext');

export type PublicApiRequestContext = {
  tokenHash?: string;
  tokenId?: string;
  appId?: string;
  clientId?: string;
  userId?: string;
  workspaceId?: string;
  scopes?: readonly string[];
};

type RequestWithPublicApiContext = Request & {
  [PUBLIC_API_CONTEXT_SYMBOL]?: PublicApiRequestContext;
};

export function mergePublicApiRequestContext(
  req: Request,
  context: PublicApiRequestContext
): PublicApiRequestContext {
  const request = req as RequestWithPublicApiContext;
  request[PUBLIC_API_CONTEXT_SYMBOL] = {
    ...(request[PUBLIC_API_CONTEXT_SYMBOL] ?? {}),
    ...context,
  };
  return request[PUBLIC_API_CONTEXT_SYMBOL];
}

export function getPublicApiRequestContext(req: Request): PublicApiRequestContext {
  return (req as RequestWithPublicApiContext)[PUBLIC_API_CONTEXT_SYMBOL] ?? {};
}
