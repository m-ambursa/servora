'use client';

import { useState } from 'react';
import { PERMISSIONS as P } from '@servora/shared';
import { Alert, Badge, Button } from '@servora/ui';
import { ActionButton, reasonField } from '@/components/action';
import { Dialog } from '@/components/dialog';
import { PageHeader, Section, Status } from '@/components/page';
import { DataTable, Facts } from '@/components/table';
import { useCan } from '@/lib/auth';
import { type FloatReport, type Provider } from '@/lib/catalogue';
import { dateTime, koboToNairaInput, naira } from '@/lib/format';
import { useGet } from '@/lib/hooks';

const PROVIDERS = '/admin/catalogue/providers';

interface SyncSummary {
  provider: string;
  items: number;
  productsCreated: number;
  faceValueChanged: Array<{ code: string; fromKobo: string | null; toKobo: string | null }>;
  routesCreated: number;
  routesDeactivated: number;
  productsDeactivated: number;
  skipped: Array<{ code: string; reason: string }>;
}

function low(p: Provider): boolean {
  return (
    p.lastBalanceKobo !== null &&
    p.lowBalanceThresholdKobo !== null &&
    BigInt(p.lastBalanceKobo) < BigInt(p.lowBalanceThresholdKobo)
  );
}

function FloatDetail({ provider, onClose }: { provider: Provider | null; onClose: () => void }) {
  const q = useGet<FloatReport>(
    `/admin/providers/${provider?.id ?? ''}/float`,
    {},
    provider !== null,
  );
  return (
    <Dialog open={provider !== null} title={`${provider?.name ?? ''} float`} onClose={onClose}>
      {q.data ? (
        <div className="grid gap-4">
          <Facts
            items={[
              ['Balance reported by provider', naira(q.data.reportedBalanceKobo)],
              ['Checked', dateTime(q.data.balanceCheckedAt)],
              ['Balance in our ledger', naira(q.data.ledgerBalanceKobo)],
              ['Difference', q.data.differenceKobo === null ? '—' : naira(q.data.differenceKobo)],
              ['Low-float alert below', naira(q.data.lowBalanceThresholdKobo)],
            ]}
          />
          {q.data.differenceKobo && q.data.differenceKobo !== '0' ? (
            <Alert tone="warning">
              The provider’s balance and our ledger differ. Check for unrecorded top-ups or provider
              charges before recording anything; reconciliation lists unmatched transactions.
            </Alert>
          ) : null}
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">
          {q.error ? 'Could not load the float.' : 'Loading…'}
        </p>
      )}
    </Dialog>
  );
}

export default function ProvidersPage() {
  const can = useCan();
  const q = useGet<{ providers: Provider[] }>(PROVIDERS);
  const [float, setFloat] = useState<Provider | null>(null);
  const [sync, setSync] = useState<SyncSummary[] | null>(null);
  const manage = can(P.PROVIDERS_MANAGE);
  const inv = [[PROVIDERS], ['/admin/reports/overview']];
  return (
    <>
      <PageHeader
        title="Providers"
        description="Who fulfils airtime, data and bills, how much float we hold with each, and when we last checked."
        actions={
          <>
            <ActionButton
              label="Check balances now"
              description="Asks every active provider for its current balance. Low balances raise an alert."
              path="/admin/providers/balance-check"
              success={(r) => `Checked ${(r as { results: unknown[] }).results.length} providers.`}
              invalidate={inv}
            />
            {manage ? (
              <ActionButton
                label="Sync catalogues"
                description="Pulls product lists from each provider. New products are created switched off; changed face values and removed products are reported."
                path="/admin/providers/catalogue-sync"
                success="Catalogue sync finished."
                invalidate={[['/admin/catalogue/services'], [PROVIDERS]]}
                onDone={(r) => setSync((r as { results: SyncSummary[] }).results)}
              />
            ) : null}
            {manage ? (
              <ActionButton
                label="Add provider"
                description="The code must match an adapter configured on the server; the provider starts disabled. Needs your authentication code."
                path={PROVIDERS}
                fields={[
                  {
                    name: 'code',
                    label: 'Code',
                    type: 'text',
                    required: true,
                    hint: 'UPPER_SNAKE_CASE, e.g. VTPASS',
                  },
                  { name: 'name', label: 'Name', type: 'text', required: true, minLength: 2 },
                ]}
                success="Provider added (disabled)."
                invalidate={inv}
              />
            ) : null}
          </>
        }
      />
      {q.data?.providers.some((p) => p.status === 'ACTIVE' && low(p)) ? (
        <Alert tone="danger" className="mb-3">
          A provider’s float is below its alert threshold. Top it up before purchases start failing
          over or failing.
        </Alert>
      ) : null}
      <div className="grid gap-5">
        <DataTable
          caption="Providers"
          rows={q.data?.providers}
          loading={q.isLoading}
          error={q.error}
          rowKey={(p) => p.id}
          empty="No providers."
          columns={[
            {
              key: 'n',
              header: 'Provider',
              cell: (p) => (
                <span>
                  {p.name} <span className="font-mono text-xs text-muted-foreground">{p.code}</span>
                </span>
              ),
            },
            { key: 's', header: 'Status', cell: (p) => <Status value={p.status} /> },
            {
              key: 'b',
              header: 'Float',
              align: 'right',
              cell: (p) => (
                <span className={low(p) ? 'font-semibold text-danger' : undefined}>
                  {naira(p.lastBalanceKobo)} {low(p) ? <Badge tone="danger">Low</Badge> : null}
                </span>
              ),
            },
            {
              key: 't',
              header: 'Alert below',
              wide: true,
              align: 'right',
              cell: (p) => naira(p.lowBalanceThresholdKobo),
            },
            { key: 'c', header: 'Checked', wide: true, cell: (p) => dateTime(p.balanceCheckedAt) },
            {
              key: 'a',
              header: 'Actions',
              cell: (p) => (
                <div className="flex flex-wrap gap-2">
                  <Button size="sm" variant="secondary" onClick={() => setFloat(p)}>
                    Float
                  </Button>
                  {manage ? (
                    <>
                      <ActionButton
                        label={p.status === 'ACTIVE' ? 'Disable' : 'Enable'}
                        danger={p.status === 'ACTIVE'}
                        title={`${p.status === 'ACTIVE' ? 'Disable' : 'Enable'} ${p.name}`}
                        description={
                          p.status === 'ACTIVE'
                            ? 'New purchases stop using this provider and fail over to the next route. Orders already sent are still checked with it.'
                            : 'Purchases start using this provider’s routes. Needs your authentication code.'
                        }
                        path={`${PROVIDERS}/${p.id}/status`}
                        fields={[reasonField('Reason', 5)]}
                        body={(v) => ({
                          ...v,
                          status: p.status === 'ACTIVE' ? 'DISABLED' : 'ACTIVE',
                        })}
                        success="Provider updated."
                        invalidate={inv}
                      />
                      <ActionButton
                        label="Alert level"
                        title={`Low-float alert for ${p.name}`}
                        method="PATCH"
                        path={`/admin/providers/${p.id}/float-threshold`}
                        fields={[
                          {
                            name: 'lowBalanceThresholdKobo',
                            label: 'Alert when float is below (₦)',
                            type: 'naira',
                            hint: 'Leave empty for no alert.',
                            initial: koboToNairaInput(p.lowBalanceThresholdKobo),
                          },
                          reasonField('Reason', 5),
                        ]}
                        body={(v) => ({
                          reason: v.reason,
                          lowBalanceThresholdKobo: v.lowBalanceThresholdKobo ?? null,
                        })}
                        success="Alert level saved."
                        invalidate={inv}
                      />
                      <ActionButton
                        label="Record top-up"
                        title={`Record a top-up to ${p.name}`}
                        description="Record money we have sent to the provider. It is posted to the ledger only after a second staff member approves it. Needs your authentication code."
                        path={`/admin/providers/${p.id}/float-topups`}
                        idempotent
                        fields={[
                          {
                            name: 'amountKobo',
                            label: 'Amount sent (₦)',
                            type: 'naira',
                            required: true,
                          },
                          {
                            name: 'bankReference',
                            label: 'Bank transfer reference',
                            type: 'text',
                            required: true,
                            minLength: 3,
                          },
                          reasonField('Reason', 5),
                        ]}
                        success="Top-up sent for approval."
                        invalidate={[['/admin/approvals']]}
                      />
                    </>
                  ) : null}
                </div>
              ),
            },
          ]}
        />
      </div>
      {sync ? (
        <Section title="Last catalogue sync">
          <DataTable
            caption="Catalogue sync results"
            rows={sync}
            rowKey={(r) => r.provider}
            empty="No provider offers a catalogue."
            columns={[
              { key: 'p', header: 'Provider', cell: (r) => r.provider },
              { key: 'i', header: 'Items', align: 'right', cell: (r) => r.items },
              { key: 'c', header: 'New products', align: 'right', cell: (r) => r.productsCreated },
              { key: 'r', header: 'New routes', align: 'right', cell: (r) => r.routesCreated },
              {
                key: 'f',
                header: 'Price changes',
                align: 'right',
                cell: (r) => r.faceValueChanged.length,
              },
              {
                key: 'd',
                header: 'Removed',
                align: 'right',
                cell: (r) => r.productsDeactivated + r.routesDeactivated,
              },
              { key: 's', header: 'Skipped', align: 'right', cell: (r) => r.skipped.length },
            ]}
          />
        </Section>
      ) : null}
      <FloatDetail provider={float} onClose={() => setFloat(null)} />
    </>
  );
}
