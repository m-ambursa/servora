'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import { CheckCircle2 } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useEffect, useMemo, useState } from 'react';
import { useForm, useWatch } from 'react-hook-form';
import { z } from 'zod';
import { isValidNigerianPhone, normalizeNigerianPhone } from '@servora/shared';
import { Alert, Button, Card, Field, Input, Select } from '@servora/ui';
import { PageHeader } from '@/components/app-shell';
import { CatalogueState, ChoiceGroup, OrderSummary } from '@/components/purchase';
import { errorMessage } from '@/lib/api';
import { useMe } from '@/lib/auth';
import { useCreateOrder, useProducts, useVerifyCustomer } from '@/lib/catalogue';
import { BILLER_LABEL, naira, nairaInputToKobo, phoneDisplay } from '@/lib/format';
import type { Verification } from '@/lib/types';

const schema = z.object({
  disco: z.string().min(1, 'Choose your electricity company'),
  productId: z.string().min(1, 'Choose prepaid or postpaid'),
  meter: z
    .string()
    .trim()
    .regex(/^\d{6,20}$/, 'Enter the meter number (digits only)'),
  amount: z
    .string()
    .trim()
    .refine((v) => nairaInputToKobo(v) !== null, 'Enter a whole naira amount'),
  phone: z.string().trim().refine(isValidNigerianPhone, 'Enter a valid Nigerian mobile number'),
});
type Values = z.infer<typeof schema>;

function discoName(name: string, code: string) {
  return BILLER_LABEL[code] ?? name.replace(/\s+(prepaid|postpaid).*$/i, '');
}

export default function ElectricityPage() {
  const router = useRouter();
  const me = useMe();
  const { products, ...state } = useProducts('ELECTRICITY');
  const create = useCreateOrder();
  const verify = useVerifyCustomer();
  const [verified, setVerified] = useState<Verification | null>(null);
  const form = useForm<Values>({
    resolver: zodResolver(schema),
    defaultValues: { disco: '', productId: '', meter: '', amount: '', phone: '' },
  });
  const [disco, productId, meter, amount] = useWatch({
    control: form.control,
    name: ['disco', 'productId', 'meter', 'amount'],
  });
  const discos = useMemo(() => {
    const m = new Map<string, string>();
    for (const p of products)
      if (p.networkOrBiller && !m.has(p.networkOrBiller))
        m.set(p.networkOrBiller, discoName(p.name, p.networkOrBiller));
    return [...m]
      .map(([value, label]) => ({ value, label }))
      .sort((a, b) => a.label.localeCompare(b.label));
  }, [products]);
  const types = products
    .filter((p) => p.networkOrBiller === disco)
    .map((p) => ({
      value: p.id,
      label: p.attributes.meterType === 'postpaid' ? 'Postpaid' : 'Prepaid',
      product: p,
    }))
    .sort((a) => (a.label === 'Prepaid' ? -1 : 1));
  const product = types.find((t) => t.value === productId)?.product;
  const e = form.formState.errors;

  useEffect(() => {
    if (me.data?.phone && !form.getValues('phone'))
      form.setValue('phone', phoneDisplay(me.data.phone));
  }, [me.data?.phone, form]);
  // Any change to what was verified invalidates the verification.
  useEffect(() => {
    setVerified(null);
    verify.reset();
  }, [productId, meter]);

  const minKobo = [product?.minAmountKobo, verified?.minimumAmountKobo]
    .filter((x): x is string => Boolean(x))
    .reduce((m, x) => (BigInt(x) > m ? BigInt(x) : m), 0n);
  const amountKobo = nairaInputToKobo(amount ?? '');
  const amountError =
    amountKobo && minKobo > 0n && BigInt(amountKobo) < minKobo
      ? `Minimum is ${naira(minKobo)}`
      : amountKobo && product?.maxAmountKobo && BigInt(amountKobo) > BigInt(product.maxAmountKobo)
        ? `Maximum is ${naira(product.maxAmountKobo)}`
        : null;

  const doVerify = async () => {
    const ok = await form.trigger(['disco', 'productId', 'meter']);
    if (!ok || !product) return;
    try {
      setVerified(
        await verify.mutateAsync({ productId: product.id, identifier: form.getValues('meter') }),
      );
    } catch {
      /* shown below */
    }
  };

  const onSubmit = form.handleSubmit(async (v) => {
    if (!verified) {
      await doVerify();
      return;
    }
    if (amountError) return;
    const order = await create.mutateAsync({
      productId: v.productId,
      amountKobo: nairaInputToKobo(v.amount)!,
      attributes: { meterNumber: verified.identifier, phone: normalizeNigerianPhone(v.phone)! },
    });
    router.push(`/orders/${order.id}`);
  });

  return (
    <>
      <PageHeader title="Pay electricity" description="Prepaid tokens and postpaid bills." />
      <CatalogueState
        {...state}
        retry={state.refetch}
        empty={products.length === 0}
        what="electricity"
      >
        <form
          method="post"
          onSubmit={onSubmit}
          noValidate
          className="grid gap-6 lg:grid-cols-[1fr_22rem] lg:items-start"
        >
          <Card className="grid gap-6">
            <Field label="Electricity company" error={e.disco?.message}>
              {(p) => (
                <Select
                  {...p}
                  {...form.register('disco', {
                    onChange: () => form.setValue('productId', ''),
                  })}
                >
                  <option value="">Select your company</option>
                  {discos.map((d) => (
                    <option key={d.value} value={d.value}>
                      {d.label}
                    </option>
                  ))}
                </Select>
              )}
            </Field>
            {disco ? (
              <ChoiceGroup
                legend="Meter type"
                name="meterType"
                columns="grid-cols-2"
                options={types}
                value={productId}
                onChange={(v) => form.setValue('productId', v, { shouldValidate: true })}
                error={e.productId?.message}
              />
            ) : null}
            <div className="grid gap-2">
              <Field label="Meter number" error={e.meter?.message}>
                {(p) => (
                  <Input
                    {...p}
                    inputMode="numeric"
                    autoComplete="off"
                    {...form.register('meter')}
                  />
                )}
              </Field>
              {!verified ? (
                <Button
                  variant="secondary"
                  onClick={() => void doVerify()}
                  loading={verify.isPending}
                  className="justify-self-start"
                >
                  Verify meter
                </Button>
              ) : null}
              {verify.isError ? <Alert tone="danger">{errorMessage(verify.error)}</Alert> : null}
              {verified ? (
                <Alert tone="success">
                  <span className="flex items-start gap-2">
                    <CheckCircle2 className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
                    <span>
                      <strong>{verified.customerName}</strong>
                      {verified.details.address ? (
                        <span className="block">{verified.details.address}</span>
                      ) : null}
                    </span>
                  </span>
                </Alert>
              ) : null}
            </div>
            {verified ? (
              <>
                <Field
                  label="Amount (₦)"
                  hint={minKobo > 0n ? `Minimum ${naira(minKobo)}` : undefined}
                  error={e.amount?.message ?? amountError ?? undefined}
                >
                  {(p) => (
                    <Input
                      {...p}
                      inputMode="numeric"
                      placeholder="5000"
                      {...form.register('amount')}
                    />
                  )}
                </Field>
                <Field
                  label="Phone number for the token"
                  hint="We also show the token on your order page."
                  error={e.phone?.message}
                >
                  {(p) => (
                    <Input
                      {...p}
                      type="tel"
                      inputMode="tel"
                      autoComplete="tel-national"
                      {...form.register('phone')}
                    />
                  )}
                </Field>
              </>
            ) : null}
          </Card>
          <OrderSummary
            productId={verified ? product?.id : undefined}
            amountKobo={amountError ? null : amountKobo}
            lines={[
              ['Company', discos.find((d) => d.value === disco)?.label ?? null],
              [
                'Meter',
                verified
                  ? `${verified.identifier} (${product?.attributes.meterType === 'postpaid' ? 'postpaid' : 'prepaid'})`
                  : null,
              ],
              ['Amount', amountKobo ? naira(amountKobo) : null],
            ]}
            submitting={create.isPending}
            submitError={create.error}
            disabled={!verified}
          />
        </form>
      </CatalogueState>
    </>
  );
}
