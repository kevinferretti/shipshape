-- Durable human-in-the-loop actions proposed by FleetGraph.
-- The agent may propose these records, but only an authenticated user can approve
-- execution through deterministic server-side code.

CREATE TABLE IF NOT EXISTS fleetgraph_action_proposals (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  run_id UUID REFERENCES fleetgraph_runs(id) ON DELETE SET NULL,
  finding_id UUID REFERENCES fleetgraph_findings(id) ON DELETE SET NULL,
  action_type TEXT NOT NULL CHECK (action_type IN ('assign_issue')),
  target_document_id UUID NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  target_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  payload JSONB NOT NULL DEFAULT '{}',
  preconditions JSONB NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'executed', 'failed', 'expired')),
  created_by_agent TEXT NOT NULL DEFAULT 'fleetgraph',
  decided_by UUID REFERENCES users(id) ON DELETE SET NULL,
  decided_at TIMESTAMPTZ,
  executed_at TIMESTAMPTZ,
  error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_fleetgraph_action_proposals_pending_target
  ON fleetgraph_action_proposals(workspace_id, action_type, target_document_id)
  WHERE status = 'pending';

CREATE INDEX IF NOT EXISTS idx_fleetgraph_action_proposals_finding
  ON fleetgraph_action_proposals(finding_id)
  WHERE finding_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_fleetgraph_action_proposals_workspace_status
  ON fleetgraph_action_proposals(workspace_id, status, created_at DESC);
