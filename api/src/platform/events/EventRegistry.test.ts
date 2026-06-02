import { describe, expect, it } from 'vitest';
import {
  eventRegistry,
  REQUIRED_EVENT_TYPES,
  DocumentCreatedEventSchema,
  EVENT_SCHEMAS,
  type PlatformEventType,
} from './EventRegistry.js';

const baseEvent = {
  id: '00000000-0000-4000-8000-000000000001',
  schema_version: 1,
  occurred_at: '2026-01-01T00:00:00.000Z',
};

const documentReference = {
  id: '00000000-0000-4000-8000-000000000002',
  workspace_id: '00000000-0000-4000-8000-000000000003',
  document_type: 'wiki',
  title: 'Created wiki',
  visibility: 'workspace',
  created_by: '00000000-0000-4000-8000-000000000004',
  created_at: '2026-01-01T00:00:00.000Z',
  updated_at: '2026-01-01T00:00:00.000Z',
};

const issueReference = {
  id: '00000000-0000-4000-8000-000000000005',
  workspace_id: '00000000-0000-4000-8000-000000000003',
  title: 'Fix webhook delivery',
  ticket_number: 42,
  state: 'backlog',
  priority: 'high',
  assignee_id: '00000000-0000-4000-8000-000000000006',
  sprint_id: '00000000-0000-4000-8000-000000000007',
  project_id: '00000000-0000-4000-8000-000000000008',
  created_at: '2026-01-01T00:00:00.000Z',
  updated_at: '2026-01-01T00:00:00.000Z',
};

const issueIdentity = {
  id: issueReference.id,
  workspace_id: issueReference.workspace_id,
  title: issueReference.title,
  ticket_number: issueReference.ticket_number,
};

const sprintReference = {
  id: '00000000-0000-4000-8000-000000000009',
  workspace_id: '00000000-0000-4000-8000-000000000003',
  title: 'Week 42',
  sprint_number: 42,
  status: 'active',
  project_id: '00000000-0000-4000-8000-000000000008',
  start_date: '2026-01-05',
  end_date: '2026-01-11',
  created_at: '2026-01-01T00:00:00.000Z',
  updated_at: '2026-01-01T00:00:00.000Z',
};

const validEventsByType = {
  'document.created': {
    ...baseEvent,
    type: 'document.created',
    data: {
      document: documentReference,
    },
  },
  'document.updated': {
    ...baseEvent,
    type: 'document.updated',
    data: {
      document: {
        ...documentReference,
        title: 'Updated wiki',
      },
      changed_fields: ['title'],
      updated_by: '00000000-0000-4000-8000-000000000004',
    },
  },
  'document.deleted': {
    ...baseEvent,
    type: 'document.deleted',
    data: {
      document: {
        id: documentReference.id,
        workspace_id: documentReference.workspace_id,
        document_type: documentReference.document_type,
        title: documentReference.title,
      },
      deleted_by: '00000000-0000-4000-8000-000000000004',
      deleted_at: '2026-01-01T00:00:00.000Z',
    },
  },
  'issue.created': {
    ...baseEvent,
    type: 'issue.created',
    data: {
      issue: issueReference,
    },
  },
  'issue.assigned': {
    ...baseEvent,
    type: 'issue.assigned',
    data: {
      issue: issueIdentity,
      previous_assignee_id: null,
      assignee_id: '00000000-0000-4000-8000-000000000006',
      assigned_by: '00000000-0000-4000-8000-000000000004',
      assigned_at: '2026-01-01T00:00:00.000Z',
    },
  },
  'issue.status_changed': {
    ...baseEvent,
    type: 'issue.status_changed',
    data: {
      issue: issueIdentity,
      previous_status: 'todo',
      status: 'in_progress',
      changed_by: '00000000-0000-4000-8000-000000000004',
      changed_at: '2026-01-01T00:00:00.000Z',
    },
  },
  'sprint.started': {
    ...baseEvent,
    type: 'sprint.started',
    data: {
      sprint: sprintReference,
      started_by: '00000000-0000-4000-8000-000000000004',
      started_at: '2026-01-01T00:00:00.000Z',
    },
  },
  'sprint.completed': {
    ...baseEvent,
    type: 'sprint.completed',
    data: {
      sprint: {
        ...sprintReference,
        status: 'completed',
      },
      completed_by: '00000000-0000-4000-8000-000000000004',
      completed_at: '2026-01-01T00:00:00.000Z',
    },
  },
} satisfies Record<PlatformEventType, unknown>;

describe('EventRegistry', () => {
  it('registers every required Plugforge event type with schema version metadata', () => {
    expect(eventRegistry.list()).toEqual(
      REQUIRED_EVENT_TYPES.map((type) => ({
        type,
        schemaVersion: 1,
      }))
    );

    for (const eventType of REQUIRED_EVENT_TYPES) {
      expect(eventRegistry.getSchema(eventType)).toBeDefined();
    }
  });

  it('validates the versioned document.created schema', () => {
    const event = validEventsByType['document.created'];

    expect(DocumentCreatedEventSchema.parse(event)).toEqual(event);
    expect(() => DocumentCreatedEventSchema.parse({
      ...event,
      schema_version: 2,
    })).toThrow();
  });

  it('validates event-specific v1 data schemas for every required event type', () => {
    for (const eventType of REQUIRED_EVENT_TYPES) {
      expect(EVENT_SCHEMAS[eventType].parse(validEventsByType[eventType])).toEqual(validEventsByType[eventType]);
    }
  });

  it('rejects placeholder-shaped payloads for reserved event contracts', () => {
    for (const eventType of REQUIRED_EVENT_TYPES.filter((type) => type !== 'document.created')) {
      expect(() => EVENT_SCHEMAS[eventType].parse({
        ...baseEvent,
        type: eventType,
        data: {
          arbitrary: 'payload',
        },
      })).toThrow();
    }
  });
});
