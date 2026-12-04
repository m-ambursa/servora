'use client';

import Link from 'next/link';
import { use, useState } from 'react';
import { PERMISSIONS as P } from '@servora/shared';
import { Alert, Badge, Button, Skeleton } from '@servora/ui';
import { ActionButton, reasonField } from '@/components/action';
import { PageHeader, Section, Status } from '@/components/page';
import { DataTable, Facts } from '@/components/table';
import { errorMessage } from '@/lib/api';
import { useCan, useMe } from '@/lib/auth';
import { dateTime, humanize, naira } from '@/lib/format';
import { useGet } from '@/lib/hooks';
import {
  MOVE_LABEL,
  PARTNER_FOR,
  type Partner,
  STAFF_MOVES,
  type WorkView,
} from '@/lib/service-requests';

const TERMINAL = ['COMPLETED', 'REJECTED', 'CANCELLED'];

function show(v: unknown): string {
  if (v === null || v === undefined || v === '') return '—';
  if (Array.isArray(v)) return v.map(show).join(', ');
  if (typeof v === 'boolean') return v ? 'Yes' : 'No';
  if (typeof v === 'string' || typeof v === 'number') return String(v);
  return JSON.stringify(v);
}

function size(bytes: number | null): string {
  if (bytes === null) return '—';
  return bytes < 1024 * 1024
    ? `${(bytes / 1024).toFixed(0)} KB`
    : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export default function ServiceRequestPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const can = useCan();
  const me = useMe();
  const path = `/admin/service-requests/${id}`;
  const q = useGet<WorkView>(path);
  const [revealed, setRevealed] = useState<Record<string, unknown> | null>(null);
  const r = q.data;
  const partnerType = r ? PARTNER_FOR[r.type] : undefined;
  const partners = useGet<Partner[]>(
    '/admin/partners',
    { type: partnerType },
    Boolean(r && r.status === 'UNDER_REVIEW'),
  );

  if (q.error) return <Alert tone="danger">{errorMessage(q.error)}</Alert>;
  if (!r) return <Skeleton className="h-96" />;

  const manage = can(P.SERVICE_REQUESTS_MANAGE);
  const sensitiveAccess = can(P.DOCUMENTS_READ_SENSITIVE);
  const inv = [[path], ['/admin/service-requests']];
  const open = !TERMINAL.includes(r.status);
  const mine = r.assignedManagerId === me.data?.id;
  const active = r.assignments.find((a) => ['OFFERED', 'ACCEPTED'].includes(a.status));
  const moves = STAFF_MOVES[r.status] ?? [];
  const activePartners = (partners.data ?? []).filter((p) => p.status === 'ACTIVE');
  const sensitive = revealed ?? r.sensitive;

  return (
    <>
      <PageHeader
        back={{ href: '/service-requests', label: 'Business services' }}
        title={
          <span className="flex flex-wrap items-center gap-3">
            {r.requestNumber} <Status value={r.status} />
          </span>
        }
        description={`${r.title} · submitted ${dateTime(r.submittedAt)}`}
        actions={
          manage && open ? (
            <>
              {!mine ? (
                <ActionButton
                  label={r.assignedManagerId ? 'Take over' : 'Claim'}
                  variant="primary"
                  description={
                    r.assignedManagerId
                      ? 'Another manager owns this request. Taking it over makes you its manager.'
                      : 'You become this request’s manager. Submitted requests move to review.'
                  }
                  path={`${path}/claim`}
                  success="Request claimed."
                  invalidate={inv}
                />
              ) : null}
              {moves.map((to) => {
                const closing = to === 'REJECTED' || to === 'CANCELLED';
                return (
                  <ActionButton
                    key={to}
                    label={MOVE_LABEL[to] ?? humanize(to)}
                    danger={closing}
                    description={
                      closing && r.order
                        ? 'The customer is refunded what they paid unless you enter a smaller amount (for work already done).'
                        : to === 'AWAITING_CUSTOMER_INFO'
                          ? 'The customer is notified and can reply with information or documents.'
                          : undefined
                    }
                    path={`${path}/transition`}
                    fields={[
                      {
                        name: 'note',
                        label:
                          closing || to === 'AWAITING_CUSTOMER_INFO'
                            ? 'Message to the customer'
                            : 'Note (optional)',
                        type: 'textarea',
                        required: closing || to === 'AWAITING_CUSTOMER_INFO',
                        minLength: 2,
                        maxLength: 2000,
                      },
                      ...(closing && r.order
                        ? [
                            {
                              name: 'refundKobo',
                              label: 'Refund (₦, optional)',
                              type: 'naira' as const,
                              hint: `Paid: ${naira(r.order.totalKobo)}`,
                            },
                          ]
                        : []),
                    ]}
                    body={(v) => ({ to, ...v })}
                    success={`Moved to ${humanize(to).toLowerCase()}.`}
                    invalidate={inv}
                  />
                );
              })}
            </>
          ) : null
        }
      />
      <div className="grid gap-5">
        {r.status === 'UNDER_REVIEW' && !active && manage ? (
          <Alert tone="info" title="Ready to assign">
            Check the details and documents, then assign the request to an active{' '}
            {humanize(partnerType ?? '').toLowerCase()}.
          </Alert>
        ) : null}
        <Section title="Request">
          <Facts
            items={[
              ['Customer', r.customer.name || '—'],
              ['Phone', r.customer.phone ?? '—'],
              ['Email', r.customer.email ?? '—'],
              ['Channel', humanize(r.channel)],
              ['Manager', !r.assignedManagerId ? 'Unclaimed' : mine ? 'You' : 'Another manager'],
              [
                'Order',
                r.order ? (
                  <Link
                    key="o"
                    className="text-primary hover:underline"
                    href={`/orders/${r.order.id}`}
                  >
                    {r.order.orderNumber} · {naira(r.order.totalKobo)} · {humanize(r.order.status)}
                  </Link>
                ) : (
                  '—'
                ),
              ],
              ['Official reference', r.officialReference ?? '—'],
              ['Closure reason', r.closureReason ?? '—'],
              ['Terms version', r.disclaimerVersion ?? '—'],
              ['Completed', dateTime(r.completedAt)],
            ]}
          />
          {manage && open ? (
            <div className="flex flex-wrap gap-2">
              <ActionButton
                label={
                  r.officialReference ? 'Change official reference' : 'Record official reference'
                }
                path={`${path}/reference`}
                method="POST"
                fields={[
                  {
                    name: 'reference',
                    label: 'Reference from CAC, NIMC or the court',
                    type: 'text',
                    required: true,
                    minLength: 3,
                    maxLength: 64,
                  },
                ]}
                success="Reference saved."
                invalidate={inv}
              />
            </div>
          ) : null}
        </Section>

        <Section title="Form details">
          <Facts items={Object.entries(r.details ?? {}).map(([k, v]) => [humanize(k), show(v)])} />
        </Section>

        {Object.keys(r.sensitive).length ? (
          <Section title="Protected details">
            <Facts
              items={Object.entries(sensitive).map(([k, v]) => [
                humanize(k),
                <span key={k} className="font-mono">
                  {show(v)}
                </span>,
              ])}
            />
            {revealed ? (
              <div className="flex flex-wrap items-center gap-2">
                <Badge tone="warning">Shown in full — your access was logged</Badge>
                <Button size="sm" variant="secondary" onClick={() => setRevealed(null)}>
                  Hide
                </Button>
              </div>
            ) : sensitiveAccess ? (
              <ActionButton
                label="Show in full"
                description="Identity numbers are encrypted. Showing them needs your authentication code and a reason, and is recorded in the audit log."
                path={`${path}/sensitive`}
                fields={[reasonField('Why do you need to see this?', 5)]}
                success="Protected details shown."
                onDone={(res) =>
                  setRevealed((res as { sensitive: Record<string, unknown> }).sensitive)
                }
              />
            ) : null}
          </Section>
        ) : null}

        <Section title="Partner assignment">
          <DataTable
            caption="Assignments"
            rows={r.assignments}
            rowKey={(a) => a.id}
            empty="Not assigned yet."
            columns={[
              { key: 'p', header: 'Partner', cell: (a) => a.partner.name },
              { key: 't', header: 'Type', wide: true, cell: (a) => humanize(a.partner.type) },
              { key: 's', header: 'Status', cell: (a) => <Status value={a.status} /> },
              {
                key: 'f',
                header: 'Fee',
                align: 'right',
                cell: (a) => (a.feeKobo ? naira(a.feeKobo) : '—'),
              },
              { key: 'c', header: 'Assigned', wide: true, cell: (a) => dateTime(a.createdAt) },
              { key: 'r', header: 'Responded', wide: true, cell: (a) => dateTime(a.respondedAt) },
            ]}
          />
          {manage && open ? (
            <div className="flex flex-wrap gap-2">
              {r.status === 'UNDER_REVIEW' && !active ? (
                <ActionButton
                  label="Assign to partner"
                  variant="primary"
                  description="The partner sees the request (protected details stay masked) and can accept or decline."
                  path={`${path}/assign`}
                  disabled={!activePartners.length}
                  fields={[
                    {
                      name: 'partnerId',
                      label: 'Partner',
                      type: 'select',
                      required: true,
                      options: activePartners.map((p) => ({
                        value: p.id,
                        label: `${p.name}${p.licenceNumber ? ` (${p.licenceNumber})` : ''}`,
                      })),
                    },
                    { name: 'feeKobo', label: 'Partner fee (₦, optional)', type: 'naira' },
                    {
                      name: 'notes',
                      label: 'Notes for the partner (optional)',
                      type: 'textarea',
                      maxLength: 1000,
                    },
                  ]}
                  success="Request assigned."
                  invalidate={inv}
                />
              ) : null}
              {active ? (
                <ActionButton
                  label="Withdraw assignment"
                  danger
                  description={`${active.partner.name} loses access and the request returns to review.`}
                  path={`${path}/assignment/revoke`}
                  fields={[reasonField('Reason', 5)]}
                  success="Assignment withdrawn."
                  invalidate={inv}
                />
              ) : null}
              {r.status === 'UNDER_REVIEW' && !active && partners.data && !activePartners.length ? (
                <p className="text-sm text-muted-foreground">
                  No active {humanize(partnerType ?? '').toLowerCase()} on file.{' '}
                  <Link className="text-primary hover:underline" href="/partners">
                    Add a partner
                  </Link>
                </p>
              ) : null}
            </div>
          ) : null}
        </Section>

        <Section title="Documents">
          <DataTable
            caption="Documents"
            rows={r.documents}
            rowKey={(d) => d.id}
            empty="No documents."
            columns={[
              { key: 'c', header: 'Document', cell: (d) => humanize(d.category) },
              { key: 'f', header: 'File', wide: true, cell: (d) => d.filename },
              {
                key: 'z',
                header: 'Size',
                wide: true,
                align: 'right',
                cell: (d) => size(d.sizeBytes),
              },
              { key: 's', header: 'State', cell: (d) => <Status value={d.state} /> },
              {
                key: 'a',
                header: 'Download',
                cell: (d) =>
                  sensitiveAccess && d.state === 'READY' ? (
                    <ActionButton
                      label="Download"
                      method="GET"
                      title={`Download ${d.filename}`}
                      description="Each download link works for a few minutes and is recorded in the audit log with your reason."
                      path={`${path}/documents/${d.id}/download`}
                      fields={[reasonField('Why do you need this file?', 5)]}
                      success="Download link ready."
                      onDone={(res) =>
                        window.open((res as { url: string }).url, '_blank', 'noopener,noreferrer')
                      }
                    />
                  ) : (
                    (d.rejectionReason ?? '—')
                  ),
              },
            ]}
          />
        </Section>

        <Section title="Timeline">
          {manage ? (
            <div>
              <ActionButton
                label="Add note"
                path={`${path}/notes`}
                fields={[
                  {
                    name: 'note',
                    label: 'Note',
                    type: 'textarea',
                    required: true,
                    minLength: 2,
                    maxLength: 2000,
                  },
                  {
                    name: 'visibleToCustomer',
                    label: 'Show this note to the customer',
                    type: 'checkbox',
                  },
                ]}
                success="Note added."
                invalidate={inv}
              />
            </div>
          ) : null}
          <ol className="grid gap-3">
            {r.timeline.map((e, i) => (
              <li key={`${e.at}-${i}`} className="rounded-card border border-border p-3 text-sm">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium">{humanize(e.kind)}</span>
                  {e.status ? <Status value={e.status} /> : null}
                  {e.visibleToCustomer ? (
                    <Badge tone="info">Customer can see</Badge>
                  ) : (
                    <Badge>Internal</Badge>
                  )}
                  <span className="ml-auto text-muted-foreground">{dateTime(e.at)}</span>
                </div>
                {e.note ? <p className="mt-2 whitespace-pre-wrap">{e.note}</p> : null}
              </li>
            ))}
          </ol>
        </Section>
      </div>
    </>
  );
}
