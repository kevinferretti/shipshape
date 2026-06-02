import crypto from 'crypto';

const DEFAULT_TOLERANCE_SECONDS = 300;

export type VerifyWebhookOptions = {
  toleranceSeconds?: number;
  now?: Date | number;
};

export function verifyWebhook(
  rawBody: string | Buffer,
  signatureHeader: string,
  signingSecret: string,
  options: VerifyWebhookOptions = {},
): boolean {
  const parsed = parseSignatureHeader(signatureHeader);
  if (!parsed) return false;

  const nowSeconds = toUnixSeconds(options.now ?? Date.now());
  const tolerance = options.toleranceSeconds ?? DEFAULT_TOLERANCE_SECONDS;
  if (Math.abs(nowSeconds - parsed.timestamp) > tolerance) {
    return false;
  }

  const body = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : rawBody;
  const expected = crypto
    .createHmac('sha256', signingSecret)
    .update(`${parsed.timestamp}.${body}`)
    .digest('hex');

  return timingSafeEqualHex(expected, parsed.signature);
}

function parseSignatureHeader(header: string): { timestamp: number; signature: string } | null {
  const parts = new Map(
    header.split(',').map((part) => {
      const [key, ...value] = part.split('=');
      return [key, value.join('=')];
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
