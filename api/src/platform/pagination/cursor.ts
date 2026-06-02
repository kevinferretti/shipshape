import { ApiError } from '../api-errors/ApiError.js';

export type StableDocumentCursor = {
  id: string;
  timestamp: string;
};

export function encodeStableDocumentCursor(cursor: StableDocumentCursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

export function decodeStableDocumentCursor(cursor: string): StableDocumentCursor {
  try {
    const decoded = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as unknown;

    if (!isStableDocumentCursor(decoded)) {
      throw new Error('Invalid cursor shape');
    }

    return decoded;
  } catch (error) {
    throw new ApiError('validation_failed', 'Invalid pagination cursor', {
      details: { cursor: 'Cursor must be an opaque cursor returned by this endpoint' },
      cause: error,
    });
  }
}

function isStableDocumentCursor(value: unknown): value is StableDocumentCursor {
  if (!value || typeof value !== 'object') {
    return false;
  }

  const candidate = value as Partial<StableDocumentCursor>;
  return typeof candidate.id === 'string'
    && isUuid(candidate.id)
    && typeof candidate.timestamp === 'string'
    && isStrictIsoTimestamp(candidate.timestamp);
}

function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

function isStrictIsoTimestamp(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\.(\d{3}|\d{6})Z$/.exec(value);
  if (!match) {
    return false;
  }

  const yearText = match[1]!;
  const monthText = match[2]!;
  const dayText = match[3]!;
  const hourText = match[4]!;
  const minuteText = match[5]!;
  const secondText = match[6]!;
  const fractionalText = match[7]!;
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const hour = Number(hourText);
  const minute = Number(minuteText);
  const second = Number(secondText);
  const millisecond = Number(fractionalText.slice(0, 3));
  const timestamp = new Date(Date.UTC(year, month - 1, day, hour, minute, second, millisecond));

  return timestamp.getUTCFullYear() === year
    && timestamp.getUTCMonth() === month - 1
    && timestamp.getUTCDate() === day
    && timestamp.getUTCHours() === hour
    && timestamp.getUTCMinutes() === minute
    && timestamp.getUTCSeconds() === second
    && timestamp.getUTCMilliseconds() === millisecond;
}
