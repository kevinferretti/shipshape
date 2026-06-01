import express, { Request, Response, NextFunction } from 'express';
import { ERROR_CODES, HTTP_STATUS } from '@ship/shared';
import { publicRouteRegistry } from '../../platform/openapi/publicRegistry.js';

const router = express.Router();

export function rejectLegacyPublicAuth(req: Request, res: Response, next: NextFunction): void {
  const authHeader = req.headers.authorization;
  const hasLegacyApiToken = typeof authHeader === 'string' && authHeader.startsWith('Bearer ship_');
  const hasSessionCookie = typeof req.cookies?.session_id === 'string';

  if (!hasLegacyApiToken && !hasSessionCookie) {
    next();
    return;
  }

  res.status(HTTP_STATUS.UNAUTHORIZED).json({
    success: false,
    error: {
      code: ERROR_CODES.UNAUTHORIZED,
      message: 'Public API requires OAuth bearer authentication',
    },
  });
}

router.use(rejectLegacyPublicAuth);

export const publicV1Routes = publicRouteRegistry.list();

export default router;
