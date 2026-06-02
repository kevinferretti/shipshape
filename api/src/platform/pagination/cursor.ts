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
    && candidate.id.length > 0
    && typeof candidate.timestamp === 'string'
    && !Number.isNaN(Date.parse(candidate.timestamp));
}
