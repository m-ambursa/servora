'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import { useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useState } from 'react';
import { useForm } from 'react-hook-form';
import { z } from 'zod';
import { otpCodeSchema, registerSchema } from '@servora/shared';
import { Alert, Button, Card, Field, Input, useToast } from '@servora/ui';
import { api, applyFieldErrors, errorMessage, setCsrfToken } from '@/lib/api';
import { phoneDisplay } from '@/lib/format';

const formSchema = registerSchema.extend({
  email: z.union([z.literal(''), registerSchema.shape.email.unwrap()]).optional(),
  referralCode: z.union([z.literal(''), registerSchema.shape.referralCode.unwrap()]).optional(),
});
type In = z.input<typeof formSchema>;
type Out = z.output<typeof formSchema>;

const verifySchema = z.object({ code: otpCodeSchema });

function VerifyStep({ phone }: { phone: string }) {
  const router = useRouter();
  const qc = useQueryClient();
  const toast = useToast();
  const [error, setError] = useState<string | null>(null);
  const [resending, setResending] = useState(false);
  const form = useForm<z.input<typeof verifySchema>>({
    resolver: zodResolver(verifySchema),
    defaultValues: { code: '' },
  });
  const onSubmit = form.handleSubmit(async ({ code }) => {
    setError(null);
    try {
      const res = await api<{ csrfToken?: string }>('/auth/verify-phone', {
        method: 'POST',
        body: { phone, code },
      });
      setCsrfToken(res.csrfToken);
      // Drop any cached "signed out" answer so the next page waits for the real session.
      await qc.resetQueries({ queryKey: ['me'] });
      toast('Your account is ready.', 'success');
      router.replace('/dashboard');
    } catch (err) {
      setError(errorMessage(err));
    }
  });
  const resend = async () => {
    setResending(true);
    try {
      await api('/auth/resend-verification', { method: 'POST', body: { phone } });
      toast('A new code is on its way.', 'info');
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setResending(false);
    }
  };
  return (
    <Card>
      <h1 className="text-2xl font-bold tracking-tight">Verify your phone</h1>
      <p className="mt-1 text-sm text-muted-foreground">
        We sent a 6-digit code by SMS to{' '}
        <strong className="text-foreground">{phoneDisplay(phone)}</strong>.
      </p>
      <form method="post" onSubmit={onSubmit} className="mt-6 grid gap-4" noValidate>
        {error ? <Alert tone="danger">{error}</Alert> : null}
        <Field label="Verification code" error={form.formState.errors.code?.message}>
          {(p) => (
            <Input
              {...p}
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={6}
              className="text-center text-xl tracking-[0.4em]"
              {...form.register('code')}
            />
          )}
        </Field>
        <Button type="submit" block loading={form.formState.isSubmitting}>
          Verify and continue
        </Button>
        <Button variant="ghost" onClick={() => void resend()} loading={resending}>
          Send a new code
        </Button>
      </form>
    </Card>
  );
}

function RegisterForm() {
  // An agent's referral link: /register?ref=CODE
  const ref = (useSearchParams().get('ref') ?? '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 16);
  const [phone, setPhone] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const form = useForm<In, unknown, Out>({
    resolver: zodResolver(formSchema),
    defaultValues: {
      firstName: '',
      lastName: '',
      phone: '',
      email: '',
      password: '',
      referralCode: ref,
    },
  });
  const e = form.formState.errors;

  const onSubmit = form.handleSubmit(async ({ email, referralCode, ...values }) => {
    setError(null);
    try {
      await api('/auth/register', {
        method: 'POST',
        body: {
          ...values,
          ...(email ? { email } : {}),
          ...(referralCode ? { referralCode } : {}),
        },
      });
      setPhone(values.phone);
    } catch (err) {
      if (
        !applyFieldErrors(err, form.setError, [
          'firstName',
          'lastName',
          'phone',
          'email',
          'password',
          'referralCode',
        ])
      )
        setError(errorMessage(err));
    }
  });

  if (phone) return <VerifyStep phone={phone} />;

  return (
    <Card>
      <h1 className="text-2xl font-bold tracking-tight">Create your account</h1>
      <p className="mt-1 text-sm text-muted-foreground">It takes less than a minute.</p>
      <form method="post" onSubmit={onSubmit} className="mt-6 grid gap-4" noValidate>
        {error ? <Alert tone="danger">{error}</Alert> : null}
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="First name" error={e.firstName?.message}>
            {(p) => <Input {...p} autoComplete="given-name" {...form.register('firstName')} />}
          </Field>
          <Field label="Last name" error={e.lastName?.message}>
            {(p) => <Input {...p} autoComplete="family-name" {...form.register('lastName')} />}
          </Field>
        </div>
        <Field label="Phone number" hint="We'll send a code to verify it." error={e.phone?.message}>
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
        <Field label="Email (optional)" hint="For receipts." error={e.email?.message}>
          {(p) => <Input {...p} type="email" autoComplete="email" {...form.register('email')} />}
        </Field>
        <Field label="Password" hint="At least 8 characters." error={e.password?.message}>
          {(p) => (
            <Input
              {...p}
              type="password"
              autoComplete="new-password"
              {...form.register('password')}
            />
          )}
        </Field>
        <Field
          label="Referral code (optional)"
          hint={ref ? 'From the agent who invited you.' : 'If an agent invited you.'}
          error={e.referralCode?.message}
        >
          {(p) => (
            <Input
              {...p}
              autoCapitalize="characters"
              autoComplete="off"
              {...form.register('referralCode')}
            />
          )}
        </Field>
        <div className="grid gap-1">
          <label className="flex items-start gap-3 text-sm">
            <input
              type="checkbox"
              className="mt-0.5 size-5 accent-[var(--primary)]"
              aria-invalid={e.acceptTerms ? true : undefined}
              aria-describedby={e.acceptTerms ? 'terms-error' : undefined}
              {...form.register('acceptTerms')}
            />
            <span>
              I agree to the{' '}
              <Link
                href="/terms"
                className="font-medium text-primary underline-offset-2 hover:underline"
                target="_blank"
              >
                terms
              </Link>{' '}
              and{' '}
              <Link
                href="/privacy"
                className="font-medium text-primary underline-offset-2 hover:underline"
                target="_blank"
              >
                privacy notice
              </Link>
              .
            </span>
          </label>
          {e.acceptTerms ? (
            <p id="terms-error" className="text-sm font-medium text-danger">
              {e.acceptTerms.message}
            </p>
          ) : null}
        </div>
        <Button type="submit" block loading={form.formState.isSubmitting}>
          Create account
        </Button>
      </form>
      <p className="mt-6 text-center text-sm text-muted-foreground">
        Already have an account?{' '}
        <Link href="/login" className="font-medium text-primary hover:underline">
          Sign in
        </Link>
      </p>
    </Card>
  );
}

export default function RegisterPage() {
  return (
    <Suspense>
      <RegisterForm />
    </Suspense>
  );
}
