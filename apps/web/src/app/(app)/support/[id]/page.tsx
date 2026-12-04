'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft } from 'lucide-react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useState } from 'react';
import { Alert, Badge, Button, Card, EmptyState, Field, Skeleton, Textarea, cn } from '@servora/ui';
import { api, errorMessage } from '@/lib/api';
import { dateTime } from '@/lib/format';
import type { TicketDetail } from '@/lib/types';

const STATUS: Record<string, string> = {
  OPEN: 'Open',
  PENDING_CUSTOMER: 'Awaiting your reply',
  ESCALATED: 'Escalated',
  RESOLVED: 'Resolved',
  CLOSED: 'Closed',
};

export default function TicketPage() {
  const { id } = useParams<{ id: string }>();
  const qc = useQueryClient();
  const [body, setBody] = useState('');
  const t = useQuery({
    queryKey: ['ticket', id],
    queryFn: () => api<TicketDetail>(`/support/tickets/${id}`),
    refetchInterval: 30_000,
  });
  const send = useMutation({
    mutationFn: () => api(`/support/tickets/${id}/messages`, { method: 'POST', body: { body } }),
    onSuccess: async () => {
      setBody('');
      await qc.invalidateQueries({ queryKey: ['ticket', id] });
    },
  });

  if (t.isLoading) return <Skeleton className="h-64" />;
  if (t.isError)
    return (
      <Card>
        <EmptyState
          title="Couldn't load this request"
          description={errorMessage(t.error)}
          action={
            <Link href="/support" className="font-medium text-primary hover:underline">
              Back to support
            </Link>
          }
        />
      </Card>
    );
  const ticket = t.data!;
  const closed = ticket.status === 'CLOSED';

  return (
    <div className="mx-auto grid max-w-2xl gap-6">
      <Link
        href="/support"
        className="inline-flex items-center gap-1 text-sm font-medium text-muted-foreground hover:text-foreground"
      >
        <ArrowLeft className="size-4" aria-hidden="true" /> Support
      </Link>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">{ticket.subject}</h1>
          <p className="text-muted-foreground">{ticket.ticketNumber}</p>
        </div>
        <Badge>{STATUS[ticket.status] ?? ticket.status}</Badge>
      </div>
      <Card>
        <ol className="grid gap-4" aria-label="Conversation">
          {ticket.messages.map((m) => (
            <li
              key={m.id}
              className={cn(
                'max-w-[85%] rounded-2xl px-4 py-3',
                m.fromSupport
                  ? 'bg-surface-muted'
                  : 'justify-self-end bg-primary-soft text-primary-soft-foreground',
              )}
            >
              <p className="text-xs font-semibold">{m.fromSupport ? 'Servora support' : 'You'}</p>
              <p className="mt-1 whitespace-pre-wrap break-words">{m.body}</p>
              <p className="mt-1 text-xs opacity-80">{dateTime(m.createdAt)}</p>
            </li>
          ))}
        </ol>
      </Card>
      {closed ? (
        <Alert tone="info">This request is closed. Open a new one if you still need help.</Alert>
      ) : (
        <form
          method="post"
          className="grid gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (body.trim()) send.mutate();
          }}
        >
          <Field label="Reply" error={send.isError ? errorMessage(send.error) : undefined}>
            {(p) => (
              <Textarea {...p} rows={3} value={body} onChange={(e) => setBody(e.target.value)} />
            )}
          </Field>
          <Button
            type="submit"
            loading={send.isPending}
            disabled={!body.trim()}
            className="justify-self-start"
          >
            Send reply
          </Button>
        </form>
      )}
    </div>
  );
}
