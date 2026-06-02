-- OAuth 2.0 Device Authorization Grant support for terminal clients.
-- Raw device codes, user codes, and CSRF tokens are never stored.

CREATE TABLE IF NOT EXISTS oauth_device_codes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  device_code_hash TEXT NOT NULL UNIQUE,
  user_code_hash TEXT NOT NULL UNIQUE,
  client_id TEXT NOT NULL,
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  scopes TEXT[] NOT NULL DEFAULT '{}',
  poll_interval_seconds INTEGER NOT NULL DEFAULT 5,
  last_poll_at TIMESTAMPTZ,
  verification_attempt_count INTEGER NOT NULL DEFAULT 0,
  verification_locked_until TIMESTAMPTZ,
  csrf_token_hash TEXT,
  verification_session_hash TEXT,
  verification_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  approved_user_id UUID REFERENCES users(id) ON DELETE CASCADE,
  approved_at TIMESTAMPTZ,
  denied_at TIMESTAMPTZ,
  consumed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,

  CONSTRAINT oauth_device_codes_poll_interval_positive
    CHECK (poll_interval_seconds > 0),
  CONSTRAINT oauth_device_codes_single_terminal_state
    CHECK (
      (approved_at IS NULL OR denied_at IS NULL)
      AND (consumed_at IS NULL OR approved_at IS NOT NULL)
    )
);

CREATE INDEX IF NOT EXISTS idx_oauth_device_codes_device_code_hash
  ON oauth_device_codes(device_code_hash);
CREATE INDEX IF NOT EXISTS idx_oauth_device_codes_user_code_hash
  ON oauth_device_codes(user_code_hash);
CREATE INDEX IF NOT EXISTS idx_oauth_device_codes_client_id
  ON oauth_device_codes(client_id);
CREATE INDEX IF NOT EXISTS idx_oauth_device_codes_expires_at
  ON oauth_device_codes(expires_at);
