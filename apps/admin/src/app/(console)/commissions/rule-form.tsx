'use client';

import { useMutation, useQueryClient } from '@tanstack/react-query';
import { type FormEvent, useMemo, useState } from 'react';
import { AGENT_TIERS } from '@servora/shared';
import { Alert, Button, Field, Input, Select, Textarea, useToast } from '@servora/ui';
import { DataTable } from '@/components/table';
import { api, errorMessage } from '@/lib/api';
import { humanize, naira, nairaToKobo } from '@/lib/format';
import { useGet } from '@/lib/hooks';

interface Targets {
  services: Array<{
    id: string;
    name: string;
    kind: string;
    isActive: boolean;
    products: Array<{ id: string; name: string }>;
  }>;
}
interface Preview {
  service: string;
  samples: Array<{ saleKobo: string; commissionKobo: string; label: string }>;
  products: Array<{
    productId: string;
    product: string;
    tier: string;
    priceKobo: string | null;
    expectedMarginKobo: string | null;
    commissionKobo: string | null;
    exceedsMargin: boolean;
    replaces: { id: string; bps: number | null; flatKobo: string | null } | null;
  }>;
  warnings: string[];
}

/** `datetime-local` value (Lagos wall time) → ISO instant. */
function lagosInstant(v: string): string | undefined {
  if (!v) return undefined;
  return new Date(`${v}:00+01:00`).toISOString();
}

/** A rule is previewed first, then requested; a second person approves it under Approvals. */
export function RuleForm({ onDone }: { onDone: () => void }) {
  const targets = useGet<Targets>('/admin/commissions/rules/targets');
  const qc = useQueryClient();
  const toast = useToast();
  const [v, setV] = useState({
    serviceId: '',
    productId: '',
    agentTier: '',
    kind: 'SALE',
    name: '',
    percent: '',
    flat: '',
    cap: '',
    from: '',
    to: '',
    reason: '',
  });
  const [error, setError] = useState<string | null>(null);
  const set = (k: keyof typeof v) => (e: { target: { value: string } }) =>
    setV((s) => ({ ...s, [k]: e.target.value }));
  const service = targets.data?.services.find((s) => s.id === v.serviceId);

  const rule = useMemo(() => {
    // "1.5" % → 150 bps: a percentage with up to two decimals is exactly hundredths, like kobo.
    const bpsText = v.percent ? nairaToKobo(v.percent) : null;
    const bps = bpsText === null ? undefined : Number(bpsText);
    const flat = v.flat ? nairaToKobo(v.flat) : undefined;
    const cap = v.cap ? nairaToKobo(v.cap) : undefined;
    return {
      serviceId: v.serviceId,
      ...(v.productId ? { productId: v.productId } : {}),
      ...(v.agentTier ? { agentTier: v.agentTier } : {}),
      kind: v.kind,
      ...(v.name ? { name: v.name } : {}),
      ...(bps !== undefined ? { bps } : {}),
      ...(flat ? { flatKobo: flat } : {}),
      ...(cap ? { capKobo: cap } : {}),
      ...(v.from ? { effectiveFrom: lagosInstant(v.from) } : {}),
      ...(v.to ? { effectiveTo: lagosInstant(v.to) } : {}),
    };
  }, [v]);

  const preview = useMutation({
    mutationFn: () =>
      api<Preview>('/admin/commissions/rules/preview', { method: 'POST', body: { rule } }),
    onMutate: () => setError(null),
    onError: (e) => setError(errorMessage(e)),
  });
  const request = useMutation({
    mutationFn: () =>
      api('/admin/commissions/rules', { method: 'POST', body: { rule, reason: v.reason } }),
    onSuccess: async () => {
      toast('Rule requested. It takes effect once someone else approves it.', 'success');
      await qc.invalidateQueries({ queryKey: ['/admin/approvals'] });
      onDone();
    },
    onError: (e) => setError(errorMessage(e)),
  });

  function submit(e: FormEvent) {
    e.preventDefault();
    if (!preview.data) preview.mutate();
    else request.mutate();
  }
  const changed = () => preview.reset();

  return (
    <form method="post" onSubmit={submit} onChange={changed} className="grid gap-4" noValidate>
      {error ? <Alert tone="danger">{error}</Alert> : null}
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Service">
          {(p) => (
            <Select
              {...p}
              value={v.serviceId}
              onChange={(e) => setV((s) => ({ ...s, serviceId: e.target.value, productId: '' }))}
              required
            >
              <option value="">Choose…</option>
              {targets.data?.services.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </Select>
          )}
        </Field>
        <Field label="Product (optional)" hint="Leave empty for every product of the service.">
          {(p) => (
            <Select {...p} value={v.productId} onChange={set('productId')} disabled={!service}>
              <option value="">All products</option>
              {service?.products.map((x) => (
                <option key={x.id} value={x.id}>
                  {x.name}
                </option>
              ))}
            </Select>
          )}
        </Field>
        <Field label="Kind">
          {(p) => (
            <Select {...p} value={v.kind} onChange={set('kind')}>
              <option value="SALE">Sale (the selling agent)</option>
              <option value="REFERRAL">Referral (the referring agent)</option>
            </Select>
          )}
        </Field>
        <Field label="Agent tier (optional)">
          {(p) => (
            <Select {...p} value={v.agentTier} onChange={set('agentTier')}>
              <option value="">All tiers</option>
              {AGENT_TIERS.map((t) => (
                <option key={t} value={t}>
                  {humanize(t)}
                </option>
              ))}
            </Select>
          )}
        </Field>
        <Field
          label="Percentage of the sale (%)"
          hint="e.g. 1.5 for 1.5%. Rounded down to the kobo."
        >
          {(p) => <Input {...p} inputMode="decimal" value={v.percent} onChange={set('percent')} />}
        </Field>
        <Field label="Flat amount (₦, optional)">
          {(p) => <Input {...p} inputMode="decimal" value={v.flat} onChange={set('flat')} />}
        </Field>
        <Field label="Cap per sale (₦, optional)">
          {(p) => <Input {...p} inputMode="decimal" value={v.cap} onChange={set('cap')} />}
        </Field>
        <Field label="Name (optional)">
          {(p) => <Input {...p} value={v.name} onChange={set('name')} maxLength={120} />}
        </Field>
        <Field label="Starts (Lagos time, optional)" hint="Empty: as soon as it is approved.">
          {(p) => <Input {...p} type="datetime-local" value={v.from} onChange={set('from')} />}
        </Field>
        <Field label="Ends (optional)">
          {(p) => <Input {...p} type="datetime-local" value={v.to} onChange={set('to')} />}
        </Field>
      </div>

      {preview.data ? (
        <div className="grid gap-3 rounded-card border border-border p-3">
          <h3 className="font-semibold">Preview: {preview.data.service}</h3>
          {preview.data.warnings.map((w) => (
            <Alert key={w} tone="warning">
              {w}
            </Alert>
          ))}
          <ul className="flex flex-wrap gap-2 text-sm">
            {preview.data.samples.map((s) => (
              <li key={s.saleKobo} className="rounded-control bg-surface-muted px-2 py-1">
                {s.label}
              </li>
            ))}
          </ul>
          <DataTable
            caption="Effect per product and tier"
            rows={preview.data.products}
            rowKey={(r) => `${r.productId}-${r.tier}`}
            empty="No active products."
            columns={[
              { key: 'p', header: 'Product', cell: (r) => r.product },
              { key: 't', header: 'Tier', cell: (r) => humanize(r.tier) },
              { key: 'pr', header: 'Price', align: 'right', cell: (r) => naira(r.priceKobo) },
              {
                key: 'm',
                header: 'Margin',
                align: 'right',
                cell: (r) => naira(r.expectedMarginKobo),
              },
              {
                key: 'c',
                header: 'Commission',
                align: 'right',
                cell: (r) => (
                  <span className={r.exceedsMargin ? 'font-semibold text-danger' : ''}>
                    {naira(r.commissionKobo)}
                  </span>
                ),
              },
              {
                key: 'r',
                header: 'Replaces',
                wide: true,
                cell: (r) =>
                  r.replaces
                    ? `${r.replaces.bps ? `${r.replaces.bps / 100}%` : ''}${r.replaces.flatKobo ? ` + ${naira(r.replaces.flatKobo)}` : ''}`
                    : 'Nothing',
              },
            ]}
          />
          <Field label="Reason for the change" hint="The approver sees this.">
            {(p) => <Textarea {...p} value={v.reason} onChange={set('reason')} maxLength={500} />}
          </Field>
        </div>
      ) : null}

      <div className="flex justify-end gap-2">
        <Button type="button" variant="secondary" onClick={onDone}>
          Cancel
        </Button>
        <Button
          type="submit"
          loading={preview.isPending || request.isPending}
          disabled={!v.serviceId || (preview.data !== undefined && v.reason.trim().length < 3)}
        >
          {preview.data ? 'Request approval' : 'Preview'}
        </Button>
      </div>
    </form>
  );
}
