import type { NextFunction, Request, Response } from 'express';
import { ZodError } from 'zod';
import { ApiError, type ApiErrorDetails } from './ApiError.js';
import { getPublicRequestId } from './requestId.js';

export type PublicApiErrorResponse = {
  code: string;
  message: string;
  details: ApiErrorDetails;
  request_id: string;
};

export function publicErrorMiddleware(
  error: unknown,
  req: Request,
  res: Response,
  _next: NextFunction
): void {
  const apiError = normalizePublicError(error);
  const requestId = getPublicRequestId(req);

  res.status(apiError.status).json({
    code: apiError.code,
    message: apiError.message,
    details: apiError.details,
    request_id: requestId,
  } satisfies PublicApiErrorResponse);
}

export function normalizePublicError(error: unknown): ApiError {
  if (error instanceof ApiError) {
    return error;
  }

  if (error instanceof ZodError) {
    return new ApiError('validation_failed', 'Request validation failed', {
      details: error.issues.map((issue) => ({
        path: issue.path,
        message: issue.message,
      })),
    });
  }

  if (isBodyParserError(error)) {
    return new ApiError('validation_failed', 'Request body is invalid JSON', {
      status: error.status,
      details: {},
    });
  }

  return new ApiError('server_error', 'Internal server error', {
    cause: error,
  });
}

function isBodyParserError(error: unknown): error is { status: number; type: string } {
  if (!error || typeof error !== 'object') {
    return false;
  }

  const candidate = error as { status?: unknown; type?: unknown };
  return candidate.status === 400 && candidate.type === 'entity.parse.failed';
}
