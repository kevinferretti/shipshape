import cors from 'cors';
import express from 'express';
import { AuditRunLauncher, AuditRunLauncherError } from './gitlab.js';
import { AuditRepository } from './repository.js';

export function createAuditApi(
  repository: AuditRepository,
  options: { runLauncher?: AuditRunLauncher } = {},
): express.Express {
  const app = express();
  app.use(cors({ origin: process.env.AUDIT_VIEWER_ORIGIN ?? true }));
  app.use(express.json({ limit: '1mb' }));
  app.use(rewriteConfiguredPrefix(process.env.AUDIT_API_PREFIX));

  app.get('/health', (_req, res) => {
    res.json({ status: 'ok' });
  });

  app.get('/runs', async (_req, res, next) => {
    try {
      res.json({ runs: await repository.listRuns() });
    } catch (error) {
      next(error);
    }
  });

  app.post('/runs', async (req, res, next) => {
    try {
      if (!options.runLauncher) {
        res.status(503).json({ error: 'launcher_not_configured', message: 'Audit run launcher is not configured.' });
        return;
      }
      const run = await options.runLauncher.triggerRun({
        targetRef: typeof req.body?.targetRef === 'string' ? req.body.targetRef : undefined,
        suites: typeof req.body?.suites === 'string' ? req.body.suites : undefined,
        phase: typeof req.body?.phase === 'string' ? req.body.phase : undefined,
        allowIncomplete: req.body?.allowIncomplete === true,
      });
      res.status(202).json({ run });
    } catch (error) {
      next(error);
    }
  });

  app.get('/run-launcher', (_req, res) => {
    res.json(options.runLauncher?.getConfig() ?? {
      enabled: false,
      provider: 'gitlab',
      pipelineRef: null,
      defaultTargetRef: null,
      defaultSuites: 'all',
      defaultPhase: 'baseline',
      disabledReason: 'Audit run launcher is not configured.',
    });
  });

  app.get('/run-launcher/commits', async (req, res, next) => {
    try {
      if (!options.runLauncher) {
        res.status(503).json({ error: 'launcher_not_configured', message: 'Audit run launcher is not configured.' });
        return;
      }
      const limit = typeof req.query.limit === 'string' ? Number(req.query.limit) : undefined;
      const ref = typeof req.query.ref === 'string' ? req.query.ref : undefined;
      res.json({ commits: await options.runLauncher.listCommits({ ref, limit }) });
    } catch (error) {
      next(error);
    }
  });

  app.get('/runs/:runId', async (req, res, next) => {
    try {
      const run = await repository.getRun(req.params.runId);
      if (!run) {
        res.status(404).json({ error: 'run_not_found' });
        return;
      }
      res.json(run);
    } catch (error) {
      next(error);
    }
  });

  app.get('/runs/:runId/requirements', async (req, res, next) => {
    try {
      const run = await repository.getRun(req.params.runId);
      if (!run) {
        res.status(404).json({ error: 'run_not_found' });
        return;
      }
      res.json({ run_id: run.run_id, rows: run.requirement_rows });
    } catch (error) {
      next(error);
    }
  });

  app.get('/runs/:runId/artifacts', async (req, res, next) => {
    try {
      const run = await repository.getRun(req.params.runId);
      if (!run) {
        res.status(404).json({ error: 'run_not_found' });
        return;
      }
      res.json({ run_id: run.run_id, artifacts: run.artifacts });
    } catch (error) {
      next(error);
    }
  });

  app.get('/runs/:runId/findings', async (req, res, next) => {
    try {
      const run = await repository.getRun(req.params.runId);
      if (!run) {
        res.status(404).json({ error: 'run_not_found' });
        return;
      }
      res.json({
        run_id: run.run_id,
        llm_status: run.llm_status,
        findings: run.findings,
        severity_rankings: run.severity_rankings,
      });
    } catch (error) {
      next(error);
    }
  });

  app.get('/compare', async (req, res, next) => {
    try {
      const baseline = String(req.query.baseline ?? '');
      const candidate = String(req.query.candidate ?? '');
      if (!baseline || !candidate) {
        res.status(400).json({ error: 'baseline and candidate query parameters are required' });
        return;
      }
      res.json(await repository.compareRuns(baseline, candidate));
    } catch (error) {
      next(error);
    }
  });

  app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    if (error instanceof AuditRunLauncherError) {
      res.status(error.statusCode).json({ error: error.code, message: error.message });
      return;
    }
    const message = error instanceof Error ? error.message : String(error);
    res.status(500).json({ error: 'audit_api_error', message });
  });

  return app;
}

function rewriteConfiguredPrefix(prefix: string | undefined): express.RequestHandler {
  const normalized = normalizePrefix(prefix);
  return (req, _res, next) => {
    if (normalized && (req.url === normalized || req.url.startsWith(`${normalized}/`))) {
      req.url = req.url.slice(normalized.length) || '/';
    }
    next();
  };
}

function normalizePrefix(prefix: string | undefined): string {
  if (!prefix) return '';
  const trimmed = prefix.trim().replace(/\/+$/, '');
  if (!trimmed || trimmed === '/') return '';
  return trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
}
