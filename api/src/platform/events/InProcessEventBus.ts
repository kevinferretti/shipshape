import type { EventHandler, EventSubscription, IEventBus } from './IEventBus.js';
import { eventRegistry, type PlatformEvent } from './EventRegistry.js';

export class InProcessEventBus implements IEventBus {
  private readonly handlers = new Map<string, Set<EventHandler>>();
  private readonly allHandlers = new Set<EventHandler>();

  async publish<TEvent extends PlatformEvent>(event: TEvent): Promise<void> {
    const validatedEvent = eventRegistry.validate(event) as TEvent;
    const handlers = [
      ...this.allHandlers,
      ...Array.from(this.handlers.get(validatedEvent.type) ?? []),
    ];

    for (const handler of handlers) {
      await handler(validatedEvent);
    }
  }

  subscribe<TEvent extends PlatformEvent>(
    eventType: TEvent['type'],
    handler: EventHandler<TEvent>
  ): EventSubscription {
    const handlers = this.handlers.get(eventType) ?? new Set<EventHandler>();
    handlers.add(handler as EventHandler);
    this.handlers.set(eventType, handlers);

    return {
      unsubscribe: () => {
        handlers.delete(handler as EventHandler);
        if (handlers.size === 0) {
          this.handlers.delete(eventType);
        }
      },
    };
  }

  subscribeAll(handler: EventHandler): EventSubscription {
    this.allHandlers.add(handler);
    return {
      unsubscribe: () => {
        this.allHandlers.delete(handler);
      },
    };
  }
}

export const inProcessEventBus = new InProcessEventBus();
