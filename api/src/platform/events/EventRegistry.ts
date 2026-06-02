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

const DocumentIdentitySchema = DocumentReferenceSchema.pick({
  id: true,
  workspace_id: true,
  document_type: true,
  title: true,
});

const IssueStateSchema = z.enum([
  'triage',
  'backlog',
  'todo',
  'in_progress',
  'in_review',
  'done',
  'cancelled',
]);

const IssuePrioritySchema = z.enum(['low', 'medium', 'high', 'urgent']).nullable();

const IssueReferenceSchema = z.object({
  id: z.string().uuid(),
  workspace_id: z.string().uuid(),
  title: z.string(),
  ticket_number: z.number().int().positive().nullable(),
  state: IssueStateSchema,
  priority: IssuePrioritySchema,
  assignee_id: z.string().uuid().nullable(),
  sprint_id: z.string().uuid().nullable(),
  project_id: z.string().uuid().nullable(),
  created_at: z.string().datetime(),
  updated_at: z.string().datetime(),
});

const IssueIdentitySchema = IssueReferenceSchema.pick({
  id: true,
  workspace_id: true,
  title: true,
  ticket_number: true,
});

const SprintStatusSchema = z.enum(['planned', 'active', 'completed']).nullable();
const DateOnlySchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

const SprintReferenceSchema = z.object({
  id: z.string().uuid(),
  workspace_id: z.string().uuid(),
  title: z.string(),
  sprint_number: z.number().int().positive().nullable(),
  status: SprintStatusSchema,
  project_id: z.string().uuid().nullable(),
  start_date: DateOnlySchema.nullable(),
  end_date: DateOnlySchema.nullable(),
  created_at: z.string().datetime(),
  updated_at: z.string().datetime(),
});

export const DocumentCreatedEventSchema = EventEnvelopeBaseSchema.extend({
  type: z.literal('document.created'),
  data: z.object({
    document: DocumentReferenceSchema,
  }),
});

export const DocumentUpdatedEventSchema = EventEnvelopeBaseSchema.extend({
  type: z.literal('document.updated'),
  data: z.object({
    document: DocumentReferenceSchema,
    changed_fields: z.array(z.string()).min(1),
    updated_by: z.string().uuid().nullable(),
  }),
});

export const DocumentDeletedEventSchema = EventEnvelopeBaseSchema.extend({
  type: z.literal('document.deleted'),
  data: z.object({
    document: DocumentIdentitySchema,
    deleted_by: z.string().uuid().nullable(),
    deleted_at: z.string().datetime(),
  }),
});

export const IssueCreatedEventSchema = EventEnvelopeBaseSchema.extend({
  type: z.literal('issue.created'),
  data: z.object({
    issue: IssueReferenceSchema,
  }),
});

export const IssueAssignedEventSchema = EventEnvelopeBaseSchema.extend({
  type: z.literal('issue.assigned'),
  data: z.object({
    issue: IssueIdentitySchema,
    previous_assignee_id: z.string().uuid().nullable(),
    assignee_id: z.string().uuid().nullable(),
    assigned_by: z.string().uuid().nullable(),
    assigned_at: z.string().datetime(),
  }),
});

export const IssueStatusChangedEventSchema = EventEnvelopeBaseSchema.extend({
  type: z.literal('issue.status_changed'),
  data: z.object({
    issue: IssueIdentitySchema,
    previous_status: IssueStateSchema,
    status: IssueStateSchema,
    changed_by: z.string().uuid().nullable(),
    changed_at: z.string().datetime(),
  }),
});

export const SprintStartedEventSchema = EventEnvelopeBaseSchema.extend({
  type: z.literal('sprint.started'),
  data: z.object({
    sprint: SprintReferenceSchema,
    started_by: z.string().uuid().nullable(),
    started_at: z.string().datetime(),
  }),
});

export const SprintCompletedEventSchema = EventEnvelopeBaseSchema.extend({
  type: z.literal('sprint.completed'),
  data: z.object({
    sprint: SprintReferenceSchema,
    completed_by: z.string().uuid().nullable(),
    completed_at: z.string().datetime(),
  }),
});

export const EVENT_SCHEMAS = {
  'document.created': DocumentCreatedEventSchema,
  'document.updated': DocumentUpdatedEventSchema,
  'document.deleted': DocumentDeletedEventSchema,
  'issue.created': IssueCreatedEventSchema,
  'issue.assigned': IssueAssignedEventSchema,
  'issue.status_changed': IssueStatusChangedEventSchema,
  'sprint.started': SprintStartedEventSchema,
  'sprint.completed': SprintCompletedEventSchema,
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
