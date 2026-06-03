import crypto from 'crypto';

const DEFAULT_TOLERANCE_SECONDS = 300;

export type VerifyWebhookOptions = {
  toleranceSeconds?: number;
  now?: Date | number;
};

export type WebhookHeaders =
  | Record<string, string | string[] | undefined>
  | {
    get(name: string): string | null | undefined;
  };

export type WebhookPayload = string | Uint8Array;

export function verifyWebhook(
  headers: WebhookHeaders,
  rawBody: WebhookPayload,
  signingSecret: string,
  toleranceSeconds?: number,
): boolean;
export function verifyWebhook(
  headers: WebhookHeaders,
  rawBody: WebhookPayload,
  signingSecret: string,
  options?: VerifyWebhookOptions,
): boolean;
export function verifyWebhook(
  rawBody: WebhookPayload,
  signatureHeader: string,
  signingSecret: string,
  options?: VerifyWebhookOptions,
): boolean;
export function verifyWebhook(
  bodyOrHeaders: WebhookPayload | WebhookHeaders,
  signatureOrBody: WebhookPayload,
  signingSecret: string,
  optionsOrTolerance: VerifyWebhookOptions | number = {},
): boolean {
  const rawBody = isWebhookHeaders(bodyOrHeaders) ? signatureOrBody : bodyOrHeaders;
  const signatureHeader = isWebhookHeaders(bodyOrHeaders)
    ? getSignatureHeader(bodyOrHeaders)
    : signatureOrBody;
  const options = normalizeOptions(optionsOrTolerance);

  if (typeof signatureHeader !== 'string') return false;
  const parsed = parseSignatureHeader(signatureHeader);
  if (!parsed) return false;

  const nowSeconds = toUnixSeconds(options.now ?? Date.now());
  const tolerance = options.toleranceSeconds ?? DEFAULT_TOLERANCE_SECONDS;
  if (Math.abs(nowSeconds - parsed.timestamp) > tolerance) {
    return false;
  }

  const expected = crypto
    .createHmac('sha256', signingSecret)
    .update(`${parsed.timestamp}.`)
    .update(rawBody)
    .digest('hex');

  return timingSafeEqualHex(expected, parsed.signature);
}

function normalizeOptions(optionsOrTolerance: VerifyWebhookOptions | number): VerifyWebhookOptions {
  if (typeof optionsOrTolerance === 'number') {
    return { toleranceSeconds: optionsOrTolerance };
  }
  return optionsOrTolerance;
}

function isWebhookHeaders(value: WebhookPayload | WebhookHeaders): value is WebhookHeaders {
  return typeof value === 'object' && value !== null && !ArrayBuffer.isView(value);
}

function getSignatureHeader(headers: WebhookHeaders): string {
  if ('get' in headers && typeof headers.get === 'function') {
    return String(headers.get('Ship-Signature') ?? headers.get('ship-signature') ?? '');
  }

  for (const [name, value] of Object.entries(headers)) {
    if (name.toLowerCase() !== 'ship-signature') continue;
    if (Array.isArray(value)) return value[0] ?? '';
    return value ?? '';
  }

  return '';
}

function parseSignatureHeader(header: string): { timestamp: number; signature: string } | null {
  const parts = new Map(
    header.split(',').map((part) => {
      const [key, ...value] = part.split('=');
      return [key?.trim() ?? '', value.join('=').trim()];
    }),
  );

  const timestamp = Number(parts.get('t'));
  const signature = parts.get('v1');
  if (!Number.isInteger(timestamp) || timestamp <= 0 || !signature || !/^[a-f0-9]{64}$/i.test(signature)) {
    return null;
  }

  return { timestamp, signature };
}

function toUnixSeconds(value: Date | number): number {
  const milliseconds = value instanceof Date ? value.getTime() : value;
  return Math.floor(milliseconds / 1000);
}

function timingSafeEqualHex(expected: string, actual: string): boolean {
  const expectedBuffer = Buffer.from(expected, 'hex');
  const actualBuffer = Buffer.from(actual, 'hex');
  if (expectedBuffer.length !== actualBuffer.length) return false;
  return crypto.timingSafeEqual(expectedBuffer, actualBuffer);
}
