-- Persistent rate-limit buckets for OAuth device verification attempts.
-- Tracks attempts even when the supplied user code does not match a device row.

CREATE TABLE IF NOT EXISTS oauth_device_verification_attempts (
  user_code_hash TEXT NOT NULL,
  client_id TEXT NOT NULL DEFAULT '',
  attempt_count INTEGER NOT NULL DEFAULT 0,
  locked_until TIMESTAMPTZ,
  first_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),

  PRIMARY KEY (user_code_hash, client_id)
);

CREATE INDEX IF NOT EXISTS idx_oauth_device_verification_attempts_locked_until
  ON oauth_device_verification_attempts(locked_until)
  WHERE locked_until IS NOT NULL;
