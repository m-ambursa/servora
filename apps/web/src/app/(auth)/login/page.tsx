'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import { useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { type FormEvent, Suspense, useState } from 'react';
import { useForm } from 'react-hook-form';
import { loginSchema } from '@servora/shared';
import { Alert, Button, Card, Field, Input } from '@servora/ui';
import { ApiError, api, errorMessage, setCsrfToken } from '@/lib/api';
import { homeFor, safeNext } from '@/lib/auth';
import type { Me } from '@/lib/types';
import type { z } from 'zod';

type Values = z.input<typeof loginSchema>;

function LoginForm() {
  const router = useRouter();
  const params = useSearchParams();
  const qc = useQueryClient();
  const [error, setError] = useState<string | null>(null);
  const [mfaToken, setMfaToken] = useState<string | null>(null);
  const [code, setCode] = useState('');
  const [verifying, setVerifying] = useState(false);
  const form = useForm<Values, unknown, z.output<typeof loginSchema>>({
    resolver: zodResolver(loginSchema),
    defaultValues: { identifier: '', password: '' },
  });

  /** Session established: send the user where they belong. */
  async function finish(csrf: string | undefined) {
    setCsrfToken(csrf);
    // Drop any cached "signed out" answer so the next page waits for the real session.
    await qc.resetQueries({ queryKey: ['me'] });
    const me = await qc.fetchQuery({ queryKey: ['me'], queryFn: () => api<Me>('/auth/me') });
    if (me.isStaff) {
      await api('/auth/logout', { method: 'POST' }).catch(() => undefined);
      setCsrfToken(null);
      qc.clear();
      setMfaToken(null);
      setError('Staff accounts sign in on the admin portal.');
      return;
    }
    const home = homeFor(me);
    router.replace(home === '/dashboard' ? safeNext(params.get('next')) : home);
  }

  const onSubmit = form.handleSubmit(async (values) => {
    setError(null);
    try {
      const res = await api<{ csrfToken?: string; mfaRequired?: boolean; mfaToken?: string }>(
        '/auth/login',
        { method: 'POST', body: values },
      );
      if (res.mfaRequired && res.mfaToken) {
        setMfaToken(res.mfaToken);
        return;
      }
      await finish(res.csrfToken);
    } catch (err) {
      setError(
        err instanceof ApiError && err.status === 401
          ? 'The phone number or password is incorrect.'
          : errorMessage(err),
      );
    }
  });

  async function onCode(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setVerifying(true);
    try {
      const res = await api<{ csrfToken?: string }>('/auth/mfa/verify', {
        method: 'POST',
        body: { mfaToken, code: code.trim() },
      });
      await finish(res.csrfToken);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401 && err.code === 'INVALID_MFA_TOKEN') {
        // The sign-in challenge expired: start again.
        setMfaToken(null);
        setError('That took too long. Please sign in again.');
      } else {
        setError(
          err instanceof ApiError && (err.status === 401 || err.status === 422)
            ? 'That code is not right. Check your authenticator app and try again.'
            : errorMessage(err),
        );
      }
    } finally {
      setVerifying(false);
    }
  }

  if (mfaToken)
    return (
      <Card>
        <h1 className="text-2xl font-bold tracking-tight">Two-step verification</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Enter the 6-digit code from your authenticator app, or one of your recovery codes.
        </p>
        <form method="post" onSubmit={(e) => void onCode(e)} className="mt-6 grid gap-4" noValidate>
          {error ? <Alert tone="danger">{error}</Alert> : null}
          <Field label="Code">
            {(p) => (
              <Input
                {...p}
                autoComplete="one-time-code"
                inputMode="numeric"
                autoFocus
                value={code}
                onChange={(e) => setCode(e.target.value)}
                maxLength={16}
              />
            )}
          </Field>
          <Button type="submit" block loading={verifying} disabled={code.trim().length < 6}>
            Verify
          </Button>
          <Button
            type="button"
            variant="ghost"
            onClick={() => {
              setMfaToken(null);
              setCode('');
              setError(null);
            }}
          >
            Back
          </Button>
        </form>
      </Card>
    );

  return (
    <Card>
      <h1 className="text-2xl font-bold tracking-tight">Sign in</h1>
      <p className="mt-1 text-sm text-muted-foreground">
        Welcome back. Use your phone number or email.
      </p>
      <form method="post" onSubmit={onSubmit} className="mt-6 grid gap-4" noValidate>
        {error ? <Alert tone="danger">{error}</Alert> : null}
        <Field label="Phone number or email" error={form.formState.errors.identifier?.message}>
          {(p) => (
            <Input
              {...p}
              autoComplete="username"
              inputMode="email"
              {...form.register('identifier')}
            />
          )}
        </Field>
        <Field label="Password" error={form.formState.errors.password?.message}>
          {(p) => (
            <Input
              {...p}
              type="password"
              autoComplete="current-password"
              {...form.register('password')}
            />
          )}
        </Field>
        <div className="-mt-1 text-right text-sm">
          <Link href="/forgot-password" className="font-medium text-primary hover:underline">
            Forgot password?
          </Link>
        </div>
        <Button type="submit" block loading={form.formState.isSubmitting}>
          Sign in
        </Button>
      </form>
      <p className="mt-6 text-center text-sm text-muted-foreground">
        New to Servora?{' '}
        <Link href="/register" className="font-medium text-primary hover:underline">
          Create an account
        </Link>
      </p>
    </Card>
  );
}

export default function LoginPage() {
  return (
    <Suspense>
      <LoginForm />
    </Suspense>
  );
}
