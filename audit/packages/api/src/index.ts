import path from 'node:path';
import { createAuditApi } from './app.js';
import { createAuditRunLauncherFromEnv } from './gitlab.js';
import { createRepository } from './repository.js';

const port = Number(process.env.AUDIT_API_PORT ?? process.env.PORT ?? 4178);
const repoRoot = process.env.AUDIT_REPO_ROOT ?? process.env.INIT_CWD ?? process.cwd();
const repository = createRepository({
  databaseUrl: process.env.AUDIT_INDEX_DATABASE_URL,
  localIndexDir: path.resolve(repoRoot, process.env.AUDIT_LOCAL_INDEX_DIR ?? 'audit/index/local'),
});

const app = createAuditApi(repository, {
  runLauncher: createAuditRunLauncherFromEnv(),
});
app.listen(port, () => {
  console.log(`Audit API listening on http://localhost:${port}`);
});
