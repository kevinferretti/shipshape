import { describe, expect, it, vi } from 'vitest';
import type { NextFunction, Request, Response } from 'express';
import { ERROR_CODES, HTTP_STATUS } from '@ship/shared';
import { createApp } from '../../app.js';
import { rejectLegacyPublicAuth } from './index.js';

describe('public v1 auth isolation', () => {
  it('boots an empty public v1 router', () => {
    expect(() => createApp()).not.toThrow();
  });

  it('passes requests without legacy auth to public route handling', () => {
    const req = publicRequest();
    const res = publicResponse();
    const next = vi.fn() as NextFunction;

    rejectLegacyPublicAuth(req, res, next);

    expect(next).toHaveBeenCalledOnce();
    expect(res.status).not.toHaveBeenCalled();
  });

  it('rejects legacy ship API tokens before public route handling', () => {
    const req = publicRequest({ authorization: 'Bearer ship_test_token' });
    const res = publicResponse();
    const next = vi.fn() as NextFunction;

    rejectLegacyPublicAuth(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(HTTP_STATUS.UNAUTHORIZED);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        error: expect.objectContaining({ code: ERROR_CODES.UNAUTHORIZED }),
      })
    );
  });

  it('rejects legacy session cookies before public route handling', () => {
    const req = publicRequest(undefined, { session_id: 'test-session' });
    const res = publicResponse();
    const next = vi.fn() as NextFunction;

    rejectLegacyPublicAuth(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(HTTP_STATUS.UNAUTHORIZED);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        error: expect.objectContaining({ code: ERROR_CODES.UNAUTHORIZED }),
      })
    );
  });
});

function publicRequest(
  headers: Record<string, string> = {},
  cookies: Record<string, string> = {}
): Request {
  return {
    path: '/api/v1',
    headers,
    cookies,
  } as Request;
}

function publicResponse(): Response {
  const res = {
    status: vi.fn().mockReturnThis(),
    json: vi.fn().mockReturnThis(),
  };

  return res as unknown as Response;
}
