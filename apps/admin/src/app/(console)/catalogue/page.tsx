'use client';

import { AGENT_TIERS, PERMISSIONS as P } from '@servora/shared';
import { Alert, Badge, Skeleton } from '@servora/ui';
import { ActionButton, reasonField } from '@/components/action';
import { PageHeader, Section } from '@/components/page';
import { DataTable } from '@/components/table';
import { errorMessage } from '@/lib/api';
import { useCan } from '@/lib/auth';
import { type Service } from '@/lib/catalogue';
import { humanize, naira } from '@/lib/format';
import { useGet } from '@/lib/hooks';

const SERVICES = '/admin/catalogue/services';

function amount(p: Service['products'][number]): string {
  if (p.faceValueKobo) return naira(p.faceValueKobo);
  if (p.minAmountKobo && p.maxAmountKobo)
    return `${naira(p.minAmountKobo)} – ${naira(p.maxAmountKobo)}`;
  return '—';
}

export default function CataloguePage() {
  const can = useCan();
  const q = useGet<{ services: Service[] }>(SERVICES);
  const manage = can(P.SERVICES_MANAGE);
  const pricing = can(P.PRICING_MANAGE);
  const inv = [[SERVICES]];
  if (q.error) return <Alert tone="danger">{errorMessage(q.error)}</Alert>;
  return (
    <>
      <PageHeader
        title="Catalogue and pricing"
        description="Services, products and the provider routes that fulfil them. Price changes take effect only after a second staff member approves them."
      />
      {!q.data ? (
        <Skeleton className="h-96" />
      ) : (
        <div className="grid gap-5">
          {q.data.services.map((s) => (
            <Section
              key={s.id}
              title={
                <span className="flex flex-wrap items-center gap-2">
                  {s.name}
                  <Badge tone={s.isActive ? 'success' : 'neutral'}>
                    {s.isActive ? 'On sale' : 'Off'}
                  </Badge>
                  <span className="text-xs font-normal text-muted-foreground">
                    {s.code} · {humanize(s.category)}
                  </span>
                </span>
              }
              actions={
                <>
                  {manage ? (
                    <ActionButton
                      label={s.isActive ? 'Take off sale' : 'Put on sale'}
                      danger={s.isActive}
                      description={
                        s.isActive
                          ? 'Customers can no longer buy any product of this service. Orders in progress are not affected.'
                          : undefined
                      }
                      method="PATCH"
                      path={`/admin/catalogue/services/${s.id}`}
                      body={() => ({ isActive: !s.isActive })}
                      success="Service updated."
                      invalidate={inv}
                    />
                  ) : null}
                  {manage && s.kind !== 'ASSISTED' ? (
                    <ActionButton
                      label="Add product"
                      path="/admin/catalogue/products"
                      title={`Add a ${s.name} product`}
                      fields={[
                        {
                          name: 'code',
                          label: 'Code',
                          type: 'text',
                          required: true,
                          hint: 'Capitals, digits, _ and -, e.g. MTN-1GB-30D',
                        },
                        { name: 'name', label: 'Name', type: 'text', required: true, minLength: 2 },
                        { name: 'networkOrBiller', label: 'Network or biller', type: 'text' },
                        {
                          name: 'faceValueKobo',
                          label: 'Fixed price (₦)',
                          type: 'naira',
                          hint: 'For fixed products such as data bundles.',
                        },
                        {
                          name: 'minAmountKobo',
                          label: 'Minimum amount (₦)',
                          type: 'naira',
                          hint: 'For variable products such as airtime.',
                        },
                        { name: 'maxAmountKobo', label: 'Maximum amount (₦)', type: 'naira' },
                      ]}
                      body={(v) => ({ ...v, serviceId: s.id })}
                      success="Product added. Add a provider route and a price before putting it on sale."
                      invalidate={inv}
                    />
                  ) : null}
                  {pricing && s.products.length ? (
                    <ActionButton
                      label="Bulk pricing"
                      title={`Bulk pricing for ${s.name}`}
                      description="Sets a discount or markup on the face value of many products at once. A second staff member must approve it."
                      path="/admin/catalogue/pricing/bulk"
                      fields={[
                        {
                          name: 'audience',
                          label: 'Who pays this price',
                          type: 'select',
                          required: true,
                          options: ['CUSTOMER', 'AGENT'],
                          initial: 'CUSTOMER',
                        },
                        {
                          name: 'agentTier',
                          label: 'Agent tier (agent prices only)',
                          type: 'select',
                          options: AGENT_TIERS,
                        },
                        {
                          name: 'mode',
                          label: 'Mode',
                          type: 'select',
                          required: true,
                          options: ['DISCOUNT_BPS', 'MARKUP_BPS'],
                          initial: 'DISCOUNT_BPS',
                        },
                        {
                          name: 'bps',
                          label: 'Basis points',
                          type: 'number',
                          required: true,
                          min: 0,
                          max: 5000,
                          hint: '100 = 1%',
                        },
                        { name: 'feeKobo', label: 'Service fee (₦)', type: 'naira', initial: '0' },
                        {
                          name: 'networkOrBiller',
                          label: 'Only this network or biller (optional)',
                          type: 'text',
                        },
                        {
                          name: 'onlyUnpriced',
                          label: 'Only products without a price for this audience',
                          type: 'checkbox',
                        },
                        reasonField('Reason for the approver', 5),
                      ]}
                      body={(v) => ({ ...v, serviceId: s.id, bps: Number(v.bps) })}
                      success={(r) =>
                        `Sent for approval (${(r as { matchingProducts: number }).matchingProducts} products).`
                      }
                      invalidate={[['/admin/approvals']]}
                    />
                  ) : null}
                </>
              }
            >
              <DataTable
                caption={`${s.name} products`}
                rows={s.products}
                rowKey={(p) => p.id}
                rowHref={(p) => `/catalogue/${p.id}`}
                empty={s.kind === 'ASSISTED' ? 'Priced per request type.' : 'No products yet.'}
                columns={[
                  { key: 'n', header: 'Product', cell: (p) => p.name },
                  {
                    key: 'c',
                    header: 'Code',
                    wide: true,
                    cell: (p) => <span className="font-mono text-xs">{p.code}</span>,
                  },
                  {
                    key: 'nb',
                    header: 'Network',
                    wide: true,
                    cell: (p) => p.networkOrBiller ?? '—',
                  },
                  { key: 'a', header: 'Amount', align: 'right', cell: amount },
                  {
                    key: 'r',
                    header: 'Routes',
                    cell: (p) => {
                      const live = p.routes.filter((r) => r.isActive).length;
                      return live ? `${live} active` : <Badge tone="warning">None</Badge>;
                    },
                  },
                  {
                    key: 's',
                    header: 'Status',
                    cell: (p) => (
                      <Badge tone={p.isActive ? 'success' : 'neutral'}>
                        {p.isActive ? 'On sale' : 'Off'}
                      </Badge>
                    ),
                  },
                ]}
              />
            </Section>
          ))}
        </div>
      )}
    </>
  );
}
