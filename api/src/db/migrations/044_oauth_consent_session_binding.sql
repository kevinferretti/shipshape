-- Bind rendered OAuth consent requests to the Ship session/user that saw them.

ALTER TABLE oauth_authorization_requests
  ADD COLUMN IF NOT EXISTS consent_session_hash TEXT,
  ADD COLUMN IF NOT EXISTS consent_user_id UUID REFERENCES users(id) ON DELETE CASCADE;

CREATE INDEX IF NOT EXISTS idx_oauth_authorization_requests_consent_user
  ON oauth_authorization_requests(consent_user_id);
