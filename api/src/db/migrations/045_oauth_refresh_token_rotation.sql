-- One-time-use OAuth refresh tokens with token-family reuse detection.
-- Raw refresh tokens are never stored; only SHA-256 hashes are persisted.

CREATE TABLE IF NOT EXISTS oauth_refresh_tokens (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  token_hash TEXT NOT NULL UNIQUE,
  family_id UUID NOT NULL,
  parent_token_id UUID REFERENCES oauth_refresh_tokens(id) ON DELETE SET NULL,
  client_id TEXT NOT NULL,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  scopes TEXT[] NOT NULL DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_oauth_refresh_tokens_token_hash
  ON oauth_refresh_tokens(token_hash);
CREATE INDEX IF NOT EXISTS idx_oauth_refresh_tokens_family_id
  ON oauth_refresh_tokens(family_id);
CREATE INDEX IF NOT EXISTS idx_oauth_refresh_tokens_user_workspace
  ON oauth_refresh_tokens(user_id, workspace_id);
CREATE INDEX IF NOT EXISTS idx_oauth_refresh_tokens_expires_at
  ON oauth_refresh_tokens(expires_at);
