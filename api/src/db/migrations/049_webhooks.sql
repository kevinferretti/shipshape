CREATE TABLE IF NOT EXISTS webhook_subscriptions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  oauth_app_id UUID REFERENCES oauth_apps(id) ON DELETE SET NULL,
  created_by_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  target_url TEXT NOT NULL,
  event_types TEXT[] NOT NULL,
  signing_secret_ciphertext TEXT NOT NULL,
  signing_secret_key_id TEXT NOT NULL,
  signing_secret_version INTEGER NOT NULL DEFAULT 1,
  signing_secret_fingerprint TEXT NOT NULL,
  signing_secret_hash TEXT NOT NULL,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT webhook_subscriptions_target_url_not_blank CHECK (length(btrim(target_url)) > 0),
  CONSTRAINT webhook_subscriptions_event_types_not_empty CHECK (array_length(event_types, 1) > 0),
  CONSTRAINT webhook_subscriptions_secret_material_not_hash_only
    CHECK (
      length(signing_secret_ciphertext) > 40
      AND signing_secret_key_id <> ''
      AND signing_secret_ciphertext <> signing_secret_hash
    ),
  CONSTRAINT webhook_subscriptions_secret_version_positive CHECK (signing_secret_version > 0)
);

CREATE TABLE IF NOT EXISTS webhook_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL,
  platform_event_id UUID NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),

  UNIQUE(platform_event_id)
);

CREATE TABLE IF NOT EXISTS webhook_deliveries (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  webhook_subscription_id UUID NOT NULL REFERENCES webhook_subscriptions(id) ON DELETE CASCADE,
  webhook_event_id UUID NOT NULL REFERENCES webhook_events(id) ON DELETE CASCADE,
  signing_secret_version INTEGER NOT NULL,
  signing_secret_ciphertext TEXT NOT NULL,
  signing_secret_key_id TEXT NOT NULL,
  attempt_number INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL CHECK (status IN ('pending', 'success', 'failed', 'dlq')),
  request_url TEXT NOT NULL,
  response_status INTEGER,
  response_excerpt TEXT,
  error_message TEXT,
  latency_ms INTEGER,
  attempted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  next_attempt_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT webhook_deliveries_attempt_positive CHECK (attempt_number > 0)
);

CREATE INDEX IF NOT EXISTS idx_webhook_subscriptions_workspace_created
  ON webhook_subscriptions(workspace_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_webhook_subscriptions_workspace_active
  ON webhook_subscriptions(workspace_id, active);

CREATE INDEX IF NOT EXISTS idx_webhook_events_workspace_created
  ON webhook_events(workspace_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_workspace_attempted
  ON webhook_deliveries(workspace_id, attempted_at DESC);

CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_subscription_attempted
  ON webhook_deliveries(webhook_subscription_id, attempted_at DESC);

CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_due_retry
  ON webhook_deliveries(next_attempt_at ASC)
  WHERE status = 'failed' AND next_attempt_at IS NOT NULL;
