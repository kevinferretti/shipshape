ALTER TABLE webhook_events
  ADD COLUMN IF NOT EXISTS idempotency_key TEXT;

UPDATE webhook_events
SET idempotency_key = platform_event_id::text
WHERE idempotency_key IS NULL;

ALTER TABLE webhook_events
  ALTER COLUMN idempotency_key SET NOT NULL;

ALTER TABLE webhook_deliveries
  ADD COLUMN IF NOT EXISTS signing_secret_ciphertext TEXT,
  ADD COLUMN IF NOT EXISTS signing_secret_key_id TEXT,
  ADD COLUMN IF NOT EXISTS next_attempt_at TIMESTAMPTZ;

UPDATE webhook_deliveries d
SET signing_secret_ciphertext = s.signing_secret_ciphertext,
    signing_secret_key_id = s.signing_secret_key_id,
    signing_secret_version = s.signing_secret_version
FROM webhook_subscriptions s
WHERE d.webhook_subscription_id = s.id
  AND (d.signing_secret_ciphertext IS NULL OR d.signing_secret_key_id IS NULL);

ALTER TABLE webhook_deliveries
  ALTER COLUMN signing_secret_ciphertext SET NOT NULL,
  ALTER COLUMN signing_secret_key_id SET NOT NULL;

ALTER TABLE webhook_deliveries
  DROP CONSTRAINT IF EXISTS webhook_deliveries_status_check,
  ADD CONSTRAINT webhook_deliveries_status_check
    CHECK (status IN ('pending', 'success', 'failed', 'dlq'));

CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_due_retry
  ON webhook_deliveries(next_attempt_at ASC)
  WHERE status = 'failed' AND next_attempt_at IS NOT NULL;
