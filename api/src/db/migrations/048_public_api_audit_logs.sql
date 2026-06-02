CREATE TABLE IF NOT EXISTS public_api_audit_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID REFERENCES workspaces(id) ON DELETE SET NULL,
  oauth_app_id UUID REFERENCES oauth_apps(id) ON DELETE SET NULL,
  client_id TEXT,
  user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  token_id UUID REFERENCES oauth_access_tokens(id) ON DELETE SET NULL,
  method TEXT NOT NULL,
  route TEXT NOT NULL,
  required_scope TEXT,
  status_code INTEGER NOT NULL,
  latency_ms DOUBLE PRECISION NOT NULL,
  request_id TEXT NOT NULL,
  ip_address INET,
  user_agent TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_public_api_audit_logs_client_created
  ON public_api_audit_logs(client_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_public_api_audit_logs_user_created
  ON public_api_audit_logs(user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_public_api_audit_logs_workspace_created
  ON public_api_audit_logs(workspace_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_public_api_audit_logs_request_id
  ON public_api_audit_logs(request_id);
