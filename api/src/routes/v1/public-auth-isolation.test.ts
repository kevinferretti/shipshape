import { describe, expect, it, vi } from 'vitest';
import type { NextFunction, Request, Response } from 'express';
import { ApiError } from '../../platform/api-errors/ApiError.js';
import { publicErrorMiddleware } from '../../platform/api-errors/publicErrorMiddleware.js';
import { createApp } from '../../app.js';
import publicV1Router, { rejectLegacyPublicAuth } from './index.js';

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

    expect(res.status).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledWith(expect.any(ApiError));
    const error = vi.mocked(next).mock.calls[0]?.[0] as unknown as ApiError;
    expect(error.code).toBe('unauthorized');
  });

  it('rejects legacy session cookies before public route handling', () => {
    const req = publicRequest(undefined, { session_id: 'test-session' });
    const res = publicResponse();
    const next = vi.fn() as NextFunction;

    rejectLegacyPublicAuth(req, res, next);

    expect(res.status).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledWith(expect.any(ApiError));
    const error = vi.mocked(next).mock.calls[0]?.[0] as unknown as ApiError;
    expect(error.code).toBe('unauthorized');
  });

  it('rejects raw legacy session cookies before public route handling', () => {
    const req = publicRequest({ cookie: 'theme=dark; session_id=test-session' });
    const res = publicResponse();
    const next = vi.fn() as NextFunction;

    rejectLegacyPublicAuth(req, res, next);

    expect(res.status).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledWith(expect.any(ApiError));
    const error = vi.mocked(next).mock.calls[0]?.[0] as unknown as ApiError;
    expect(error.code).toBe('unauthorized');
  });

  it('rejects legacy ship API tokens on the mounted public OpenAPI route', async () => {
    const response = await handlePublicV1Request({
      authorization: 'Bearer ship_test_token',
      'x-request-id': 'req_mounted_ship_token',
    });

    expect(response.statusCode).toBe(401);
    expect(response.body).toEqual({
      code: 'unauthorized',
      message: 'Public API requires OAuth bearer authentication',
      details: {},
      request_id: 'req_mounted_ship_token',
    });
  });

  it('rejects legacy session cookies on the mounted public OpenAPI route', async () => {
    const response = await handlePublicV1Request({
      cookie: 'session_id=test-session',
      'x-request-id': 'req_mounted_session',
    });

    expect(response.statusCode).toBe(401);
    expect(response.body).toEqual({
      code: 'unauthorized',
      message: 'Public API requires OAuth bearer authentication',
      details: {},
      request_id: 'req_mounted_session',
    });
  });

  it('returns ApiError shape for rejected legacy public auth', () => {
    const req = publicRequest({
      authorization: 'Bearer ship_test_token',
      'x-request-id': 'req_public_auth_test',
    });
    const res = publicResponse();
    const next = vi.fn() as NextFunction;

    rejectLegacyPublicAuth(req, res, next);
    publicErrorMiddleware(vi.mocked(next).mock.calls[0]?.[0], req, res, vi.fn());

    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.json).toHaveBeenCalledWith({
      code: 'unauthorized',
      message: 'Public API requires OAuth bearer authentication',
      details: {},
      request_id: 'req_public_auth_test',
    });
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
    get(name: string) {
      return headers[name.toLowerCase()];
    },
  } as Request;
}

function publicResponse(): Response {
  const res = {
    status: vi.fn().mockReturnThis(),
    json: vi.fn().mockReturnThis(),
    setHeader: vi.fn().mockReturnThis(),
  };

  return res as unknown as Response;
}

async function handlePublicV1Request(headers: Record<string, string>): Promise<{
  statusCode?: number;
  body?: unknown;
}> {
  return new Promise((resolve, reject) => {
    const req = publicRequest(headers) as Request & {
      method: string;
      url: string;
      originalUrl: string;
    };
    req.method = 'GET';
    req.url = '/openapi.json';
    req.originalUrl = '/api/v1/openapi.json';

    const response: {
      statusCode?: number;
      body?: unknown;
      status: ReturnType<typeof vi.fn>;
      json: ReturnType<typeof vi.fn>;
      setHeader: ReturnType<typeof vi.fn>;
      send: ReturnType<typeof vi.fn>;
    } = {
      status: vi.fn((statusCode: number) => {
        response.statusCode = statusCode;
        return response;
      }),
      json: vi.fn((body: unknown) => {
        response.body = body;
        resolve(response);
        return response;
      }),
      setHeader: vi.fn().mockReturnThis(),
      send: vi.fn((body: unknown) => {
        response.body = body;
        resolve(response);
        return response;
      }),
    };

    const router = publicV1Router as unknown as {
      handle: (req: Request, res: Response, next: (error?: unknown) => void) => void;
    };

    router.handle(req, response as unknown as Response, (error?: unknown) => {
      if (error) {
        reject(error);
        return;
      }

      resolve(response);
    });
  });
}
