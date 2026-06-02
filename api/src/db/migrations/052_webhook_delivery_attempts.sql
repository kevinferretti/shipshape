CREATE TABLE IF NOT EXISTS webhook_delivery_attempts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  webhook_delivery_id UUID NOT NULL REFERENCES webhook_deliveries(id) ON DELETE CASCADE,
  webhook_subscription_id UUID NOT NULL REFERENCES webhook_subscriptions(id) ON DELETE CASCADE,
  webhook_event_id UUID NOT NULL REFERENCES webhook_events(id) ON DELETE CASCADE,
  attempt_number INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'success', 'failed', 'dlq')),
  request_url TEXT NOT NULL,
  response_status INTEGER,
  response_excerpt TEXT,
  error_message TEXT,
  latency_ms INTEGER,
  attempted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT webhook_delivery_attempts_attempt_positive CHECK (attempt_number > 0),
  CONSTRAINT webhook_delivery_attempts_delivery_attempt_unique UNIQUE (webhook_delivery_id, attempt_number)
);

INSERT INTO webhook_delivery_attempts (
  workspace_id, webhook_delivery_id, webhook_subscription_id, webhook_event_id,
  attempt_number, status, request_url, response_status, response_excerpt,
  error_message, latency_ms, attempted_at, completed_at, created_at
)
SELECT
  workspace_id, id, webhook_subscription_id, webhook_event_id,
  attempt_number, status, request_url, response_status, response_excerpt,
  error_message, latency_ms, attempted_at, completed_at, created_at
FROM webhook_deliveries
WHERE status <> 'pending'
ON CONFLICT (webhook_delivery_id, attempt_number) DO NOTHING;

CREATE INDEX IF NOT EXISTS idx_webhook_delivery_attempts_delivery
  ON webhook_delivery_attempts(webhook_delivery_id, attempt_number ASC);
CREATE INDEX IF NOT EXISTS idx_webhook_delivery_attempts_workspace_attempted
  ON webhook_delivery_attempts(workspace_id, attempted_at DESC);
