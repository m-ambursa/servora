'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import { useRouter } from 'next/navigation';
import { useEffect, useMemo, useState } from 'react';
import { useForm, useWatch } from 'react-hook-form';
import { z } from 'zod';
import { isValidNigerianPhone, normalizeNigerianPhone } from '@servora/shared';
import { Card, Field, Input } from '@servora/ui';
import { PageHeader } from '@/components/app-shell';
import { CatalogueState, ChoiceGroup, OrderSummary } from '@/components/purchase';
import { useMe } from '@/lib/auth';
import { useCreateOrder, useProducts } from '@/lib/catalogue';
import { NETWORK_LABEL, naira, phoneDisplay } from '@/lib/format';

const schema = z.object({
  productId: z.string().min(1, 'Choose a data plan'),
  phone: z.string().trim().refine(isValidNigerianPhone, 'Enter a valid Nigerian mobile number'),
});
type Values = z.infer<typeof schema>;

export default function DataPage() {
  const router = useRouter();
  const me = useMe();
  const { products, ...state } = useProducts('DATA');
  const create = useCreateOrder();
  const networks = useMemo(
    () => [
      ...new Set(products.map((p) => p.networkOrBiller).filter((n): n is string => Boolean(n))),
    ],
    [products],
  );
  const [network, setNetwork] = useState<string | undefined>();
  const plans = products.filter((p) => p.networkOrBiller === network);
  const form = useForm<Values>({
    resolver: zodResolver(schema),
    defaultValues: { productId: '', phone: '' },
  });
  const [productId, phone] = useWatch({ control: form.control, name: ['productId', 'phone'] });
  const plan = products.find((p) => p.id === productId);
  const e = form.formState.errors;

  useEffect(() => {
    if (me.data?.phone && !form.getValues('phone'))
      form.setValue('phone', phoneDisplay(me.data.phone));
  }, [me.data?.phone, form]);
  useEffect(() => {
    if (!network && networks[0]) setNetwork(networks[0]);
  }, [network, networks]);

  const onSubmit = form.handleSubmit(async (v) => {
    const order = await create.mutateAsync({
      productId: v.productId,
      attributes: { phone: normalizeNigerianPhone(v.phone)! },
    });
    router.push(`/orders/${order.id}`);
  });

  return (
    <>
      <PageHeader title="Buy data" description="Choose a network and plan." />
      <CatalogueState
        {...state}
        retry={state.refetch}
        empty={products.length === 0}
        what="data plans"
      >
        <form
          method="post"
          onSubmit={onSubmit}
          noValidate
          className="grid gap-6 lg:grid-cols-[1fr_22rem] lg:items-start"
        >
          <Card className="grid gap-6">
            <ChoiceGroup
              legend="Network"
              name="network"
              options={networks.map((n) => ({ value: n, label: NETWORK_LABEL[n] ?? n }))}
              value={network}
              onChange={(n) => {
                setNetwork(n);
                form.setValue('productId', '');
              }}
            />
            <ChoiceGroup
              legend="Plan"
              name="plan"
              columns="grid-cols-1 sm:grid-cols-2"
              options={plans.map((p) => ({
                value: p.id,
                label: p.name,
                description: p.price ? naira(p.price.unitPriceKobo) : undefined,
              }))}
              value={productId}
              onChange={(v) => form.setValue('productId', v, { shouldValidate: true })}
              error={e.productId?.message}
            />
            <Field label="Phone number" error={e.phone?.message}>
              {(p) => (
                <Input
                  {...p}
                  type="tel"
                  inputMode="tel"
                  autoComplete="tel-national"
                  placeholder="0803 123 4567"
                  {...form.register('phone')}
                />
              )}
            </Field>
          </Card>
          <OrderSummary
            productId={plan?.id}
            amountKobo={undefined}
            lines={[
              ['Plan', plan?.name ?? null],
              ['Phone', isValidNigerianPhone(phone ?? '') ? phone : null],
            ]}
            submitting={create.isPending}
            submitError={create.error}
          />
        </form>
      </CatalogueState>
    </>
  );
}
