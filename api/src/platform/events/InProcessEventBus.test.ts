import { describe, expect, it, vi } from 'vitest';
import { InProcessEventBus } from './InProcessEventBus.js';
import type { DocumentCreatedEvent } from './EventRegistry.js';

describe('InProcessEventBus', () => {
  it('delivers validated events to matching and global subscribers', async () => {
    const bus = new InProcessEventBus();
    const matchingHandler = vi.fn();
    const globalHandler = vi.fn();
    const otherHandler = vi.fn();

    bus.subscribe('document.created', matchingHandler);
    bus.subscribeAll(globalHandler);
    bus.subscribe('document.updated', otherHandler);

    const event = documentCreatedEvent();
    await bus.publish(event);

    expect(matchingHandler).toHaveBeenCalledWith(event);
    expect(globalHandler).toHaveBeenCalledWith(event);
    expect(otherHandler).not.toHaveBeenCalled();
  });

  it('stops delivering to unsubscribed handlers', async () => {
    const bus = new InProcessEventBus();
    const handler = vi.fn();
    const subscription = bus.subscribe('document.created', handler);

    subscription.unsubscribe();
    await bus.publish(documentCreatedEvent());

    expect(handler).not.toHaveBeenCalled();
  });
});

function documentCreatedEvent(): DocumentCreatedEvent {
  return {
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
}
