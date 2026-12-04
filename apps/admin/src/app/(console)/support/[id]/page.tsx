'use client';

import { useMutation, useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { type FormEvent, use, useState } from 'react';
import { PERMISSIONS as P } from '@servora/shared';
import { Alert, Button, Field, Skeleton, Textarea, useToast } from '@servora/ui';
import { PageHeader, Section, Status } from '@/components/page';
import { Facts } from '@/components/table';
import { api, errorMessage } from '@/lib/api';
import { useCan, useMe } from '@/lib/auth';
import { dateTime, humanize, phoneDisplay } from '@/lib/format';
import { useGet } from '@/lib/hooks';

interface TicketDetail {
  id: string;
  ticketNumber: string;
  subject: string;
  status: string;
  priority: string;
  channel: string;
  orderId: string | null;
  assigneeId: string | null;
  createdAt: string;
  customer: { id: string; phone: string | null; email: string | null; name: string | null };
  messages: Array<{
    id: string;
    authorId: string | null;
    body: string;
    internal: boolean;
    createdAt: string;
  }>;
  whatsapp: {
    status: string;
    lastInboundAt: string | null;
    transcript: Array<{ direction: string; type: string; content: unknown; at: string }>;
  } | null;
}

function text(content: unknown): string {
  if (typeof content === 'string') return content;
  if (content && typeof content === 'object' && 'text' in content) return String(content.text);
  return JSON.stringify(content);
}

export default function TicketPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const can = useCan();
  const me = useMe().data;
  const qc = useQueryClient();
  const toast = useToast();
  const path = `/admin/support/tickets/${id}`;
  const q = useGet<TicketDetail>(path, {}, true, 20_000);
  const [body, setBody] = useState('');
  const [internal, setInternal] = useState(false);
  const refresh = () =>
    Promise.all([
      qc.invalidateQueries({ queryKey: [path] }),
      qc.invalidateQueries({ queryKey: ['/admin/support/tickets'] }),
    ]);
  const reply = useMutation({
    mutationFn: () =>
      api(`${path}/messages`, { method: 'POST', body: { body: body.trim(), internal } }),
    onSuccess: async () => {
      setBody('');
      toast(internal ? 'Note added.' : 'Reply sent.', 'success');
      await refresh();
    },
  });
  const patch = useMutation({
    mutationFn: (v: { status?: string; assigneeId?: string | null }) =>
      v.status !== undefined
        ? api(`${path}/status`, { method: 'PATCH', body: { status: v.status } })
        : api(`${path}/assignee`, { method: 'PATCH', body: { assigneeId: v.assigneeId } }),
    onSuccess: refresh,
    onError: (e) => toast(errorMessage(e), 'danger'),
  });
  if (q.error) return <Alert tone="danger">{errorMessage(q.error)}</Alert>;
  if (!q.data) return <Skeleton className="h-96" />;
  const t = q.data;
  const respond = can(P.SUPPORT_RESPOND);
  const windowOpen = t.whatsapp?.lastInboundAt
    ? Date.now() - new Date(t.whatsapp.lastInboundAt).getTime() < 24 * 3600_000
    : false;
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (body.trim()) reply.mutate();
  };
  return (
    <>
      <PageHeader
        back={{ href: '/support', label: 'Support inbox' }}
        title={
          <span className="flex flex-wrap items-center gap-3">
            {t.ticketNumber} <Status value={t.status} />
          </span>
        }
        description={`${t.subject} · ${humanize(t.channel)} · opened ${dateTime(t.createdAt)}`}
        actions={
          respond ? (
            <>
              {t.assigneeId !== me?.id ? (
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => patch.mutate({ assigneeId: me?.id ?? null })}
                >
                  Assign to me
                </Button>
              ) : null}
              {can(P.SUPPORT_ESCALATE) && t.status !== 'ESCALATED' ? (
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => patch.mutate({ status: 'ESCALATED' })}
                >
                  Escalate
                </Button>
              ) : null}
              {t.status !== 'RESOLVED' && t.status !== 'CLOSED' ? (
                <Button size="sm" onClick={() => patch.mutate({ status: 'RESOLVED' })}>
                  Mark resolved
                </Button>
              ) : (
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => patch.mutate({ status: 'OPEN' })}
                >
                  Reopen
                </Button>
              )}
            </>
          ) : null
        }
      />
      <div className="grid gap-5 lg:grid-cols-[1fr_20rem]">
        <div className="grid content-start gap-5">
          <Section title="Conversation">
            <ol className="grid gap-3">
              {t.messages.map((m) => (
                <li
                  key={m.id}
                  className={`rounded-card border p-3 text-sm ${m.internal ? 'border-warning bg-warning-soft/40' : m.authorId === t.customer.id ? 'border-border bg-surface-muted' : 'border-primary/40'}`}
                >
                  <p className="mb-1 text-xs text-muted-foreground">
                    {m.authorId === t.customer.id
                      ? 'Customer'
                      : m.internal
                        ? 'Internal note'
                        : 'Servora'}{' '}
                    · {dateTime(m.createdAt)}
                  </p>
                  <p className="whitespace-pre-wrap">{m.body}</p>
                </li>
              ))}
            </ol>
            {respond ? (
              <form method="post" onSubmit={submit} className="grid gap-3">
                {reply.isError ? <Alert tone="danger">{errorMessage(reply.error)}</Alert> : null}
                {t.channel === 'WHATSAPP' && !windowOpen && !internal ? (
                  <Alert tone="warning">
                    The customer has not written on WhatsApp in the last 24 hours, so WhatsApp will
                    not deliver a free-text reply. Ask them to message us, or add an internal note.
                  </Alert>
                ) : null}
                <Field
                  label={
                    internal ? 'Internal note (not sent to the customer)' : 'Reply to the customer'
                  }
                  hint="Never ask for PINs, passwords or card details."
                >
                  {(p) => (
                    <Textarea
                      {...p}
                      value={body}
                      onChange={(e) => setBody(e.target.value)}
                      maxLength={4000}
                    />
                  )}
                </Field>
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <label className="flex items-center gap-2 text-sm">
                    <input
                      type="checkbox"
                      className="size-4 accent-[var(--primary)]"
                      checked={internal}
                      onChange={(e) => setInternal(e.target.checked)}
                    />
                    Internal note
                  </label>
                  <Button type="submit" loading={reply.isPending} disabled={!body.trim()}>
                    {internal ? 'Add note' : 'Send reply'}
                  </Button>
                </div>
              </form>
            ) : null}
          </Section>
          {t.whatsapp ? (
            <Section title="WhatsApp transcript (last 50 messages)">
              <ol className="grid gap-2 text-sm">
                {t.whatsapp.transcript.map((m, i) => (
                  <li key={i} className={m.direction === 'INBOUND' ? '' : 'text-right'}>
                    <span
                      className={`inline-block max-w-[85%] rounded-card px-3 py-2 text-left ${m.direction === 'INBOUND' ? 'bg-surface-muted' : 'bg-primary-soft'}`}
                    >
                      <span className="block whitespace-pre-wrap break-words">
                        {text(m.content)}
                      </span>
                      <span className="block text-xs text-muted-foreground">{dateTime(m.at)}</span>
                    </span>
                  </li>
                ))}
              </ol>
            </Section>
          ) : null}
        </div>
        <Section title="Customer">
          <Facts
            items={[
              ['Name', t.customer.name ?? '—'],
              ['Phone', phoneDisplay(t.customer.phone)],
              ['Email', t.customer.email ?? '—'],
              ['Priority', humanize(t.priority)],
              [
                'Order',
                t.orderId ? (
                  <Link
                    key="o"
                    className="text-primary hover:underline"
                    href={`/orders/${t.orderId}`}
                  >
                    Open order
                  </Link>
                ) : (
                  '—'
                ),
              ],
            ]}
          />
          {can(P.USERS_READ) ? (
            <Link
              className="text-sm font-medium text-primary hover:underline"
              href={`/customers/${t.customer.id}`}
            >
              Open customer
            </Link>
          ) : null}
        </Section>
      </div>
    </>
  );
}
