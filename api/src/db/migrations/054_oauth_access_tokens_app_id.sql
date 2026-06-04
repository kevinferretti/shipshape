ALTER TABLE oauth_access_tokens
  ADD COLUMN IF NOT EXISTS oauth_app_id UUID REFERENCES oauth_apps(id) ON DELETE CASCADE;

UPDATE oauth_access_tokens t
SET oauth_app_id = a.id
FROM oauth_apps a
WHERE t.oauth_app_id IS NULL
  AND a.client_id = t.client_id;

UPDATE oauth_access_tokens t
SET revoked_at = COALESCE(t.revoked_at, NOW())
WHERE t.oauth_app_id IS NULL
  AND LEFT(t.client_id, LENGTH('ship_oac_fleetgraph_agent_')) = 'ship_oac_fleetgraph_agent_';

CREATE INDEX IF NOT EXISTS idx_oauth_access_tokens_oauth_app_id
  ON oauth_access_tokens(oauth_app_id);
