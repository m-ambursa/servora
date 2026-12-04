'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { KeyRound, ShieldCheck } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { useForm } from 'react-hook-form';
import { changePasswordSchema } from '@servora/shared';
import { Alert, Button, Card, Field, Input, Skeleton } from '@servora/ui';
import { applyFieldErrors, api, errorMessage } from '@/lib/api';
import { homeFor, securityPending, useMe, useSignOut } from '@/lib/auth';
import type { z } from 'zod';

type PasswordValues = z.input<typeof changePasswordSchema>;

function PasswordStep({ onDone }: { onDone: () => void }) {
  const [error, setError] = useState<string | null>(null);
  const form = useForm<PasswordValues, unknown, z.output<typeof changePasswordSchema>>({
    resolver: zodResolver(changePasswordSchema),
    defaultValues: { currentPassword: '', newPassword: '' },
  });
  const onSubmit = form.handleSubmit(async (values) => {
    setError(null);
    try {
      await api('/auth/password/change', { method: 'POST', body: values });
      onDone();
    } catch (err) {
      if (!applyFieldErrors(err, form.setError, ['currentPassword', 'newPassword']))
        setError(errorMessage(err));
    }
  });
  return (
    <form method="post" onSubmit={onSubmit} className="mt-6 grid gap-4" noValidate>
      {error ? <Alert tone="danger">{error}</Alert> : null}
      <Field label="Temporary password" error={form.formState.errors.currentPassword?.message}>
        {(p) => (
          <Input
            {...p}
            type="password"
            autoComplete="current-password"
            {...form.register('currentPassword')}
          />
        )}
      </Field>
      <Field
        label="New password"
        hint="At least 8 characters. Avoid common words and your phone number."
        error={form.formState.errors.newPassword?.message}
      >
        {(p) => (
          <Input
            {...p}
            type="password"
            autoComplete="new-password"
            {...form.register('newPassword')}
          />
        )}
      </Field>
      <Button type="submit" block loading={form.formState.isSubmitting}>
        Save new password
      </Button>
    </form>
  );
}

/** Groups a base32 secret in fours so it is easier to type. */
function grouped(secret: string): string {
  return secret.replace(/(.{4})/g, '$1 ').trim();
}

function AuthenticatorStep({ onDone }: { onDone: (codes: string[]) => void }) {
  const [code, setCode] = useState('');
  const setup = useMutation({
    mutationFn: () =>
      api<{ secret: string; otpauthUri: string }>('/auth/mfa/totp/setup', { method: 'POST' }),
  });
  const enable = useMutation({
    mutationFn: () =>
      api<{ recoveryCodes: string[] }>('/auth/mfa/totp/enable', {
        method: 'POST',
        body: { code: code.trim() },
      }),
    onSuccess: (res) => onDone(res.recoveryCodes),
  });
  const { mutate: begin, isIdle } = setup;
  useEffect(() => {
    if (isIdle) begin();
  }, [isIdle, begin]);

  if (setup.isPending || setup.isIdle) return <Skeleton className="mt-6 h-40" />;
  if (setup.isError)
    return (
      <div className="mt-6 grid gap-3">
        <Alert tone="danger">{errorMessage(setup.error)}</Alert>
        <Button variant="secondary" onClick={() => setup.mutate()}>
          Try again
        </Button>
      </div>
    );
  return (
    <div className="mt-6 grid gap-4">
      <ol className="grid list-decimal gap-2 pl-5 text-sm">
        <li>
          Install an authenticator app such as Google Authenticator, Microsoft Authenticator or
          Aegis.
        </li>
        <li>
          On this phone,{' '}
          <a href={setup.data.otpauthUri} className="font-medium text-primary underline">
            open the setup link in your app
          </a>
          . On another device, add an account manually with this key:
        </li>
      </ol>
      <p
        className="rounded-card bg-surface-muted p-3 text-center font-mono text-lg font-semibold tracking-wider break-all"
        aria-label="Setup key"
      >
        {grouped(setup.data.secret)}
      </p>
      <form
        method="post"
        className="grid gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          enable.mutate();
        }}
        noValidate
      >
        {enable.isError ? (
          <Alert tone="danger">
            That code is not right. Check the time on your phone and try the newest code.
          </Alert>
        ) : null}
        <Field label="6-digit code from the app">
          {(p) => (
            <Input
              {...p}
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={6}
              value={code}
              onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))}
            />
          )}
        </Field>
        <Button type="submit" block loading={enable.isPending} disabled={code.length !== 6}>
          Turn on two-step verification
        </Button>
      </form>
    </div>
  );
}

function RecoveryCodes({ codes, onDone }: { codes: string[]; onDone: () => void }) {
  const [saved, setSaved] = useState(false);
  return (
    <div className="mt-6 grid gap-4">
      <Alert tone="warning" title="Save these recovery codes now">
        Each code works once if you lose your phone. We will not show them again.
      </Alert>
      <ul className="grid grid-cols-2 gap-2 rounded-card bg-surface-muted p-4 font-mono text-sm">
        {codes.map((c) => (
          <li key={c}>{c}</li>
        ))}
      </ul>
      <Button
        variant="secondary"
        onClick={() => void navigator.clipboard?.writeText(codes.join('\n'))}
      >
        Copy codes
      </Button>
      <label className="flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          className="size-4 accent-primary"
          checked={saved}
          onChange={(e) => setSaved(e.target.checked)}
        />
        I have saved my recovery codes somewhere safe
      </label>
      <Button block disabled={!saved} onClick={onDone}>
        Continue
      </Button>
    </div>
  );
}

/** Required steps after sign-in: replace a temporary password, then set up an authenticator. */
export default function SecurityPage() {
  const me = useMe();
  const router = useRouter();
  const qc = useQueryClient();
  const signOut = useSignOut();
  const [codes, setCodes] = useState<string[] | null>(null);

  useEffect(() => {
    if (me.data === null && !me.isFetching) router.replace('/login');
    else if (me.data && !securityPending(me.data) && !codes) router.replace(homeFor(me.data));
  }, [me.data, me.isFetching, router, codes]);

  const refresh = () => void qc.invalidateQueries({ queryKey: ['me'] });
  if (!me.data) return <Skeleton className="h-64" />;
  const pending = me.data.pending;

  let step: 'password' | 'mfa' | 'codes' = 'password';
  if (codes) step = 'codes';
  else if (!pending?.passwordChange) step = 'mfa';

  return (
    <Card>
      <span className="grid size-12 place-items-center rounded-full bg-primary-soft text-primary-soft-foreground">
        {step === 'password' ? (
          <KeyRound className="size-6" aria-hidden="true" />
        ) : (
          <ShieldCheck className="size-6" aria-hidden="true" />
        )}
      </span>
      <h1 className="mt-4 text-2xl font-bold tracking-tight">
        {step === 'password'
          ? 'Choose a new password'
          : step === 'mfa'
            ? 'Set up two-step verification'
            : 'Recovery codes'}
      </h1>
      <p className="mt-1 text-sm text-muted-foreground">
        {step === 'password'
          ? 'Your account was created with a temporary password. Replace it to continue.'
          : step === 'mfa'
            ? 'Your account can see customers’ protected details, so it needs a code from an authenticator app at every sign-in.'
            : 'You’re all set.'}
      </p>
      {step === 'password' ? <PasswordStep onDone={refresh} /> : null}
      {step === 'mfa' ? <AuthenticatorStep onDone={setCodes} /> : null}
      {step === 'codes' && codes ? (
        <RecoveryCodes
          codes={codes}
          onDone={() => {
            setCodes(null);
            refresh();
          }}
        />
      ) : null}
      <Button variant="ghost" block className="mt-4" onClick={() => void signOut()}>
        Sign out
      </Button>
    </Card>
  );
}
