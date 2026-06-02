import { REQUIRED_EVENT_TYPES, type PlatformEvent, type PlatformEventType } from './EventRegistry.js';

export type EventHandler<TEvent extends PlatformEvent = PlatformEvent> = (event: TEvent) => void | Promise<void>;

export interface EventSubscription {
  unsubscribe(): void;
}

export interface IEventBus {
  publish<TEvent extends PlatformEvent>(event: TEvent): Promise<void>;
  subscribe<TEvent extends PlatformEvent>(
    eventType: TEvent['type'],
    handler: EventHandler<TEvent>
  ): EventSubscription;
  subscribeAll(handler: EventHandler): EventSubscription;
}

export function isPlatformEventType(value: string): value is PlatformEventType {
  return (REQUIRED_EVENT_TYPES as readonly string[]).includes(value);
}
