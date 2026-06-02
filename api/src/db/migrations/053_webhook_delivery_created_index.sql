CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_workspace_created
  ON webhook_deliveries(workspace_id, created_at DESC, id DESC);
