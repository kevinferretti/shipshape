import { describe, expect, it, vi } from 'vitest';
import type { NextFunction, Request, Response } from 'express';
import { z } from 'zod';
import { ApiError } from '../../platform/api-errors/ApiError.js';
import { publicErrorMiddleware } from '../../platform/api-errors/publicErrorMiddleware.js';
import { publicRequestIdMiddleware } from '../../platform/api-errors/requestId.js';
import { validatePublicRequest } from '../../platform/api-errors/validatePublicRequest.js';
import { requireScope, requireScopes } from '../../platform/scopes/requireScope.js';
import { publicRateLimitHandler } from '../../app.js';
import { publicRouteNotFound } from './index.js';

describe('public v1 ApiError boundary', () => {
  it('adds request IDs and returns public not_found shape', () => {
    const req = publicRequest({ 'x-request-id': 'req_public_missing_test' });
    const res = publicResponse();
    const next = vi.fn() as NextFunction;

    publicRequestIdMiddleware(req, res, () => undefined);
    publicRouteNotFound(req, res, next);
    publicErrorMiddleware(vi.mocked(next).mock.calls[0]?.[0], req, res, vi.fn());

    expect(res.setHeader).toHaveBeenCalledWith('x-request-id', 'req_public_missing_test');
    expect(res.status).toHaveBeenCalledWith(404);
    expect(res.json).toHaveBeenCalledWith({
      code: 'not_found',
      message: 'Public API route not found',
      details: {},
      request_id: 'req_public_missing_test',
    });
  });

  it('normalizes validation failures to public ApiError shape', () => {
    const req = publicRequest({ 'x-request-id': 'req_validation_test' }, { title: '' });
    const res = publicResponse();
    const next = vi.fn() as NextFunction;

    validatePublicRequest({ body: z.object({ title: z.string().min(1) }) })(req, res, next);
    publicErrorMiddleware(vi.mocked(next).mock.calls[0]?.[0], req, res, vi.fn());

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({
      code: 'validation_failed',
      message: 'Request validation failed',
      details: [
        {
          path: ['title'],
          message: 'String must contain at least 1 character(s)',
        },
      ],
      request_id: 'req_validation_test',
    });
  });

  it('normalizes JSON parser failures to public ApiError shape', () => {
    const req = publicRequest({ 'x-request-id': 'req_json_parse_test' });
    const res = publicResponse();

    publicErrorMiddleware({ status: 400, type: 'entity.parse.failed' }, req, res, vi.fn());

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({
      code: 'validation_failed',
      message: 'Request body is invalid JSON',
      details: {},
      request_id: 'req_json_parse_test',
    });
  });

  it('normalizes scope failures to public ApiError shape', () => {
    const req = publicRequest({ 'x-request-id': 'req_scope_test' });
    const res = publicResponse();
    const next = vi.fn() as NextFunction;

    requireScope('documents:read')(req, res, next);
    publicErrorMiddleware(vi.mocked(next).mock.calls[0]?.[0], req, res, vi.fn());

    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith({
      code: 'forbidden',
      message: 'Missing required scope: documents:read',
      details: { required_scope: 'documents:read' },
      request_id: 'req_scope_test',
    });
  });

  it('normalizes multi-scope failures to public ApiError shape', () => {
    const req = publicRequest({ 'x-request-id': 'req_multi_scope_test' });
    const res = publicResponse();
    const next = vi.fn() as NextFunction;

    (req as Request & { publicAuth?: { scopes: string[] } }).publicAuth = {
      scopes: ['documents:read'],
    };

    requireScopes(['documents:read', 'issues:read', 'sprints:read'])(req, res, next);
    publicErrorMiddleware(vi.mocked(next).mock.calls[0]?.[0], req, res, vi.fn());

    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith({
      code: 'forbidden',
      message: 'Missing required scope: issues:read',
      details: {
        required_scope: 'issues:read',
        required_scopes: ['documents:read', 'issues:read', 'sprints:read'],
      },
      request_id: 'req_multi_scope_test',
    });
  });

  it('normalizes unhandled failures to public ApiError shape', () => {
    const req = publicRequest({ 'x-request-id': 'req_unhandled_test' });
    const res = publicResponse();

    publicErrorMiddleware(new Error('database detail should not leak'), req, res, vi.fn());

    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith({
      code: 'server_error',
      message: 'Internal server error',
      details: {},
      request_id: 'req_unhandled_test',
    });
  });

  it('preserves explicit ApiError details', () => {
    const req = publicRequest({ 'x-request-id': 'req_explicit_error_test' });
    const res = publicResponse();

    publicErrorMiddleware(new ApiError('invalid_grant', 'Authorization code is invalid', {
      details: { reason: 'expired' },
    }), req, res, vi.fn());

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({
      code: 'invalid_grant',
      message: 'Authorization code is invalid',
      details: { reason: 'expired' },
      request_id: 'req_explicit_error_test',
    });
  });

  it('returns public ApiError shape for rate-limit failures', () => {
    const req = publicRequest({ 'x-request-id': 'req_rate_limit_test' });
    const res = publicResponse();

    publicRequestIdMiddleware(req, res, () => undefined);
    publicRateLimitHandler(req, res, vi.fn());

    expect(res.status).toHaveBeenCalledWith(429);
    expect(res.json).toHaveBeenCalledWith({
      code: 'rate_limited',
      message: 'Too many requests. Please slow down.',
      details: {},
      request_id: 'req_rate_limit_test',
    });
  });
});

function publicRequest(headers: Record<string, string> = {}, body?: unknown): Request {
  return {
    headers,
    body,
    params: {},
    query: {},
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
