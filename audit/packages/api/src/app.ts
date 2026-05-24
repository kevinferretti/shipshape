import cors from 'cors';
import express from 'express';
import { AuditRepository } from './repository.js';

export function createAuditApi(repository: AuditRepository): express.Express {
  const app = express();
  app.use(cors({ origin: process.env.AUDIT_VIEWER_ORIGIN ?? true }));
  app.use(express.json({ limit: '1mb' }));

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
    const message = error instanceof Error ? error.message : String(error);
    res.status(500).json({ error: 'audit_api_error', message });
  });

  return app;
}
