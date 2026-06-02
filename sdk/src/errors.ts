export const SHIP_API_ERROR_CODES = [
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

export type ShipApiErrorCode = typeof SHIP_API_ERROR_CODES[number];

export type ShipApiErrorDetails = Record<string, unknown> | unknown[];

export type ShipApiErrorResponse = {
  code: ShipApiErrorCode;
  message: string;
  details?: ShipApiErrorDetails;
  request_id: string;
};

export type ShipApiErrorKind = 'auth' | 'rate_limit' | 'not_found' | 'validation' | 'server';
export type ShipSdkErrorKind = ShipApiErrorKind | 'network';

export type ShipRateLimitMetadata = {
  retryAfter?: string;
  retryAfterSeconds?: number;
  retryAt?: Date;
};

export class ShipApiError<TKind extends ShipApiErrorKind = ShipApiErrorKind> extends Error {
  readonly kind: TKind;
  readonly code: ShipApiErrorCode;
  readonly status: number;
  readonly details: ShipApiErrorDetails | undefined;
  readonly requestId: string;

  constructor(response: ShipApiErrorResponse, status: number);
  constructor(kind: TKind, response: ShipApiErrorResponse, status: number);
  constructor(
    kindOrResponse: TKind | ShipApiErrorResponse,
    responseOrStatus: ShipApiErrorResponse | number,
    status?: number,
  ) {
    const response = typeof kindOrResponse === 'string'
      ? responseOrStatus as ShipApiErrorResponse
      : kindOrResponse;
    const resolvedStatus = typeof kindOrResponse === 'string'
      ? status as number
      : responseOrStatus as number;
    const kind = typeof kindOrResponse === 'string'
      ? kindOrResponse
      : mapShipApiErrorKind(response.code) as TKind;

    super(response.message);
    this.name = 'ShipApiError';
    this.kind = kind;
    this.code = response.code;
    this.status = resolvedStatus;
    this.details = response.details;
    this.requestId = response.request_id;
  }
}

export class ShipAuthError extends ShipApiError<'auth'> {
  constructor(response: ShipApiErrorResponse, status: number) {
    super('auth', response, status);
    this.name = 'ShipAuthError';
  }
}

export class ShipRateLimitError extends ShipApiError<'rate_limit'> {
  readonly retryAfter: string | undefined;
  readonly retryAfterSeconds: number | undefined;
  readonly retryAt: Date | undefined;

  constructor(response: ShipApiErrorResponse, status: number, metadata: ShipRateLimitMetadata = {}) {
    super('rate_limit', response, status);
    this.name = 'ShipRateLimitError';
    this.retryAfter = metadata.retryAfter;
    this.retryAfterSeconds = metadata.retryAfterSeconds;
    this.retryAt = metadata.retryAt;
  }
}

export class ShipNotFoundError extends ShipApiError<'not_found'> {
  constructor(response: ShipApiErrorResponse, status: number) {
    super('not_found', response, status);
    this.name = 'ShipNotFoundError';
  }
}

export class ShipValidationError extends ShipApiError<'validation'> {
  constructor(response: ShipApiErrorResponse, status: number) {
    super('validation', response, status);
    this.name = 'ShipValidationError';
  }
}

export class ShipServerError extends ShipApiError<'server'> {
  constructor(response: ShipApiErrorResponse, status: number) {
    super('server', response, status);
    this.name = 'ShipServerError';
  }
}

export class ShipHttpError extends Error {
  readonly kind = 'server';
  readonly status: number;
  readonly body: unknown;

  constructor(message: string, status: number, body: unknown) {
    super(message);
    this.name = 'ShipHttpError';
    this.status = status;
    this.body = body;
  }
}

export class ShipNetworkError extends Error {
  readonly kind = 'network';

  constructor(message: string, options: { cause?: unknown } = {}) {
    super(message, options);
    this.name = 'ShipNetworkError';
  }
}

export type ShipSdkError =
  | ShipAuthError
  | ShipRateLimitError
  | ShipNotFoundError
  | ShipValidationError
  | ShipServerError
  | ShipHttpError
  | ShipNetworkError;

export function createShipApiError(
  response: ShipApiErrorResponse,
  status: number,
  metadata: { retryAfter?: string | null } = {},
): ShipApiError {
  switch (mapShipApiErrorKind(response.code)) {
    case 'auth':
      return new ShipAuthError(response, status);
    case 'rate_limit':
      return new ShipRateLimitError(response, status, parseRetryAfter(metadata.retryAfter));
    case 'not_found':
      return new ShipNotFoundError(response, status);
    case 'validation':
      return new ShipValidationError(response, status);
    case 'server':
      return new ShipServerError(response, status);
  }
}

function mapShipApiErrorKind(code: ShipApiErrorCode): ShipApiErrorKind {
  switch (code) {
    case 'unauthorized':
    case 'missing_bearer':
    case 'malformed_bearer':
    case 'invalid_token':
    case 'token_expired':
    case 'revoked_app':
    case 'membership_invalid':
    case 'forbidden':
    case 'invalid_grant':
      return 'auth';
    case 'rate_limited':
      return 'rate_limit';
    case 'not_found':
      return 'not_found';
    case 'validation_failed':
      return 'validation';
    case 'server_error':
      return 'server';
  }
}

export function isShipApiError(error: unknown): error is ShipApiError {
  return error instanceof ShipApiError;
}

export function isShipSdkError(error: unknown): error is ShipSdkError {
  return error instanceof ShipApiError
    || error instanceof ShipHttpError
    || error instanceof ShipNetworkError;
}

export function isShipApiErrorResponse(value: unknown): value is ShipApiErrorResponse {
  if (!value || typeof value !== 'object') {
    return false;
  }

  const candidate = value as Partial<ShipApiErrorResponse>;
  return typeof candidate.code === 'string'
    && SHIP_API_ERROR_CODES.includes(candidate.code as ShipApiErrorCode)
    && typeof candidate.message === 'string'
    && typeof candidate.request_id === 'string';
}

function parseRetryAfter(value: string | null | undefined): ShipRateLimitMetadata {
  if (!value) {
    return {};
  }

  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return {
      retryAfter: value,
      retryAfterSeconds: seconds,
    };
  }

  const retryAtMs = Date.parse(value);
  if (Number.isFinite(retryAtMs)) {
    return {
      retryAfter: value,
      retryAt: new Date(retryAtMs),
      retryAfterSeconds: Math.max(0, Math.ceil((retryAtMs - Date.now()) / 1000)),
    };
  }

  return { retryAfter: value };
}
