-- OAuth apps for Plugforge developer platform registration.
-- Raw client secrets are returned once by the API and never stored.

CREATE TABLE IF NOT EXISTS oauth_apps (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  owner_user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  client_id TEXT NOT NULL UNIQUE,
  client_secret_hash TEXT NOT NULL,
  redirect_uris TEXT[] NOT NULL,
  requested_scopes TEXT[] NOT NULL DEFAULT '{}',
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ DEFAULT now(),
  updated_at TIMESTAMPTZ DEFAULT now(),

  CONSTRAINT oauth_apps_name_not_blank CHECK (length(btrim(name)) > 0),
  CONSTRAINT oauth_apps_redirect_uris_not_empty CHECK (array_length(redirect_uris, 1) > 0)
);

CREATE TABLE IF NOT EXISTS oauth_app_secret_rotations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  oauth_app_id UUID NOT NULL REFERENCES oauth_apps(id) ON DELETE CASCADE,
  rotated_by_user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  previous_client_secret_hash TEXT NOT NULL,
  rotated_at TIMESTAMPTZ DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_oauth_apps_workspace_id ON oauth_apps(workspace_id);
CREATE INDEX IF NOT EXISTS idx_oauth_apps_client_id ON oauth_apps(client_id);
CREATE INDEX IF NOT EXISTS idx_oauth_apps_owner_user_id ON oauth_apps(owner_user_id);
CREATE INDEX IF NOT EXISTS idx_oauth_app_secret_rotations_app_id
  ON oauth_app_secret_rotations(oauth_app_id, rotated_at DESC);

COMMENT ON TABLE oauth_apps IS 'Workspace-local OAuth apps. Only client_secret_hash is stored; raw client secrets are never persisted.';
