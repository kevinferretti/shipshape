import { randomUUID } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';

const REQUEST_ID_HEADER = 'x-request-id';
const REQUEST_ID_SYMBOL = Symbol.for('ship.publicRequestId');

type RequestWithPublicId = Request & {
  [REQUEST_ID_SYMBOL]?: string;
};

export function publicRequestIdMiddleware(
  req: Request,
  res: Response,
  next: NextFunction
): void {
  const inboundRequestId = req.get(REQUEST_ID_HEADER);
  const requestId = inboundRequestId && inboundRequestId.trim().length > 0
    ? inboundRequestId
    : randomUUID();

  (req as RequestWithPublicId)[REQUEST_ID_SYMBOL] = requestId;
  res.setHeader(REQUEST_ID_HEADER, requestId);
  next();
}

export function getPublicRequestId(req: Request): string {
  const existing = (req as RequestWithPublicId)[REQUEST_ID_SYMBOL];
  if (existing) {
    return existing;
  }

  const inboundRequestId = req.get?.(REQUEST_ID_HEADER);
  return inboundRequestId && inboundRequestId.trim().length > 0
    ? inboundRequestId
    : randomUUID();
}
