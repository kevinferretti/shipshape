-- Explicit OAuth client policy for confidential web clients and public CLI/device clients.
-- Existing apps remain confidential. Public clients do not rely on a client secret.

ALTER TABLE oauth_apps
  ADD COLUMN IF NOT EXISTS client_type TEXT NOT NULL DEFAULT 'confidential',
  ALTER COLUMN client_secret_hash DROP NOT NULL;

ALTER TABLE oauth_apps
  DROP CONSTRAINT IF EXISTS oauth_apps_client_type_valid,
  ADD CONSTRAINT oauth_apps_client_type_valid
    CHECK (client_type IN ('confidential', 'public'));

ALTER TABLE oauth_apps
  DROP CONSTRAINT IF EXISTS oauth_apps_secret_matches_client_type,
  ADD CONSTRAINT oauth_apps_secret_matches_client_type
    CHECK (
      (client_type = 'confidential' AND client_secret_hash IS NOT NULL)
      OR (client_type = 'public' AND client_secret_hash IS NULL)
    );

ALTER TABLE oauth_refresh_tokens
  ADD COLUMN IF NOT EXISTS issued_client_type TEXT NOT NULL DEFAULT 'confidential';

ALTER TABLE oauth_refresh_tokens
  DROP CONSTRAINT IF EXISTS oauth_refresh_tokens_issued_client_type_valid,
  ADD CONSTRAINT oauth_refresh_tokens_issued_client_type_valid
    CHECK (issued_client_type IN ('confidential', 'public'));
