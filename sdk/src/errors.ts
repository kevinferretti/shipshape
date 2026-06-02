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
  details: ShipApiErrorDetails;
  request_id: string;
};

export class ShipApiError extends Error {
  readonly kind = 'api_error';
  readonly code: ShipApiErrorCode;
  readonly status: number;
  readonly details: ShipApiErrorDetails;
  readonly requestId: string;

  constructor(response: ShipApiErrorResponse, status: number) {
    super(response.message);
    this.name = 'ShipApiError';
    this.code = response.code;
    this.status = status;
    this.details = response.details;
    this.requestId = response.request_id;
  }
}

export class ShipHttpError extends Error {
  readonly kind = 'http_error';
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
  readonly kind = 'network_error';

  constructor(message: string, options: { cause?: unknown } = {}) {
    super(message, options);
    this.name = 'ShipNetworkError';
  }
}

export type ShipSdkError = ShipApiError | ShipHttpError | ShipNetworkError;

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
    && candidate.details !== undefined
    && typeof candidate.request_id === 'string';
}
