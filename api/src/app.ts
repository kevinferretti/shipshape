import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import cookieParser from 'cookie-parser';
import session from 'express-session';
import { csrfSync } from 'csrf-sync';
import rateLimit from 'express-rate-limit';
import authRoutes from './routes/auth.js';
import documentsRoutes from './routes/documents.js';
import issuesRoutes from './routes/issues.js';
import feedbackRoutes, { publicFeedbackRouter } from './routes/feedback.js';
import programsRoutes from './routes/programs.js';
import projectsRoutes from './routes/projects.js';
import weeksRoutes from './routes/weeks.js';
import standupsRoutes from './routes/standups.js';
import iterationsRoutes from './routes/iterations.js';
import teamRoutes from './routes/team.js';
import workspacesRoutes from './routes/workspaces.js';
import adminRoutes from './routes/admin.js';
import invitesRoutes from './routes/invites.js';
import setupRoutes from './routes/setup.js';
import backlinksRoutes from './routes/backlinks.js';
import { searchRouter } from './routes/search.js';
import { filesRouter } from './routes/files.js';
import caiaAuthRoutes from './routes/caia-auth.js';
import apiTokensRoutes from './routes/api-tokens.js';
import developerOAuthAppsRoutes from './routes/developer-oauth-apps.js';
import developerWebhooksRoutes from './routes/developer-webhooks.js';
import adminCredentialsRoutes from './routes/admin-credentials.js';
import claudeRoutes from './routes/claude.js';
import activityRoutes from './routes/activity.js';
import dashboardRoutes from './routes/dashboard.js';
import associationsRoutes from './routes/associations.js';
import accountabilityRoutes from './routes/accountability.js';
import aiRoutes from './routes/ai.js';
import fleetgraphRoutes from './routes/fleetgraph.js';
import weeklyPlansRoutes, { weeklyRetrosRouter } from './routes/weekly-plans.js';
import { documentCommentsRouter, commentsRouter } from './routes/comments.js';
import oauthRoutes from './routes/oauth.js';
import publicV1Routes from './routes/v1/index.js';
import { publicErrorMiddleware } from './platform/api-errors/publicErrorMiddleware.js';
import { publicRequestIdMiddleware } from './platform/api-errors/requestId.js';
import {
  createPublicRateLimitMiddleware,
  publicRateLimitHandler,
} from './platform/public-api/rateLimit.js';
import { publicApiAuditMiddleware } from './platform/public-api/audit.js';
import { setupSwagger } from './swagger.js';
import { initializeCAIA } from './services/caia.js';
import { WebhookService } from './services/webhooks.js';
import { withQueryAuditContext } from './db/queryAudit.js';
import { useSecureCookies } from './config/cookies.js';

// Validate SESSION_SECRET in production
if (process.env.NODE_ENV === 'production' && !process.env.SESSION_SECRET) {
  throw new Error('SESSION_SECRET environment variable is required in production');
}

const sessionSecret = process.env.SESSION_SECRET || 'dev-only-secret-do-not-use-in-production';

// CSRF protection setup
const { csrfSynchronisedProtection, generateToken } = csrfSync({
  getTokenFromRequest: (req) => req.headers['x-csrf-token'] as string,
});

// Conditional CSRF middleware - skip for API token auth (Bearer tokens are not vulnerable to CSRF)
import { Request, Response, NextFunction } from 'express';
const conditionalCsrf = (req: Request, res: Response, next: NextFunction) => {
  const authHeader = req.headers?.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    // Skip CSRF for API token requests - Bearer tokens are not auto-attached by browsers
    return next();
  }
  // Apply CSRF protection for session-based auth
  return csrfSynchronisedProtection(req, res, next);
};

// Rate limiting configurations
// In test/dev environment, use much higher limits to avoid issues
// Production limits: login=5/15min (failed only), api=100/min
const isTestEnv = process.env.NODE_ENV === 'test' || process.env.E2E_TEST === '1';
const isDevEnv = process.env.NODE_ENV !== 'production';

// Strict rate limit for login (5 failed attempts / 15 min) - brute force protection
// skipSuccessfulRequests: true means only failed attempts count toward the limit
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: isTestEnv ? 1000 : 5, // High limit for tests
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many login attempts. Try again in 15 minutes.' },
  skipSuccessfulRequests: true, // Only count failed login attempts
});

// General API rate limit (100 req/min in prod, 1000 in dev)
const apiRateLimitWindowMs = 60 * 1000; // 1 minute
const apiRateLimitMax = isTestEnv ? 10000 : isDevEnv ? 1000 : 100; // High limit for tests/dev

const apiLimiter = rateLimit({
  windowMs: apiRateLimitWindowMs,
  max: apiRateLimitMax,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests. Please slow down.' },
  skip: (req) => isPublicV1Request(req.originalUrl),
});

function isPublicV1Request(originalUrl: string): boolean {
  return originalUrl === '/api/v1' || originalUrl.startsWith('/api/v1/');
}

const oauthRateLimitHandler = (_req: Request, res: Response): void => {
  res.status(429).json({
    error: 'rate_limited',
    error_description: 'Too many OAuth requests. Please slow down.',
  });
};

const oauthAuthorizeLimiter = rateLimit({
  windowMs: apiRateLimitWindowMs,
  max: isTestEnv ? 10000 : isDevEnv ? 1000 : 60,
  standardHeaders: true,
  legacyHeaders: false,
  handler: oauthRateLimitHandler,
});

const oauthTokenLimiter = rateLimit({
  windowMs: apiRateLimitWindowMs,
  max: isTestEnv ? 10000 : isDevEnv ? 1000 : 30,
  standardHeaders: true,
  legacyHeaders: false,
  handler: oauthRateLimitHandler,
});

const oauthDeviceCodeLimiter = rateLimit({
  windowMs: apiRateLimitWindowMs,
  max: isTestEnv ? 10000 : isDevEnv ? 1000 : 30,
  standardHeaders: true,
  legacyHeaders: false,
  handler: oauthRateLimitHandler,
});

const oauthDeviceVerifyLimiter = rateLimit({
  windowMs: apiRateLimitWindowMs,
  max: isTestEnv ? 10000 : isDevEnv ? 1000 : 30,
  standardHeaders: true,
  legacyHeaders: false,
  handler: oauthRateLimitHandler,
});


export function createApp(corsOrigin: string = 'http://localhost:5173'): express.Express {
  const app = express();
  WebhookService.initializeEventDelivery();

  // Trust proxy headers (CloudFront) for secure cookies and correct protocol detection
  if (process.env.NODE_ENV === 'production') {
    app.set('trust proxy', 1);

    // CloudFront with viewer_protocol_policy="redirect-to-https" always serves viewers over HTTPS.
    // However, CloudFront -> EB uses HTTP (origin_protocol_policy="http-only"), so CloudFront
    // sets X-Forwarded-Proto to "http". Override it to "https" when request comes via CloudFront.
    app.use((req, _res, next) => {
      // CloudFront adds Via header like "2.0 <id>.cloudfront.net (CloudFront)"
      const viaHeader = req.headers['via'] as string;
      if (viaHeader && viaHeader.includes('cloudfront')) {
        req.headers['x-forwarded-proto'] = 'https';
      }
      next();
    });
  }

  app.use((req, _res, next) => {
    const flowId = req.headers['x-ship-audit-flow-id'];
    if (typeof flowId !== 'string' || flowId.length === 0) {
      next();
      return;
    }

    const requestIdHeader = req.headers['x-ship-audit-request-id'];
    const requestId = typeof requestIdHeader === 'string' && requestIdHeader.length > 0
      ? requestIdHeader
      : `${Date.now()}-${Math.random().toString(36).slice(2)}`;

    withQueryAuditContext({
      flowId,
      requestId,
      method: req.method,
      path: req.originalUrl || req.url,
    }, next);
  });

  // Middleware - Security headers
  app.use(helmet({
    crossOriginResourcePolicy: { policy: 'cross-origin' },  // Allow images to be loaded cross-origin
    // Content Security Policy - prevents XSS attacks
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'", "'unsafe-inline'"], // Admin credentials page uses inline scripts
        styleSrc: ["'self'", "'unsafe-inline'"], // TipTap editor needs inline styles
        imgSrc: ["'self'", "data:", "blob:", "https:"],
        connectSrc: ["'self'", "wss:", "ws:"], // WebSocket connections
        fontSrc: ["'self'", "data:"],
        objectSrc: ["'none'"],
        frameSrc: ["'none'"],
        baseUri: ["'self'"],
        formAction: ["'self'"],
      }
    },
    // HTTP Strict Transport Security
    hsts: {
      maxAge: 31536000, // 1 year in seconds
      includeSubDomains: true,
      preload: true,
    },
  }));

  app.use('/api/v1', publicRequestIdMiddleware);
  app.use('/api/v1', publicApiAuditMiddleware);
  app.use('/api/v1', createPublicRateLimitMiddleware({
    windowMs: apiRateLimitWindowMs,
  }));
  // Apply legacy rate limiting to non-public API routes.
  app.use('/api/', apiLimiter);
  app.use(cors({
    origin: corsOrigin,
    credentials: true,
  }));
  app.use(express.json({ limit: '10mb' }));  // Large wiki documents can be several MB
  app.use(express.urlencoded({ extended: true, limit: '10mb' })); // For HTML form submissions
  app.use((error: unknown, req: Request, res: Response, next: NextFunction) => {
    if (req.path.startsWith('/api/v1') || req.originalUrl.startsWith('/api/v1')) {
      publicErrorMiddleware(error, req, res, next);
      return;
    }

    next(error);
  });
  app.use(cookieParser(sessionSecret));

  // Session middleware for CSRF token storage
  app.use(session({
    secret: sessionSecret,
    resave: false,
    saveUninitialized: false,
    cookie: {
      httpOnly: true,
      secure: useSecureCookies(),
      sameSite: 'strict',
      maxAge: 15 * 60 * 1000, // 15 minutes
    },
  }));

  // CSRF token endpoint (must be before CSRF protection middleware)
  app.get('/api/csrf-token', (req, res) => {
    res.json({ token: generateToken(req) });
  });

  // Health check (no CSRF needed)
  app.get('/health', (_req, res) => {
    const build = getBuildMetadata();
    res.json(build ? { status: 'ok', build } : { status: 'ok' });
  });

  // API documentation (no auth needed)
  setupSwagger(app);

  // Public platform routes. These are intentionally isolated from legacy /api routes.
  app.use('/oauth/authorize', oauthAuthorizeLimiter);
  app.use('/oauth/token', oauthTokenLimiter);
  app.use('/oauth/device/code', oauthDeviceCodeLimiter);
  app.use('/oauth/device/verify', oauthDeviceVerifyLimiter);
  app.use('/oauth', oauthRoutes);
  app.use('/api/v1', publicV1Routes);

  // Setup routes (CSRF protected - first-time setup only)
  app.use('/api/setup', conditionalCsrf, setupRoutes);

  // Public feedback routes - no auth or CSRF required (must be before protected routes)
  app.use('/api/feedback', publicFeedbackRouter);

  // Apply stricter rate limiting to login endpoint (brute force protection)
  app.use('/api/auth/login', loginLimiter);

  // Apply CSRF protection to all state-changing API routes
  app.use('/api/auth', conditionalCsrf, authRoutes);
  app.use('/api/documents', conditionalCsrf, documentsRoutes);
  app.use('/api/documents', conditionalCsrf, backlinksRoutes);
  app.use('/api/documents', conditionalCsrf, associationsRoutes);
  app.use('/api/issues', conditionalCsrf, issuesRoutes);
  app.use('/api/feedback', conditionalCsrf, feedbackRoutes);
  app.use('/api/programs', conditionalCsrf, programsRoutes);
  app.use('/api/projects', conditionalCsrf, projectsRoutes);
  app.use('/api/weeks', conditionalCsrf, weeksRoutes);
  app.use('/api/weeks', conditionalCsrf, iterationsRoutes);
  app.use('/api/standups', conditionalCsrf, standupsRoutes);
  app.use('/api/team', conditionalCsrf, teamRoutes);
  app.use('/api/workspaces', conditionalCsrf, workspacesRoutes);
  app.use('/api/admin', conditionalCsrf, adminRoutes);
  app.use('/api/invites', conditionalCsrf, invitesRoutes);
  app.use('/api/api-tokens', conditionalCsrf, apiTokensRoutes);
  app.use('/api/developer/oauth-apps', conditionalCsrf, developerOAuthAppsRoutes);
  app.use('/api/developer/webhooks', conditionalCsrf, developerWebhooksRoutes);

  // Claude context routes - read-only GET endpoints for Claude skills
  app.use('/api/claude', claudeRoutes);

  // Search routes are read-only GET endpoints - no CSRF needed
  app.use('/api/search', searchRouter);

  // Activity routes are read-only GET endpoints - no CSRF needed
  app.use('/api/activity', activityRoutes);

  // Dashboard routes are read-only GET endpoints - no CSRF needed
  app.use('/api/dashboard', dashboardRoutes);

  // Accountability routes - inference-based action items (read-only GET)
  app.use('/api/accountability', accountabilityRoutes);

  // AI analysis routes - plan and retro quality feedback (CSRF protected)
  app.use('/api/ai', conditionalCsrf, aiRoutes);

  // FleetGraph routes - project intelligence graph, findings, and contextual chat
  app.use('/api/fleetgraph', conditionalCsrf, fleetgraphRoutes);

  // Weekly plans routes - per-person accountability documents (CSRF protected)
  app.use('/api/weekly-plans', conditionalCsrf, weeklyPlansRoutes);

  // Weekly retros routes - per-person accountability documents (CSRF protected)
  app.use('/api/weekly-retros', conditionalCsrf, weeklyRetrosRouter);

  // CAIA auth routes - no CSRF protection (OAuth flow with external callback)
  // This is the single identity provider for PIV authentication
  // Mount at both /caia and /piv paths - /piv/callback is registered with CAIA
  app.use('/api/auth/caia', caiaAuthRoutes);
  app.use('/api/auth/piv', caiaAuthRoutes);

  // Admin credentials management (CSRF protected, super-admin only)
  app.use('/api/admin/credentials', conditionalCsrf, adminCredentialsRoutes);

  // File upload routes (CSRF protected for POST endpoints)
  app.use('/api/files', conditionalCsrf, filesRouter);

  // Comments routes
  app.use('/api/documents', conditionalCsrf, documentCommentsRouter);
  app.use('/api/comments', conditionalCsrf, commentsRouter);

  // Initialize CAIA OAuth client at startup
  initializeCAIA().catch((err) => {
    console.warn('CAIA initialization failed:', err);
  });

  return app;
}

function getBuildMetadata(): { commit?: string; built_at?: string } | null {
  const commit = process.env.SHIP_BUILD_SHA || process.env.GIT_SHA || process.env.COMMIT_SHA;
  const builtAt = process.env.SHIP_BUILD_TIME || process.env.BUILD_TIME;
  if (!commit && !builtAt) return null;

  return {
    ...(commit ? { commit } : {}),
    ...(builtAt ? { built_at: builtAt } : {}),
  };
}

export { publicRateLimitHandler };
