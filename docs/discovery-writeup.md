# Discovery Requirement Write-Up

## 1. Yjs CRDT collaboration with dual persistence

**Where found**

- `web/src/components/Editor.tsx:194-198`
- `web/src/components/Editor.tsx:293-367`
- `web/src/components/Editor.tsx:548-555`
- `api/src/collaboration/index.ts:111-174`

**What it does and why it matters**

The editor creates a fresh `Y.Doc` for each `documentId`, then loads cached editor state from IndexedDB before connecting to the Yjs WebSocket provider. TipTap uses that `Y.Doc` through its collaboration extension. On the server, the collaboration layer persists both the binary Yjs update state and a TipTap JSON copy of the content.

This matters because collaborative editing has different needs than normal request/response editing. Yjs handles conflict-free concurrent edits, IndexedDB supports fast and offline-tolerant local loads, and the JSON copy keeps the document readable by REST API paths that are not connected to the realtime editor.

**How I would apply this in a future project**

In a future collaborative editor, I would isolate CRDT state by document identity, load local CRDT cache before opening the network connection, and persist both the CRDT-native format and an API-friendly normalized representation. That combination gives users realtime collaboration without making every read path depend on the realtime subsystem.

## 2. Worker-isolated Playwright E2E environments

**Where found**

- `e2e/fixtures/isolated-env.ts:1-15`
- `e2e/fixtures/isolated-env.ts:106-149`
- `e2e/fixtures/isolated-env.ts:151-200`
- `e2e/fixtures/isolated-env.ts:203-270`
- `e2e/global-setup.ts:1-10`
- `e2e/global-setup.ts:31-50`

**What it does and why it matters**

The Playwright fixture gives each worker its own PostgreSQL container, API server, and Vite preview server on dynamic ports. The global setup builds the API and web app once before workers start, so workers can run the built API and `vite preview` instead of separate full dev servers.

This matters because E2E tests are vulnerable to hidden shared state and resource contention. A separate database per worker prevents tests from mutating each other's data, while prebuilding the app avoids multiplying heavyweight Vite dev servers across parallel workers.

**How I would apply this in a future project**

For full-stack E2E suites, I would design the test harness around worker-scoped infrastructure: isolated databases, isolated application servers, dynamic port allocation, real migrations, and deterministic seed data. That setup costs more upfront, but it makes parallel E2E tests much more trustworthy.

## 3. Unified document model

**Where found**

- `api/src/db/schema.sql:98-131`
- `api/src/db/schema.sql:199-218`
- `shared/src/types/document.ts:33-44`
- `shared/src/types/document.ts:222-317`

**What it does and why it matters**

Ship stores many product concepts in one `documents` table, using a `document_type` discriminator for wikis, issues, programs, projects, sprints, people, weekly plans, weekly retros, standups, and weekly reviews. Shared content fields like TipTap JSON, Yjs state, hierarchy, visibility, and timestamps live on the base document row. Type-specific data lives in `properties` JSONB, while TypeScript document variants recover stronger typing in application code. Relationships use the `document_associations` junction table instead of direct `program_id`, `project_id`, or `sprint_id` columns.

This matters because the app can apply common behavior across many object types: editing, collaboration, visibility, history, hierarchy, and associations. The tradeoff is that the application layer must be disciplined about typing and relationship helpers so JSONB flexibility does not become inconsistent ad hoc data access.

**How I would apply this in a future project**

I would use this pattern when multiple entities share enough lifecycle and collaboration behavior to justify one base table. I would pair it with discriminated TypeScript types, centralized CRUD helpers, and clear conventions for what belongs in indexed columns, what belongs in JSONB properties, and what belongs in relationship tables.
