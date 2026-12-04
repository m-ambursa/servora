'use client';

import { PERMISSIONS as P } from '@servora/shared';
import { ActionButton, reasonField } from '@/components/action';
import { PageHeader } from '@/components/page';
import { DataTable } from '@/components/table';
import { useCan } from '@/lib/auth';
import { dateTime } from '@/lib/format';
import { useGet } from '@/lib/hooks';

interface Setting {
  key: string;
  value: unknown;
  description: string | null;
  version: number;
  updatedAt: string;
}

const SETTINGS = '/admin/settings';

function text(v: unknown): string {
  return typeof v === 'string' ? v : JSON.stringify(v);
}

/** Parses what was typed as JSON when it is JSON (numbers, booleans, objects), else keeps the text. */
function parse(s: string): unknown {
  try {
    return JSON.parse(s) as unknown;
  } catch {
    return s;
  }
}

export default function SettingsPage() {
  const can = useCan();
  const q = useGet<{ settings: Setting[] }>(SETTINGS);
  const manage = can(P.SETTINGS_MANAGE);
  return (
    <>
      <PageHeader
        title="Settings"
        description="Business rules the platform reads at run time. Each change is validated, versioned and recorded in the audit log, and needs your authentication code."
      />
      <DataTable
        caption="Settings"
        rows={q.data?.settings}
        loading={q.isLoading}
        error={q.error}
        rowKey={(s) => s.key}
        empty="No settings stored yet: built-in defaults apply."
        columns={[
          {
            key: 'k',
            header: 'Setting',
            cell: (s) => (
              <div>
                <div className="font-mono text-xs font-semibold">{s.key}</div>
                {s.description ? (
                  <div className="text-xs text-muted-foreground">{s.description}</div>
                ) : null}
              </div>
            ),
          },
          {
            key: 'v',
            header: 'Value',
            cell: (s) => <span className="font-mono text-xs break-all">{text(s.value)}</span>,
          },
          { key: 'ver', header: 'Version', wide: true, align: 'right', cell: (s) => s.version },
          { key: 'u', header: 'Updated', wide: true, cell: (s) => dateTime(s.updatedAt) },
          {
            key: 'e',
            header: 'Change',
            cell: (s) =>
              manage && s.value !== '[REDACTED]' ? (
                <ActionButton
                  label="Change"
                  title={`Change ${s.key}`}
                  description="Numbers and true/false are stored as such; lists and objects are entered as JSON. Amounts are in kobo."
                  method="PUT"
                  path={`${SETTINGS}/${encodeURIComponent(s.key)}`}
                  fields={[
                    {
                      name: 'value',
                      label: 'New value',
                      type: 'textarea',
                      required: true,
                      initial: text(s.value),
                    },
                    reasonField('Reason', 5),
                  ]}
                  body={(v) => ({ value: parse(String(v.value)), reason: v.reason })}
                  success="Setting saved."
                  invalidate={[[SETTINGS]]}
                />
              ) : null,
          },
        ]}
      />
    </>
  );
}
