-- Indexes for audited common-flow read paths:
-- - GET /api/documents?type=wiki
-- - GET /api/issues
-- - GET /api/dashboard/my-week
CREATE INDEX IF NOT EXISTS idx_documents_active_type_position_created
  ON documents(workspace_id, document_type, position ASC, created_at DESC)
  WHERE archived_at IS NULL AND deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_documents_active_issue_filters
  ON documents(workspace_id, (properties->>'state'), (properties->>'priority'), updated_at DESC)
  WHERE document_type = 'issue' AND archived_at IS NULL AND deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_documents_weekly_person_week
  ON documents(workspace_id, document_type, (properties->>'person_id'), ((properties->>'week_number')::int))
  WHERE document_type IN ('weekly_plan', 'weekly_retro') AND archived_at IS NULL AND deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_documents_standup_author_date
  ON documents(workspace_id, (properties->>'author_id'), (properties->>'date'))
  WHERE document_type = 'standup' AND deleted_at IS NULL;
