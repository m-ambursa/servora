'use client';

import { use } from 'react';
import { AGENT_TIERS, PERMISSIONS as P } from '@servora/shared';
import { Alert, Badge, Skeleton } from '@servora/ui';
import { ActionButton, reasonField } from '@/components/action';
import { PageHeader, Section } from '@/components/page';
import { DataTable, Facts } from '@/components/table';
import { errorMessage } from '@/lib/api';
import { useCan } from '@/lib/auth';
import { bpsText, type PricingRow, type Provider, type Service } from '@/lib/catalogue';
import { dateTime, humanize, koboToNairaInput, naira } from '@/lib/format';
import { useGet } from '@/lib/hooks';

const SERVICES = '/admin/catalogue/services';

function priceText(r: PricingRow): string {
  if (r.mode === 'FIXED') return naira(r.priceKobo);
  return `${r.mode === 'DISCOUNT_BPS' ? '−' : '+'}${bpsText(r.bps)} of face value`;
}

export default function ProductPage({ params }: { params: Promise<{ productId: string }> }) {
  const { productId } = use(params);
  const can = useCan();
  const services = useGet<{ services: Service[] }>(SERVICES);
  const pricingPath = `/admin/catalogue/products/${productId}/pricing`;
  const pricing = useGet<{ pricing: PricingRow[] }>(pricingPath);
  const providers = useGet<{ providers: Provider[] }>(
    '/admin/catalogue/providers',
    {},
    can(P.PROVIDERS_READ),
  );

  if (services.error) return <Alert tone="danger">{errorMessage(services.error)}</Alert>;
  if (!services.data) return <Skeleton className="h-96" />;
  const service = services.data.services.find((s) => s.products.some((p) => p.id === productId));
  const product = service?.products.find((p) => p.id === productId);
  if (!service || !product) return <Alert tone="danger">Product not found.</Alert>;

  const manage = can(P.SERVICES_MANAGE);
  const routesManage = can(P.PROVIDERS_MANAGE);
  const priceManage = can(P.PRICING_MANAGE);
  const fixed = product.faceValueKobo !== null;
  const now = Date.now();
  const current = (pricing.data?.pricing ?? []).filter(
    (r) =>
      new Date(r.effectiveFrom).getTime() <= now &&
      (!r.effectiveTo || new Date(r.effectiveTo).getTime() > now),
  );
  const routeFields = (r?: (typeof product.routes)[number]) => [
    {
      name: 'providerProductCode',
      label: 'Provider’s product code',
      type: 'text' as const,
      required: true,
      initial: r?.providerProductCode,
    },
    {
      name: 'costKobo',
      label: 'Our cost (₦)',
      type: 'naira' as const,
      hint: 'Fill in either the cost or the cost in basis points.',
      initial: koboToNairaInput(r?.costKobo),
    },
    {
      name: 'costBps',
      label: 'Cost in basis points of the amount',
      type: 'number' as const,
      min: 0,
      max: 10000,
      hint: 'e.g. 9700 = 97% of face value',
      initial: r?.costBps?.toString(),
    },
    {
      name: 'priority',
      label: 'Priority (lower is tried first)',
      type: 'number' as const,
      min: 1,
      max: 1000,
      initial: String(r?.priority ?? 100),
    },
    {
      name: 'isActive',
      label: 'Route is active',
      type: 'select' as const,
      options: [
        { value: 'true', label: 'Active' },
        { value: 'false', label: 'Inactive' },
      ],
      initial: r?.isActive === false ? 'false' : 'true',
    },
  ];
  const routeBody = (v: Record<string, string | boolean>) => ({
    providerProductCode: v.providerProductCode,
    ...(v.costKobo ? { costKobo: v.costKobo } : {}),
    ...(v.costBps ? { costBps: Number(v.costBps) } : {}),
    ...(v.priority ? { priority: Number(v.priority) } : {}),
    isActive: v.isActive !== 'false',
  });
  const unrouted = (providers.data?.providers ?? []).filter(
    (pr) => !product.routes.some((r) => r.providerId === pr.id),
  );
  const inv = [[SERVICES]];

  return (
    <>
      <PageHeader
        back={{ href: '/catalogue', label: 'Catalogue and pricing' }}
        title={
          <span className="flex flex-wrap items-center gap-3">
            {product.name}
            <Badge tone={product.isActive ? 'success' : 'neutral'}>
              {product.isActive ? 'On sale' : 'Off'}
            </Badge>
          </span>
        }
        description={`${service.name} · ${product.code}`}
        actions={
          manage ? (
            <>
              <ActionButton
                label={product.isActive ? 'Take off sale' : 'Put on sale'}
                danger={product.isActive}
                method="PATCH"
                path={`/admin/catalogue/products/${product.id}`}
                body={() => ({ isActive: !product.isActive })}
                success="Product updated."
                invalidate={inv}
              />
              <ActionButton
                label="Edit"
                method="PATCH"
                path={`/admin/catalogue/products/${product.id}`}
                fields={[
                  {
                    name: 'name',
                    label: 'Name',
                    type: 'text',
                    required: true,
                    minLength: 2,
                    initial: product.name,
                  },
                  ...(fixed
                    ? []
                    : [
                        {
                          name: 'minAmountKobo',
                          label: 'Minimum amount (₦)',
                          type: 'naira' as const,
                          initial: koboToNairaInput(product.minAmountKobo),
                        },
                        {
                          name: 'maxAmountKobo',
                          label: 'Maximum amount (₦)',
                          type: 'naira' as const,
                          initial: koboToNairaInput(product.maxAmountKobo),
                        },
                      ]),
                ]}
                success="Product updated."
                invalidate={inv}
              />
            </>
          ) : null
        }
      />
      <div className="grid gap-5">
        <Section title="Product">
          <Facts
            items={[
              ['Network or biller', product.networkOrBiller ?? '—'],
              ['Face value', fixed ? naira(product.faceValueKobo) : 'Customer chooses the amount'],
              [
                'Amount range',
                fixed ? '—' : `${naira(product.minAmountKobo)} – ${naira(product.maxAmountKobo)}`,
              ],
            ]}
          />
        </Section>

        <Section
          title="Prices"
          actions={
            priceManage ? (
              <ActionButton
                label="Propose a price"
                variant="primary"
                description="The new price applies to new orders only, once a second staff member approves it. Orders already placed keep their price."
                path={pricingPath}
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
                    label: 'Agent tier (agent prices only; blank = all tiers)',
                    type: 'select',
                    options: AGENT_TIERS,
                  },
                  {
                    name: 'mode',
                    label: 'Mode',
                    type: 'select',
                    required: true,
                    options: fixed
                      ? ['FIXED', 'DISCOUNT_BPS', 'MARKUP_BPS']
                      : ['DISCOUNT_BPS', 'MARKUP_BPS'],
                    initial: fixed ? 'FIXED' : 'DISCOUNT_BPS',
                  },
                  { name: 'priceKobo', label: 'Price (₦, FIXED only)', type: 'naira' },
                  {
                    name: 'bps',
                    label: 'Basis points (discount or markup only)',
                    type: 'number',
                    min: 0,
                    max: 5000,
                    hint: '100 = 1%',
                  },
                  { name: 'feeKobo', label: 'Service fee (₦)', type: 'naira', initial: '0' },
                  reasonField('Reason for the approver', 5),
                ]}
                body={(v) => {
                  const { bps, priceKobo, ...rest } = v;
                  return v.mode === 'FIXED'
                    ? { ...rest, priceKobo }
                    : { ...rest, bps: Number(bps) };
                }}
                success="Price sent for approval."
                invalidate={[['/admin/approvals']]}
              />
            ) : null
          }
        >
          <DataTable
            caption="Price history"
            rows={pricing.data?.pricing}
            loading={pricing.isLoading}
            error={pricing.error}
            rowKey={(r) => r.id}
            empty="No price yet: this product cannot be sold."
            columns={[
              {
                key: 'a',
                header: 'Audience',
                cell: (r) =>
                  r.audience === 'AGENT'
                    ? `Agent${r.agentTier ? ` · ${humanize(r.agentTier)}` : ''}`
                    : 'Customer',
              },
              { key: 'p', header: 'Price', cell: priceText },
              { key: 'f', header: 'Fee', align: 'right', cell: (r) => naira(r.feeKobo) },
              { key: 'from', header: 'From', wide: true, cell: (r) => dateTime(r.effectiveFrom) },
              {
                key: 'to',
                header: 'To',
                wide: true,
                cell: (r) => (r.effectiveTo ? dateTime(r.effectiveTo) : '—'),
              },
              {
                key: 's',
                header: 'Status',
                cell: (r) =>
                  current.includes(r) ? <Badge tone="success">Current</Badge> : <Badge>Past</Badge>,
              },
            ]}
          />
        </Section>

        <Section
          title="Provider routes"
          actions={
            routesManage && unrouted.length ? (
              <ActionButton
                label="Add route"
                title="Add a provider route"
                fields={[
                  {
                    name: 'providerId',
                    label: 'Provider',
                    type: 'select',
                    required: true,
                    options: unrouted.map((pr) => ({
                      value: pr.id,
                      label: `${pr.name} (${pr.code})`,
                    })),
                  },
                  ...routeFields(),
                ]}
                method="PUT"
                path={(v) =>
                  `/admin/catalogue/products/${product.id}/routes/${String(v.providerId)}`
                }
                body={routeBody}
                success="Route added."
                invalidate={inv}
              />
            ) : null
          }
        >
          <DataTable
            caption="Routes"
            rows={product.routes}
            rowKey={(r) => r.providerId}
            empty="No routes: orders for this product cannot be fulfilled."
            columns={[
              { key: 'p', header: 'Provider', cell: (r) => r.provider },
              {
                key: 'c',
                header: 'Provider code',
                wide: true,
                cell: (r) => <span className="font-mono text-xs">{r.providerProductCode}</span>,
              },
              {
                key: 'cost',
                header: 'Cost',
                cell: (r) => (r.costKobo ? naira(r.costKobo) : bpsText(r.costBps)),
              },
              { key: 'pr', header: 'Priority', align: 'right', cell: (r) => r.priority },
              {
                key: 's',
                header: 'Status',
                cell: (r) => (
                  <Badge tone={r.isActive ? 'success' : 'neutral'}>
                    {r.isActive ? 'Active' : 'Inactive'}
                  </Badge>
                ),
              },
              {
                key: 'e',
                header: 'Edit',
                cell: (r) =>
                  routesManage ? (
                    <ActionButton
                      label="Edit"
                      title={`Route via ${r.provider}`}
                      method="PUT"
                      path={`/admin/catalogue/products/${product.id}/routes/${r.providerId}`}
                      fields={routeFields(r)}
                      body={routeBody}
                      success="Route saved."
                      invalidate={inv}
                    />
                  ) : null,
              },
            ]}
          />
        </Section>
      </div>
    </>
  );
}
