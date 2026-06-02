import { z } from 'zod';

export const REQUIRED_EVENT_TYPES = [
  'document.created',
  'document.updated',
  'document.deleted',
  'issue.created',
  'issue.assigned',
  'issue.status_changed',
  'sprint.started',
  'sprint.completed',
] as const;

export type PlatformEventType = typeof REQUIRED_EVENT_TYPES[number];

const EventEnvelopeBaseSchema = z.object({
  id: z.string().uuid(),
  type: z.enum(REQUIRED_EVENT_TYPES),
  schema_version: z.literal(1),
  occurred_at: z.string().datetime(),
});

const DocumentReferenceSchema = z.object({
  id: z.string().uuid(),
  workspace_id: z.string().uuid(),
  document_type: z.string(),
  title: z.string(),
  visibility: z.enum(['private', 'workspace']),
  created_by: z.string().uuid().nullable(),
  created_at: z.string().datetime(),
  updated_at: z.string().datetime(),
});

export const DocumentCreatedEventSchema = EventEnvelopeBaseSchema.extend({
  type: z.literal('document.created'),
  data: z.object({
    document: DocumentReferenceSchema,
  }),
});

const ReservedEventDataSchema = z.record(z.unknown());

export const EVENT_SCHEMAS = {
  'document.created': DocumentCreatedEventSchema,
  'document.updated': EventEnvelopeBaseSchema.extend({
    type: z.literal('document.updated'),
    data: ReservedEventDataSchema,
  }),
  'document.deleted': EventEnvelopeBaseSchema.extend({
    type: z.literal('document.deleted'),
    data: ReservedEventDataSchema,
  }),
  'issue.created': EventEnvelopeBaseSchema.extend({
    type: z.literal('issue.created'),
    data: ReservedEventDataSchema,
  }),
  'issue.assigned': EventEnvelopeBaseSchema.extend({
    type: z.literal('issue.assigned'),
    data: ReservedEventDataSchema,
  }),
  'issue.status_changed': EventEnvelopeBaseSchema.extend({
    type: z.literal('issue.status_changed'),
    data: ReservedEventDataSchema,
  }),
  'sprint.started': EventEnvelopeBaseSchema.extend({
    type: z.literal('sprint.started'),
    data: ReservedEventDataSchema,
  }),
  'sprint.completed': EventEnvelopeBaseSchema.extend({
    type: z.literal('sprint.completed'),
    data: ReservedEventDataSchema,
  }),
} satisfies Record<PlatformEventType, z.ZodTypeAny>;

export type DocumentCreatedEvent = z.infer<typeof DocumentCreatedEventSchema>;
export type PlatformEvent = z.infer<(typeof EVENT_SCHEMAS)[PlatformEventType]>;

export class EventRegistry {
  constructor(private readonly schemas = EVENT_SCHEMAS) {}

  list(): Array<{ type: PlatformEventType; schemaVersion: number }> {
    return REQUIRED_EVENT_TYPES.map((type) => ({
      type,
      schemaVersion: 1,
    }));
  }

  getSchema(type: PlatformEventType): z.ZodTypeAny {
    return this.schemas[type];
  }

  validate(event: PlatformEvent): PlatformEvent {
    const schema = this.schemas[event.type];
    return schema.parse(event) as PlatformEvent;
  }
}

export const eventRegistry = new EventRegistry();
