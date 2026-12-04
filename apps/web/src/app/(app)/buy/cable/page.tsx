'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import { CheckCircle2 } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useEffect, useMemo, useState } from 'react';
import { useForm, useWatch } from 'react-hook-form';
import { z } from 'zod';
import { normalizeNigerianPhone } from '@servora/shared';
import { Alert, Button, Card, Field, Input } from '@servora/ui';
import { PageHeader } from '@/components/app-shell';
import { CatalogueState, ChoiceGroup, OrderSummary } from '@/components/purchase';
import { errorMessage } from '@/lib/api';
import { useMe } from '@/lib/auth';
import { useCreateOrder, useProducts, useVerifyCustomer } from '@/lib/catalogue';
import { BILLER_LABEL, naira } from '@/lib/format';
import type { Verification } from '@/lib/types';

const schema = z.object({
  biller: z.string().min(1, 'Choose your TV provider'),
  card: z
    .string()
    .trim()
    .regex(/^\d{6,20}$/, 'Enter the smartcard / IUC number (digits only)'),
});
type Values = z.infer<typeof schema>;

export default function CablePage() {
  const router = useRouter();
  const me = useMe();
  const { products, ...state } = useProducts('CABLE_TV');
  const create = useCreateOrder();
  const verify = useVerifyCustomer();
  const [verified, setVerified] = useState<Verification | null>(null);
  const [choice, setChoice] = useState<string | undefined>(); // 'renew' | productId
  const form = useForm<Values>({
    resolver: zodResolver(schema),
    defaultValues: { biller: '', card: '' },
  });
  const [biller, card] = useWatch({ control: form.control, name: ['biller', 'card'] });
  const billers = useMemo(
    () => [
      ...new Set(products.map((p) => p.networkOrBiller).filter((b): b is string => Boolean(b))),
    ],
    [products],
  );
  const forBiller = products.filter((p) => p.networkOrBiller === biller);
  const renew = forBiller.find((p) => p.attributes.subscriptionType === 'renew');
  const bouquets = forBiller.filter((p) => p !== renew);
  const selected = choice === 'renew' ? renew : bouquets.find((b) => b.id === choice);
  const amountKobo = choice === 'renew' ? (verified?.renewalAmountKobo ?? null) : undefined;
  const e = form.formState.errors;

  useEffect(() => {
    setVerified(null);
    setChoice(undefined);
    verify.reset();
  }, [biller, card]);

  const doVerify = async () => {
    const ok = await form.trigger();
    const product = renew ?? bouquets[0];
    if (!ok || !product) return;
    try {
      const v = await verify.mutateAsync({
        productId: product.id,
        identifier: form.getValues('card'),
      });
      setVerified(v);
      setChoice(renew && v.renewalAmountKobo ? 'renew' : undefined);
    } catch {
      /* shown below */
    }
  };

  const onSubmit = form.handleSubmit(async () => {
    if (!verified) return doVerify();
    if (!selected) return;
    // Verification is per product: confirm the card against the chosen bouquet too.
    if (choice !== 'renew')
      await verify.mutateAsync({ productId: selected.id, identifier: verified.identifier });
    const order = await create.mutateAsync({
      productId: selected.id,
      ...(amountKobo ? { amountKobo } : {}),
      attributes: {
        smartcardNumber: verified.identifier,
        ...(me.data?.phone
          ? { phone: normalizeNigerianPhone(me.data.phone) ?? me.data.phone }
          : {}),
      },
    });
    router.push(`/orders/${order.id}`);
  });

  const options = [
    ...(renew && verified?.renewalAmountKobo
      ? [
          {
            value: 'renew',
            label: 'Renew current bouquet',
            description: naira(verified.renewalAmountKobo),
          },
        ]
      : []),
    ...bouquets.map((b) => ({
      value: b.id,
      label: b.name,
      description: b.price ? naira(b.price.unitPriceKobo) : undefined,
    })),
  ];

  return (
    <>
      <PageHeader title="Pay cable TV" description="Renew or change your bouquet." />
      <CatalogueState
        {...state}
        retry={state.refetch}
        empty={products.length === 0}
        what="cable TV"
      >
        <form
          method="post"
          onSubmit={onSubmit}
          noValidate
          className="grid gap-6 lg:grid-cols-[1fr_22rem] lg:items-start"
        >
          <Card className="grid gap-6">
            <ChoiceGroup
              legend="TV provider"
              name="biller"
              columns="grid-cols-3"
              options={billers.map((b) => ({ value: b, label: BILLER_LABEL[b] ?? b }))}
              value={biller}
              onChange={(v) => form.setValue('biller', v, { shouldValidate: true })}
              error={e.biller?.message}
            />
            <div className="grid gap-2">
              <Field label="Smartcard / IUC number" error={e.card?.message}>
                {(p) => (
                  <Input {...p} inputMode="numeric" autoComplete="off" {...form.register('card')} />
                )}
              </Field>
              {!verified ? (
                <Button
                  variant="secondary"
                  onClick={() => void doVerify()}
                  loading={verify.isPending}
                  className="justify-self-start"
                >
                  Verify card
                </Button>
              ) : null}
              {verify.isError ? <Alert tone="danger">{errorMessage(verify.error)}</Alert> : null}
              {verified ? (
                <Alert tone="success">
                  <span className="flex items-start gap-2">
                    <CheckCircle2 className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
                    <span>
                      <strong>{verified.customerName}</strong>
                      {verified.details.currentBouquet ? (
                        <span className="block">Current: {verified.details.currentBouquet}</span>
                      ) : null}
                      {verified.details.dueDate ? (
                        <span className="block">Due: {verified.details.dueDate}</span>
                      ) : null}
                    </span>
                  </span>
                </Alert>
              ) : null}
            </div>
            {verified ? (
              <ChoiceGroup
                legend="What would you like to pay for?"
                name="bouquet"
                columns="grid-cols-1 sm:grid-cols-2"
                options={options}
                value={choice}
                onChange={setChoice}
              />
            ) : null}
          </Card>
          <OrderSummary
            productId={selected?.id}
            amountKobo={amountKobo}
            lines={[
              ['Provider', biller ? (BILLER_LABEL[biller] ?? biller) : null],
              ['Card', verified?.identifier ?? null],
              ['Package', choice === 'renew' ? 'Renewal' : (selected?.name ?? null)],
            ]}
            submitting={create.isPending || (verify.isPending && Boolean(verified))}
            submitError={create.error}
            disabled={!verified || !selected}
          />
        </form>
      </CatalogueState>
    </>
  );
}
