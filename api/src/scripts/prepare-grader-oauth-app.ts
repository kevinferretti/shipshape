import { chmodSync, writeFileSync } from "node:fs";
import pg from "pg";
import { config } from "dotenv";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { getDatabaseSslConfig } from "../db/ssl.js";
import {
  generateOAuthClientId,
  generateOAuthClientSecret,
  normalizeRedirectUris,
} from "../services/oauth-apps.js";
import { scopeRegistry } from "../platform/scopes/ScopeRegistry.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

config({ path: join(__dirname, "../../.env.local") });
config({ path: join(__dirname, "../../.env") });

const { Pool } = pg;

type GraderAppOutput = {
  app_id: string;
  client_id: string;
  client_secret: string;
  name: string;
  redirect_uris: string[];
  requested_scopes: string[];
  workspace_id: string;
  owner_user_id: string;
  rotated_existing_secret: boolean;
  created_at: string;
  updated_at: string;
};

async function main(): Promise<void> {
  const config = parseConfig();
  const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: getDatabaseSslConfig(),
  });

  try {
    const workspaceId = await resolveWorkspaceId(
      pool,
      config.workspaceId,
      config.workspaceName,
    );
    const ownerUserId = await resolveOwnerUserId(
      pool,
      workspaceId,
      config.ownerEmail,
    );
    const result = await upsertGraderApp(pool, {
      ...config,
      workspaceId,
      ownerUserId,
    });

    writeSecretOutput(config.outputPath, result);
    process.stdout.write(
      `${JSON.stringify(toSafeSummary(result, config.outputPath), null, 2)}\n`,
    );
  } finally {
    await pool.end();
  }
}

function parseConfig(): {
  appName: string;
  ownerEmail?: string;
  outputPath: string;
  redirectUris: string[];
  requestedScopes: string[];
  workspaceId?: string;
  workspaceName?: string;
} {
  const appName =
    process.env.GRADER_OAUTH_APP_NAME || "Plugforge Grader Read-Only";
  const redirectUriInput =
    process.env.GRADER_OAUTH_REDIRECT_URIS ||
    process.env.GRADER_OAUTH_REDIRECT_URI;
  if (!redirectUriInput) {
    throw new Error(
      "Set GRADER_OAUTH_REDIRECT_URI or GRADER_OAUTH_REDIRECT_URIS before preparing the grader app",
    );
  }

  const redirectUris = normalizeRedirectUris(splitCsv(redirectUriInput));
  const requestedScopes = splitCsv(
    process.env.GRADER_OAUTH_SCOPES || "documents:read",
  );
  const unknownScopes = scopeRegistry.unregistered(requestedScopes);
  if (unknownScopes.length > 0) {
    throw new Error(
      `Unknown public scopes for grader app: ${unknownScopes.join(", ")}`,
    );
  }

  if (
    requestedScopes.some(
      (scope) => scope.endsWith(":write") || scope === "webhooks:manage",
    )
  ) {
    throw new Error(
      "The grader OAuth app must remain read-only; remove write or manage scopes",
    );
  }

  const outputPath = process.env.GRADER_OAUTH_OUTPUT_PATH;
  if (!outputPath) {
    throw new Error(
      "Set GRADER_OAUTH_OUTPUT_PATH to an operator-controlled secret file; raw client secrets are never written to stdout",
    );
  }

  return {
    appName,
    ownerEmail: process.env.GRADER_OAUTH_OWNER_EMAIL,
    outputPath,
    redirectUris,
    requestedScopes,
    workspaceId: process.env.GRADER_OAUTH_WORKSPACE_ID,
    workspaceName: process.env.GRADER_OAUTH_WORKSPACE_NAME,
  };
}

function writeSecretOutput(outputPath: string, result: GraderAppOutput): void {
  writeFileSync(outputPath, `${JSON.stringify(result, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  chmodSync(outputPath, 0o600);
}

function toSafeSummary(
  result: GraderAppOutput,
  outputPath: string,
): Omit<GraderAppOutput, "client_secret"> & {
  credentials_output_path: string;
} {
  return {
    app_id: result.app_id,
    client_id: result.client_id,
    name: result.name,
    redirect_uris: result.redirect_uris,
    requested_scopes: result.requested_scopes,
    workspace_id: result.workspace_id,
    owner_user_id: result.owner_user_id,
    rotated_existing_secret: result.rotated_existing_secret,
    created_at: result.created_at,
    updated_at: result.updated_at,
    credentials_output_path: outputPath,
  };
}

function splitCsv(value: string): string[] {
  return value
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

export async function resolveWorkspaceId(
  pool: pg.Pool,
  workspaceId?: string,
  workspaceName?: string,
): Promise<string> {
  if (workspaceId) {
    const result = await pool.query("SELECT id FROM workspaces WHERE id = $1", [
      workspaceId,
    ]);
    if (!result.rows[0]) {
      throw new Error(
        `No workspace exists for GRADER_OAUTH_WORKSPACE_ID=${workspaceId}`,
      );
    }
    return workspaceId;
  }

  const result = workspaceName
    ? await pool.query(
        "SELECT id FROM workspaces WHERE name = $1 ORDER BY created_at ASC LIMIT 2",
        [workspaceName],
      )
    : await pool.query(
        "SELECT id FROM workspaces ORDER BY created_at ASC LIMIT 2",
      );

  if (result.rows.length === 0) {
    throw new Error(
      "No workspace exists; create a workspace before preparing the grader app",
    );
  }

  if (!workspaceName && result.rows.length > 1) {
    throw new Error(
      "Multiple workspaces exist; set GRADER_OAUTH_WORKSPACE_ID or GRADER_OAUTH_WORKSPACE_NAME",
    );
  }

  if (workspaceName && result.rows.length > 1) {
    throw new Error(
      `Multiple workspaces exist for GRADER_OAUTH_WORKSPACE_NAME=${workspaceName}; set GRADER_OAUTH_WORKSPACE_ID`,
    );
  }

  return result.rows[0].id;
}

async function resolveOwnerUserId(
  pool: pg.Pool,
  workspaceId: string,
  ownerEmail?: string,
): Promise<string> {
  const result = ownerEmail
    ? await pool.query(
        `SELECT u.id
         FROM users u
         JOIN workspace_memberships wm ON wm.user_id = u.id
         WHERE wm.workspace_id = $1 AND lower(u.email) = lower($2)
         ORDER BY u.created_at ASC
         LIMIT 1`,
        [workspaceId, ownerEmail],
      )
    : await pool.query(
        `SELECT u.id
         FROM users u
         JOIN workspace_memberships wm ON wm.user_id = u.id
         WHERE wm.workspace_id = $1 AND wm.role = 'admin'
         ORDER BY u.created_at ASC
         LIMIT 2`,
        [workspaceId],
      );

  if (result.rows.length === 0) {
    throw new Error(
      ownerEmail
        ? `No workspace member exists for GRADER_OAUTH_OWNER_EMAIL=${ownerEmail}`
        : "No workspace admin exists; set GRADER_OAUTH_OWNER_EMAIL or create an admin member",
    );
  }

  if (!ownerEmail && result.rows.length > 1) {
    throw new Error(
      "Multiple workspace admins exist; set GRADER_OAUTH_OWNER_EMAIL",
    );
  }

  return result.rows[0].id;
}

async function upsertGraderApp(
  pool: pg.Pool,
  input: {
    appName: string;
    ownerUserId: string;
    redirectUris: string[];
    requestedScopes: string[];
    workspaceId: string;
  },
): Promise<GraderAppOutput> {
  const client = await pool.connect();
  const { rawSecret, secretHash } = generateOAuthClientSecret();

  try {
    await client.query<never>("BEGIN");
    const existing = await client.query(
      `SELECT id, client_id, client_secret_hash
       FROM oauth_apps
       WHERE workspace_id = $1 AND name = $2 AND revoked_at IS NULL
       ORDER BY created_at ASC
       LIMIT 1
       FOR UPDATE`,
      [input.workspaceId, input.appName],
    );

    const existingApp = existing.rows[0];
    let app;
    let rotatedExistingSecret = false;

    if (existingApp) {
      await client.query<never>(
        `INSERT INTO oauth_app_secret_rotations (
           oauth_app_id, rotated_by_user_id, previous_client_secret_hash
         )
         VALUES ($1, $2, $3)`,
        [existingApp.id, input.ownerUserId, existingApp.client_secret_hash],
      );
      const updated = await client.query(
        `UPDATE oauth_apps
         SET owner_user_id = $1,
             client_secret_hash = $2,
             client_type = 'confidential',
             redirect_uris = $3,
             requested_scopes = $4,
             updated_at = NOW()
         WHERE id = $5
         RETURNING id, client_id, name, redirect_uris, requested_scopes, workspace_id,
                   owner_user_id, created_at, updated_at`,
        [
          input.ownerUserId,
          secretHash,
          input.redirectUris,
          input.requestedScopes,
          existingApp.id,
        ],
      );
      app = updated.rows[0];
      rotatedExistingSecret = true;
    } else {
      const inserted = await client.query(
        `INSERT INTO oauth_apps (
           workspace_id, owner_user_id, name, client_id, client_secret_hash,
           client_type, redirect_uris, requested_scopes
         )
         VALUES ($1, $2, $3, $4, $5, 'confidential', $6, $7)
         RETURNING id, client_id, name, redirect_uris, requested_scopes, workspace_id,
                   owner_user_id, created_at, updated_at`,
        [
          input.workspaceId,
          input.ownerUserId,
          input.appName,
          generateOAuthClientId(),
          secretHash,
          input.redirectUris,
          input.requestedScopes,
        ],
      );
      app = inserted.rows[0];
    }

    await client.query<never>("COMMIT");

    return {
      app_id: app.id,
      client_id: app.client_id,
      client_secret: rawSecret,
      name: app.name,
      redirect_uris: app.redirect_uris,
      requested_scopes: app.requested_scopes,
      workspace_id: app.workspace_id,
      owner_user_id: app.owner_user_id,
      rotated_existing_secret: rotatedExistingSecret,
      created_at: new Date(app.created_at).toISOString(),
      updated_at: new Date(app.updated_at).toISOString(),
    };
  } catch (error) {
    await client.query<never>("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

if (process.argv[1] === __filename) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
