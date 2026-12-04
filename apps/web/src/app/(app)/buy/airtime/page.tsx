'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import { useQuery } from '@tanstack/react-query';
import { useRouter } from 'next/navigation';
import { useEffect, useMemo } from 'react';
import { useForm, useWatch } from 'react-hook-form';
import { z } from 'zod';
import { isValidNigerianPhone, normalizeNigerianPhone } from '@servora/shared';
import { Alert, Button, Card, Field, Input } from '@servora/ui';
import { PageHeader } from '@/components/app-shell';
import { CatalogueState, ChoiceGroup, OrderSummary } from '@/components/purchase';
import { api } from '@/lib/api';
import { useMe } from '@/lib/auth';
import { useCreateOrder, useProducts } from '@/lib/catalogue';
import { NETWORK_LABEL, naira, nairaInputToKobo, phoneDisplay } from '@/lib/format';

const schema = z.object({
  productId: z.string().min(1, 'Choose a network'),
  phone: z.string().trim().refine(isValidNigerianPhone, 'Enter a valid Nigerian mobile number'),
  amount: z
    .string()
    .trim()
    .refine((v) => nairaInputToKobo(v) !== null, 'Enter a whole naira amount, e.g. 500'),
});
type Values = z.infer<typeof schema>;

const QUICK = ['100', '200', '500', '1000', '2000'];

export default function AirtimePage() {
  const router = useRouter();
  const me = useMe();
  const { products, ...state } = useProducts('AIRTIME');
  const create = useCreateOrder();
  // One "any amount" product per network.
  const options = useMemo(
    () =>
      products
        .filter((p) => p.faceValueKobo === null)
        .map((p) => ({
          value: p.id,
          label: NETWORK_LABEL[p.networkOrBiller ?? ''] ?? p.name,
          product: p,
        })),
    [products],
  );
  const form = useForm<Values>({
    resolver: zodResolver(schema),
    defaultValues: { productId: '', phone: '', amount: '' },
  });
  const [productId, phone, amount] = useWatch({
    control: form.control,
    name: ['productId', 'phone', 'amount'],
  });
  const product = options.find((o) => o.value === productId)?.product;
  const amountKobo = nairaInputToKobo(amount ?? '');
  const e = form.formState.errors;

  useEffect(() => {
    if (me.data?.phone && !form.getValues('phone'))
      form.setValue('phone', phoneDisplay(me.data.phone));
  }, [me.data?.phone, form]);

  const validPhone = isValidNigerianPhone(phone ?? '');
  const hint = useQuery({
    queryKey: ['network-hint', phone],
    queryFn: () =>
      api<{ network: string | null; label: string | null }>('/services/network-hint', {
        query: { phone },
      }),
    enabled: validPhone,
    staleTime: Infinity,
  });
  // Preselect the likely network once.
  useEffect(() => {
    if (!productId && hint.data?.network) {
      const match = options.find((o) => o.product.networkOrBiller === hint.data?.network);
      if (match) form.setValue('productId', match.value);
    }
  }, [hint.data, options, productId, form]);

  const mismatch =
    hint.data?.network && product?.networkOrBiller && hint.data.network !== product.networkOrBiller
      ? hint.data.label
      : null;

  const amountError = (() => {
    if (!product || !amountKobo) return null;
    const k = BigInt(amountKobo);
    if (product.minAmountKobo && k < BigInt(product.minAmountKobo))
      return `Minimum is ${naira(product.minAmountKobo)}`;
    if (product.maxAmountKobo && k > BigInt(product.maxAmountKobo))
      return `Maximum is ${naira(product.maxAmountKobo)}`;
    return null;
  })();

  const onSubmit = form.handleSubmit(async (v) => {
    if (amountError) return;
    const order = await create.mutateAsync({
      productId: v.productId,
      amountKobo: nairaInputToKobo(v.amount)!,
      attributes: { phone: normalizeNigerianPhone(v.phone)! },
    });
    router.push(`/orders/${order.id}`);
  });

  return (
    <>
      <PageHeader title="Buy airtime" description="Instant top-up on any Nigerian network." />
      <CatalogueState {...state} retry={state.refetch} empty={options.length === 0} what="airtime">
        <form
          method="post"
          onSubmit={onSubmit}
          noValidate
          className="grid gap-6 lg:grid-cols-[1fr_22rem] lg:items-start"
        >
          <Card className="grid gap-6">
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
            <ChoiceGroup
              legend="Network"
              name="network"
              options={options}
              value={productId}
              onChange={(v) => form.setValue('productId', v, { shouldValidate: true })}
              error={e.productId?.message}
            />
            {mismatch ? (
              <Alert tone="warning">
                This number looks like {mismatch}. Ported numbers are fine — just make sure the
                network is right.
              </Alert>
            ) : null}
            <div className="grid gap-2">
              <Field
                label="Amount (₦)"
                hint={
                  product?.minAmountKobo && product.maxAmountKobo
                    ? `${naira(product.minAmountKobo)} – ${naira(product.maxAmountKobo)}`
                    : undefined
                }
                error={e.amount?.message ?? amountError ?? undefined}
              >
                {(p) => (
                  <Input
                    {...p}
                    inputMode="numeric"
                    placeholder="500"
                    {...form.register('amount')}
                  />
                )}
              </Field>
              <div className="flex flex-wrap gap-2" aria-label="Quick amounts" role="group">
                {QUICK.map((q) => (
                  <Button
                    key={q}
                    size="sm"
                    variant={amount === q ? 'soft' : 'secondary'}
                    onClick={() => form.setValue('amount', q, { shouldValidate: true })}
                  >
                    ₦{Number(q).toLocaleString('en-NG')}
                  </Button>
                ))}
              </div>
            </div>
          </Card>
          <OrderSummary
            productId={product?.id}
            amountKobo={amountError ? null : amountKobo}
            lines={[
              [
                'Network',
                product ? (NETWORK_LABEL[product.networkOrBiller ?? ''] ?? product.name) : null,
              ],
              ['Phone', validPhone ? phone : null],
              ['Airtime', amountKobo ? naira(amountKobo) : null],
            ]}
            submitting={create.isPending}
            submitError={create.error}
          />
        </form>
      </CatalogueState>
    </>
  );
}
