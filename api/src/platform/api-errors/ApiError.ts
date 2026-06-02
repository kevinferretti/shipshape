export const PUBLIC_API_ERROR_CODES = [
  'unauthorized',
  'missing_bearer',
  'malformed_bearer',
  'invalid_token',
  'token_expired',
  'revoked_app',
  'membership_invalid',
  'forbidden',
  'not_found',
  'validation_failed',
  'rate_limited',
  'invalid_grant',
  'server_error',
] as const;

export type ApiErrorCode = typeof PUBLIC_API_ERROR_CODES[number];

export type ApiErrorDetails = Record<string, unknown> | unknown[];

export class ApiError extends Error {
  readonly code: ApiErrorCode;
  readonly status: number;
  readonly details: ApiErrorDetails;

  constructor(
    code: ApiErrorCode,
    message: string,
    options: {
      status?: number;
      details?: ApiErrorDetails;
      cause?: unknown;
    } = {}
  ) {
    super(message, { cause: options.cause });
    this.name = 'ApiError';
    this.code = code;
    this.status = options.status ?? defaultStatusForCode(code);
    this.details = options.details ?? {};
  }
}

export function defaultStatusForCode(code: ApiErrorCode): number {
  switch (code) {
    case 'unauthorized':
    case 'missing_bearer':
    case 'malformed_bearer':
    case 'invalid_token':
    case 'token_expired':
    case 'revoked_app':
    case 'membership_invalid':
      return 401;
    case 'invalid_grant':
      return 400;
    case 'forbidden':
      return 403;
    case 'not_found':
      return 404;
    case 'validation_failed':
      return 400;
    case 'rate_limited':
      return 429;
    case 'server_error':
      return 500;
  }
}
