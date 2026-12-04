'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { LifeBuoy, MessageCircle } from 'lucide-react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useState } from 'react';
import { useForm } from 'react-hook-form';
import { z } from 'zod';
import {
  Alert,
  Badge,
  Button,
  Card,
  CardDescription,
  CardHeader,
  CardTitle,
  EmptyState,
  Field,
  Input,
  Skeleton,
  Textarea,
} from '@servora/ui';
import { PageHeader } from '@/components/app-shell';
import { type Paginated, api, applyFieldErrors, errorMessage } from '@/lib/api';
import { dateTime } from '@/lib/format';
import type { Ticket } from '@/lib/types';

const WHATSAPP_NUMBER = process.env.NEXT_PUBLIC_WHATSAPP_NUMBER ?? '';

const schema = z.object({
  subject: z.string().trim().min(4, 'At least 4 characters').max(200),
  body: z.string().trim().min(5, 'Tell us a little more').max(4000),
});

const TICKET_STATUS: Record<
  string,
  { text: string; tone: 'neutral' | 'success' | 'warning' | 'info' }
> = {
  OPEN: { text: 'Open', tone: 'info' },
  PENDING_CUSTOMER: { text: 'Awaiting your reply', tone: 'warning' },
  ESCALATED: { text: 'Escalated', tone: 'warning' },
  RESOLVED: { text: 'Resolved', tone: 'success' },
  CLOSED: { text: 'Closed', tone: 'neutral' },
};

function NewTicket() {
  const router = useRouter();
  const qc = useQueryClient();
  const orderId = useSearchParams().get('order');
  const [error, setError] = useState<string | null>(null);
  const form = useForm<z.infer<typeof schema>>({
    resolver: zodResolver(schema),
    defaultValues: { subject: orderId ? 'Help with an order' : '', body: '' },
  });
  const onSubmit = form.handleSubmit(async (v) => {
    setError(null);
    try {
      const t = await api<Ticket>('/support/tickets', {
        method: 'POST',
        body: { ...v, ...(orderId ? { orderId } : {}) },
      });
      await qc.invalidateQueries({ queryKey: ['tickets'] });
      router.push(`/support/${t.id}`);
    } catch (err) {
      if (!applyFieldErrors(err, form.setError, ['subject', 'body'])) setError(errorMessage(err));
    }
  });
  return (
    <form method="post" onSubmit={onSubmit} noValidate className="grid gap-4">
      {error ? <Alert tone="danger">{error}</Alert> : null}
      {orderId ? <Alert tone="info">This ticket will be linked to your order.</Alert> : null}
      <Field label="Subject" error={form.formState.errors.subject?.message}>
        {(p) => <Input {...p} {...form.register('subject')} />}
      </Field>
      <Field
        label="How can we help?"
        hint="Include the phone, meter or card number involved. Never share your PIN or password."
        error={form.formState.errors.body?.message}
      >
        {(p) => <Textarea {...p} rows={5} {...form.register('body')} />}
      </Field>
      <Button type="submit" loading={form.formState.isSubmitting} className="justify-self-start">
        Send
      </Button>
    </form>
  );
}

export default function SupportPage() {
  const tickets = useQuery({
    queryKey: ['tickets'],
    queryFn: () => api<Paginated<Ticket>>('/support/tickets', { query: { pageSize: 50 } }),
  });
  return (
    <>
      <PageHeader title="Support" description="We usually reply within a few hours." />
      <div className="grid gap-6 lg:grid-cols-[1fr_1fr] lg:items-start">
        <Card>
          <CardHeader>
            <CardTitle>New request</CardTitle>
            <CardDescription>Our team replies here and notifies you.</CardDescription>
          </CardHeader>
          <Suspense>
            <NewTicket />
          </Suspense>
          {WHATSAPP_NUMBER ? (
            <p className="mt-6 flex items-center gap-2 border-t border-border pt-4 text-sm text-muted-foreground">
              <MessageCircle className="size-4 text-primary" aria-hidden="true" />
              Prefer chat?{' '}
              <a
                className="font-medium text-primary hover:underline"
                href={`https://wa.me/${WHATSAPP_NUMBER}?text=9`}
                target="_blank"
                rel="noopener noreferrer"
              >
                Message us on WhatsApp
              </a>
            </p>
          ) : null}
        </Card>
        <Card className="p-0 sm:p-0">
          <h2 className="px-5 pt-5 text-lg font-semibold">Your requests</h2>
          {tickets.isLoading ? (
            <div className="grid gap-3 p-5">
              {[0, 1].map((i) => (
                <Skeleton key={i} className="h-14" />
              ))}
            </div>
          ) : tickets.isError ? (
            <EmptyState
              title="Couldn't load your requests"
              description={errorMessage(tickets.error)}
            />
          ) : tickets.data!.data.length === 0 ? (
            <EmptyState icon={<LifeBuoy />} title="No requests yet" />
          ) : (
            <ul className="mt-3 divide-y divide-border">
              {tickets.data!.data.map((t) => (
                <li key={t.id}>
                  <Link
                    href={`/support/${t.id}`}
                    className="flex items-center justify-between gap-3 px-5 py-3 hover:bg-surface-muted"
                  >
                    <span className="min-w-0">
                      <span className="block truncate font-medium">{t.subject}</span>
                      <span className="text-sm text-muted-foreground">
                        {t.ticketNumber} · {dateTime(t.updatedAt)}
                      </span>
                    </span>
                    <Badge tone={TICKET_STATUS[t.status]?.tone ?? 'neutral'}>
                      {TICKET_STATUS[t.status]?.text ?? t.status}
                    </Badge>
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>
    </>
  );
}
