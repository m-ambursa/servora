'use client';

import { useState } from 'react';
import { PERMISSIONS as P } from '@servora/shared';
import { Alert } from '@servora/ui';
import { ActionButton, type ActionField } from '@/components/action';
import { FilterSelect, PageHeader, Status, Toolbar } from '@/components/page';
import { DataTable } from '@/components/table';
import { TemporaryPassword } from '@/components/temporary-password';
import { useCan } from '@/lib/auth';
import { day, humanize } from '@/lib/format';
import { useGet } from '@/lib/hooks';
import { PARTNER_TYPES, type Partner } from '@/lib/service-requests';

const DATE = /^\d{4}-\d{2}-\d{2}$/;

function details(p?: Partner): ActionField[] {
  return [
    {
      name: 'name',
      label: 'Name',
      type: 'text',
      required: true,
      minLength: 2,
      maxLength: 200,
      initial: p?.name,
    },
    {
      name: 'licenceNumber',
      label: 'Licence or accreditation number',
      type: 'text',
      maxLength: 64,
      initial: p?.licenceNumber ?? undefined,
    },
    {
      name: 'licenceExpiresAt',
      label: 'Licence expires',
      type: 'text',
      hint: 'YYYY-MM-DD. Work is not assigned once it has expired.',
      initial: p?.licenceExpiresAt?.slice(0, 10),
    },
    { name: 'email', label: 'Email', type: 'text', maxLength: 254, initial: p?.email ?? undefined },
    { name: 'phone', label: 'Phone', type: 'text', maxLength: 16, initial: p?.phone ?? undefined },
  ];
}

/** Sends the licence date as an ISO date; the API checks the rest. */
function partnerBody(v: Record<string, string | boolean>) {
  const out: Record<string, unknown> = { ...v };
  if (typeof v.licenceExpiresAt === 'string' && DATE.test(v.licenceExpiresAt))
    out.licenceExpiresAt = `${v.licenceExpiresAt}T00:00:00+01:00`;
  return out;
}

function expired(p: Partner): boolean {
  return p.licenceExpiresAt !== null && new Date(p.licenceExpiresAt) < new Date();
}

export default function PartnersPage() {
  const can = useCan();
  const [type, setType] = useState('');
  const [created, setCreated] = useState<{ email: string; password: string } | null>(null);
  const q = useGet<Partner[]>('/admin/partners', { type: type || undefined });
  const manage = can(P.PARTNERS_MANAGE);
  const inv = [['/admin/partners']];
  return (
    <>
      <PageHeader
        title="Partners"
        description="Accredited CAC agents, NIMC front-end partners and legal practitioners who do the regulated work. Keep licences on file and current."
        actions={
          manage ? (
            <ActionButton
              label="Add partner"
              variant="primary"
              path="/admin/partners"
              fields={[
                {
                  name: 'type',
                  label: 'Type',
                  type: 'select',
                  required: true,
                  options: PARTNER_TYPES.map((t) => ({ value: t, label: humanize(t) })),
                },
                ...details(),
              ]}
              body={partnerBody}
              success="Partner added."
              invalidate={inv}
            />
          ) : null
        }
      />
      <Toolbar>
        <FilterSelect label="Type" value={type} onChange={setType} options={PARTNER_TYPES} />
      </Toolbar>
      {q.data?.some((p) => p.status === 'ACTIVE' && expired(p)) ? (
        <Alert tone="warning" className="mb-3">
          Some active partners have an expired licence. They cannot receive new work until the
          licence is renewed.
        </Alert>
      ) : null}
      <DataTable
        caption="Partners"
        rows={q.data}
        loading={q.isLoading}
        error={q.error}
        rowKey={(p) => p.id}
        empty="No partners yet."
        columns={[
          { key: 'n', header: 'Name', cell: (p) => p.name },
          { key: 't', header: 'Type', cell: (p) => humanize(p.type) },
          { key: 'l', header: 'Licence', wide: true, cell: (p) => p.licenceNumber ?? '—' },
          {
            key: 'e',
            header: 'Expires',
            cell: (p) =>
              p.licenceExpiresAt ? (
                <span className={expired(p) ? 'font-semibold text-danger' : undefined}>
                  {day(p.licenceExpiresAt)}
                </span>
              ) : (
                '—'
              ),
          },
          { key: 's', header: 'Status', cell: (p) => <Status value={p.status} /> },
          {
            key: 'pa',
            header: 'Portal',
            wide: true,
            cell: (p) => (p.hasPortalAccount ? 'Yes' : 'No'),
          },
          {
            key: 'a',
            header: 'Actions',
            cell: (p) =>
              manage ? (
                <div className="flex flex-wrap gap-2">
                  <ActionButton
                    label="Edit"
                    title={`Edit ${p.name}`}
                    method="PATCH"
                    path={`/admin/partners/${p.id}`}
                    fields={details(p)}
                    body={partnerBody}
                    success="Partner updated."
                    invalidate={inv}
                  />
                  {p.status === 'ACTIVE' ? (
                    <ActionButton
                      label="Suspend"
                      danger
                      description="The partner can no longer be assigned work or use the portal. Work already assigned is not withdrawn automatically."
                      method="PATCH"
                      path={`/admin/partners/${p.id}`}
                      body={() => ({ status: 'SUSPENDED' })}
                      success="Partner suspended."
                      invalidate={inv}
                    />
                  ) : (
                    <ActionButton
                      label="Reactivate"
                      method="PATCH"
                      path={`/admin/partners/${p.id}`}
                      body={() => ({ status: 'ACTIVE' })}
                      success="Partner reactivated."
                      invalidate={inv}
                    />
                  )}
                  {!p.hasPortalAccount ? (
                    <ActionButton
                      label="Create portal login"
                      description="Creates a partner portal account with a temporary password. Needs your authentication code."
                      path={`/admin/partners/${p.id}/portal-account`}
                      fields={[
                        {
                          name: 'email',
                          label: 'Email',
                          type: 'text',
                          required: true,
                          initial: p.email ?? undefined,
                        },
                        { name: 'firstName', label: 'First name', type: 'text', required: true },
                        { name: 'lastName', label: 'Last name', type: 'text', required: true },
                      ]}
                      success="Portal login created."
                      invalidate={inv}
                      onDone={(res) => {
                        const r = res as { email: string; temporaryPassword: string };
                        setCreated({ email: r.email, password: r.temporaryPassword });
                      }}
                    />
                  ) : null}
                </div>
              ) : null,
          },
        ]}
      />
      <TemporaryPassword
        title="Partner portal login created"
        value={created}
        onClose={() => setCreated(null)}
      />
    </>
  );
}
