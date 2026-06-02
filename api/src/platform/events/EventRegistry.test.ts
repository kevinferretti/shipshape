import { describe, expect, it } from 'vitest';
import {
  eventRegistry,
  REQUIRED_EVENT_TYPES,
  DocumentCreatedEventSchema,
} from './EventRegistry.js';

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
    const event = {
      id: '00000000-0000-4000-8000-000000000001',
      type: 'document.created',
      schema_version: 1,
      occurred_at: '2026-01-01T00:00:00.000Z',
      data: {
        document: {
          id: '00000000-0000-4000-8000-000000000002',
          workspace_id: '00000000-0000-4000-8000-000000000003',
          document_type: 'wiki',
          title: 'Created wiki',
          visibility: 'workspace',
          created_by: '00000000-0000-4000-8000-000000000004',
          created_at: '2026-01-01T00:00:00.000Z',
          updated_at: '2026-01-01T00:00:00.000Z',
        },
      },
    };

    expect(DocumentCreatedEventSchema.parse(event)).toEqual(event);
    expect(() => DocumentCreatedEventSchema.parse({
      ...event,
      schema_version: 2,
    })).toThrow();
  });
});
