'use client';

import { Suspense, useState } from 'react';
import { PERMISSIONS as P, STAFF_ROLES } from '@servora/shared';
import { Alert } from '@servora/ui';
import { ActionButton } from '@/components/action';
import { TemporaryPassword } from '@/components/temporary-password';
import { FilterSelect, FilterText, PageHeader, Section, Status, Toolbar } from '@/components/page';
import { DataTable, Pager } from '@/components/table';
import { useCan } from '@/lib/auth';
import { dateTime, humanize } from '@/lib/format';
import { useGet, useList } from '@/lib/hooks';
import { type AdminUser, fullName } from '@/lib/people';
import { useFilters } from '@/lib/use-filters';

interface Role {
  code: string;
  name: string;
  description: string | null;
  isStaff: boolean;
  userCount: number;
  permissions: string[];
}

function Staff() {
  const can = useCan();
  const { values, set, page } = useFilters(['search', 'role', 'status'] as const);
  const q = useList<AdminUser>('/admin/users', {
    page,
    staff: 'true',
    search: values.search,
    role: values.role,
    status: values.status,
  });
  const roles = useGet<Role[]>('/admin/roles');
  const [created, setCreated] = useState<{ email: string; password: string } | null>(null);
  return (
    <>
      <PageHeader
        title="Staff and roles"
        description="Staff accounts always use two-step verification. Open a person to change their roles or suspend them."
        actions={
          can(P.STAFF_MANAGE) ? (
            <ActionButton
              label="Add staff member"
              variant="primary"
              size="md"
              path="/admin/staff"
              fields={[
                {
                  name: 'firstName',
                  label: 'First name',
                  type: 'text',
                  required: true,
                  maxLength: 80,
                },
                {
                  name: 'lastName',
                  label: 'Last name',
                  type: 'text',
                  required: true,
                  maxLength: 80,
                },
                {
                  name: 'email',
                  label: 'Work email',
                  type: 'text',
                  required: true,
                  maxLength: 254,
                },
                { name: 'phone', label: 'Phone', type: 'text', maxLength: 20 },
                {
                  name: 'role',
                  label: 'Role',
                  type: 'select',
                  required: true,
                  options: STAFF_ROLES,
                },
              ]}
              body={(v) => ({
                firstName: v.firstName,
                lastName: v.lastName,
                email: v.email,
                roles: [v.role],
                ...(v.phone ? { phone: v.phone } : {}),
              })}
              success="Staff account created."
              invalidate={[['/admin/users'], ['/admin/roles']]}
              onDone={(r) => {
                const res = r as { user: { email: string }; temporaryPassword: string };
                setCreated({ email: res.user.email, password: res.temporaryPassword });
              }}
            />
          ) : null
        }
      />
      <Toolbar>
        <FilterText
          label="Search"
          value={values.search}
          onChange={(v) => set({ search: v })}
          placeholder="Name or email"
        />
        <FilterSelect
          label="Role"
          value={values.role}
          onChange={(v) => set({ role: v })}
          options={STAFF_ROLES}
        />
        <FilterSelect
          label="Status"
          value={values.status}
          onChange={(v) => set({ status: v })}
          options={['ACTIVE', 'SUSPENDED']}
        />
      </Toolbar>
      <div className="grid gap-5">
        <div className="grid gap-3">
          <DataTable
            caption="Staff"
            rows={q.data?.data}
            loading={q.isLoading}
            error={q.error}
            rowKey={(u) => u.id}
            rowHref={(u) => `/customers/${u.id}`}
            empty="No staff match these filters."
            columns={[
              { key: 'n', header: 'Name', cell: (u) => fullName(u) },
              { key: 'e', header: 'Email', cell: (u) => u.email ?? '—' },
              {
                key: 'r',
                header: 'Roles',
                cell: (u) =>
                  u.roles
                    .filter((r) => r !== 'CUSTOMER')
                    .map(humanize)
                    .join(', '),
              },
              {
                key: 'm',
                header: '2-step',
                wide: true,
                cell: (u) => (u.mfaEnabled ? 'On' : 'Not set up'),
              },
              { key: 's', header: 'Status', cell: (u) => <Status value={u.status} /> },
              {
                key: 'l',
                header: 'Last sign-in',
                wide: true,
                cell: (u) => dateTime(u.lastLoginAt),
              },
            ]}
          />
          {q.data ? (
            <Pager
              page={page}
              totalPages={q.data.totalPages}
              total={q.data.total}
              onPage={(n) => set({ page: String(n) })}
            />
          ) : null}
        </div>
        <Section title="What each role can do">
          {roles.error ? <Alert tone="danger">Roles could not be loaded.</Alert> : null}
          <ul className="grid gap-3 md:grid-cols-2">
            {(roles.data ?? [])
              .filter((r) => r.isStaff)
              .map((r) => (
                <li key={r.code} className="rounded-card border border-border p-3">
                  <p className="font-semibold">
                    {humanize(r.code)}{' '}
                    <span className="text-sm font-normal text-muted-foreground">
                      · {r.userCount} people
                    </span>
                  </p>
                  {r.description ? (
                    <p className="text-sm text-muted-foreground">{r.description}</p>
                  ) : null}
                  <p className="mt-2 text-xs leading-relaxed">{r.permissions.join(' · ')}</p>
                </li>
              ))}
          </ul>
        </Section>
      </div>
      <TemporaryPassword
        title="Staff account created"
        value={created}
        onClose={() => setCreated(null)}
      />
    </>
  );
}

export default function StaffPage() {
  return (
    <Suspense>
      <Staff />
    </Suspense>
  );
}
