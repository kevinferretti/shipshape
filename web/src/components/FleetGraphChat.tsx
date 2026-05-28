import { useState } from 'react';
import { Icon } from '@/components/icons/uswds';
import { apiPost } from '@/lib/api';
import { cn } from '@/lib/cn';

interface FleetGraphChatProps {
  documentId: string;
  documentTitle: string;
  documentType: string;
}

interface ChatMessage {
  role: 'user' | 'assistant' | 'error';
  content: string;
  proposedActions?: Array<{
    id?: string;
    action_type?: string;
    label: string;
    description: string;
    requires_confirmation: boolean;
    status?: string;
  }>;
}

export function FleetGraphChat({ documentId, documentTitle, documentType }: FleetGraphChatProps) {
  const [open, setOpen] = useState(false);
  const [message, setMessage] = useState('');
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [loading, setLoading] = useState(false);
  const [actionLoadingKey, setActionLoadingKey] = useState<string | null>(null);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    const trimmed = message.trim();
    if (!trimmed || loading) return;

    setMessage('');
    setMessages((current) => [...current, { role: 'user', content: trimmed }]);
    setLoading(true);

    try {
      const response = await apiPost('/api/fleetgraph/chat', {
        document_id: documentId,
        message: trimmed,
      });

      if (!response.ok) {
        const error = await response.json().catch(() => null);
        throw new Error(error?.error || 'FleetGraph request failed');
      }

      const data = await response.json();
      setMessages((current) => [
        ...current,
        {
          role: 'assistant',
          content: data.answer || 'FleetGraph did not return an answer.',
          proposedActions: Array.isArray(data.proposed_actions) ? data.proposed_actions : [],
        },
      ]);
    } catch (error) {
      setMessages((current) => [
        ...current,
        {
          role: 'error',
          content: error instanceof Error ? error.message : 'FleetGraph is unavailable.',
        },
      ]);
    } finally {
      setLoading(false);
    }
  };

  const handleProposedAction = async (
    messageIndex: number,
    actionIndex: number,
    actionId: string,
    decision: 'approve' | 'reject'
  ) => {
    const actionKey = `${actionId}:${decision}`;
    setActionLoadingKey(actionKey);
    try {
      const response = await apiPost(`/api/fleetgraph/actions/${actionId}/${decision}`);
      if (!response.ok) {
        const error = await response.json().catch(() => null);
        throw new Error(error?.error?.message || error?.error || `FleetGraph ${decision} failed`);
      }

      setMessages((current) => current.map((entry, entryIndex) => {
        if (entryIndex !== messageIndex || !entry.proposedActions) return entry;
        return {
          ...entry,
          proposedActions: entry.proposedActions.map((action, currentActionIndex) =>
            currentActionIndex === actionIndex
              ? { ...action, status: decision === 'approve' ? 'executed' : 'rejected' }
              : action
          ),
        };
      }));
    } catch (error) {
      setMessages((current) => [
        ...current,
        {
          role: 'error',
          content: error instanceof Error ? error.message : 'FleetGraph action failed.',
        },
      ]);
    } finally {
      setActionLoadingKey(null);
    }
  };

  return (
    <div className="fixed bottom-4 right-4 z-50 flex flex-col items-end">
      {open && (
        <section
          className="mb-2 flex h-[30rem] w-[23rem] max-w-[calc(100vw-2rem)] flex-col overflow-hidden rounded-lg border border-border bg-background shadow-2xl"
          aria-label="FleetGraph chat"
        >
          <header className="flex items-center justify-between border-b border-border px-3 py-2">
            <div className="min-w-0">
              <h2 className="m-0 truncate text-sm font-semibold text-foreground">FleetGraph</h2>
              <p className="m-0 truncate text-xs text-muted">
                {documentType}: {documentTitle || 'Untitled'}
              </p>
            </div>
            <button
              type="button"
              onClick={() => setOpen(false)}
              className="flex h-7 w-7 items-center justify-center rounded text-muted hover:bg-border hover:text-foreground"
              aria-label="Close FleetGraph"
            >
              <Icon name="close" className="h-4 w-4" />
            </button>
          </header>

          <div className="flex-1 space-y-3 overflow-auto px-3 py-3">
            {messages.length === 0 && (
              <div className="rounded-md border border-border bg-border/20 p-3 text-sm text-muted">
                No messages yet.
              </div>
            )}
            {messages.map((entry, index) => (
              <div
                key={index}
                className={cn(
                  'rounded-md px-3 py-2 text-sm',
                  entry.role === 'user' && 'ml-8 bg-accent text-white',
                  entry.role === 'assistant' && 'mr-8 bg-border/40 text-foreground',
                  entry.role === 'error' && 'mr-8 border border-red-500/40 bg-red-500/10 text-red-300'
                )}
              >
                <p className="m-0 whitespace-pre-wrap">{entry.content}</p>
                {entry.proposedActions && entry.proposedActions.length > 0 && (
                  <div className="mt-2 space-y-1 border-t border-border/70 pt-2">
                    {entry.proposedActions.map((action, actionIndex) => (
                      <div key={action.id || actionIndex} className="rounded border border-amber-500/30 bg-amber-500/10 px-2 py-1">
                        <div className="text-xs font-semibold text-amber-300">{action.label}</div>
                        <div className="text-xs text-muted">{action.description}</div>
                        {action.id && action.status === 'pending' && (
                          <div className="mt-2 flex flex-wrap gap-2">
                            <button
                              type="button"
                              onClick={() => handleProposedAction(index, actionIndex, action.id!, 'approve')}
                              disabled={actionLoadingKey != null}
                              className="rounded bg-green-600 px-2 py-1 text-xs font-medium text-white hover:bg-green-700 disabled:opacity-50"
                            >
                              {actionLoadingKey === `${action.id}:approve` ? 'Approving...' : 'Approve'}
                            </button>
                            <button
                              type="button"
                              onClick={() => handleProposedAction(index, actionIndex, action.id!, 'reject')}
                              disabled={actionLoadingKey != null}
                              className="rounded border border-border px-2 py-1 text-xs text-muted hover:bg-border hover:text-foreground disabled:opacity-50"
                            >
                              {actionLoadingKey === `${action.id}:reject` ? 'Rejecting...' : 'Reject'}
                            </button>
                          </div>
                        )}
                        {action.status && action.status !== 'pending' && (
                          <div className="mt-1 text-xs text-muted">Status: {action.status}</div>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            ))}
            {loading && (
              <div className="mr-8 rounded-md bg-border/40 px-3 py-2 text-sm text-muted">
                Thinking...
              </div>
            )}
          </div>

          <form onSubmit={submit} className="border-t border-border p-2">
            <div className="flex items-end gap-2">
              <textarea
                value={message}
                onChange={(event) => setMessage(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && !event.shiftKey) {
                    event.preventDefault();
                    event.currentTarget.form?.requestSubmit();
                  }
                }}
                rows={2}
                className="min-h-10 flex-1 resize-none rounded-md border border-border bg-background px-2 py-2 text-sm text-foreground placeholder:text-muted focus:outline-none focus:ring-1 focus:ring-accent"
                placeholder="Ask FleetGraph..."
              />
              <button
                type="submit"
                disabled={loading || !message.trim()}
                className="flex h-10 w-10 items-center justify-center rounded-md bg-accent text-white hover:bg-accent/90 disabled:cursor-not-allowed disabled:opacity-50"
                aria-label="Send to FleetGraph"
              >
                <Icon name="arrow_forward" className="h-4 w-4" />
              </button>
            </div>
          </form>
        </section>
      )}

      <button
        type="button"
        onClick={() => setOpen((current) => !current)}
        className="flex h-11 items-center gap-2 rounded-full border border-border bg-background px-4 text-sm font-medium text-foreground shadow-lg hover:bg-border/40"
        aria-label="Open FleetGraph"
      >
        <Icon name="insights" className="h-4 w-4 text-accent" />
        <span>FleetGraph</span>
      </button>
    </div>
  );
}
