-- Allow workspace admins to disable scheduled FleetGraph polling without a deploy.

ALTER TABLE workspaces
ADD COLUMN IF NOT EXISTS fleetgraph_polling_enabled BOOLEAN NOT NULL DEFAULT TRUE;
