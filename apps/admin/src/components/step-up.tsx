'use client';

import { type FormEvent, type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { Alert, Button, Field, Input } from '@servora/ui';
import { ApiError, api, setStepUpHandler } from '@/lib/api';
import { Dialog } from './dialog';

/**
 * Answers STEP_UP_REQUIRED from any request: asks for a fresh authenticator code, records the
 * step-up, and lets the paused request continue (see lib/api.ts).
 */
export function StepUpProvider({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const pending = useRef<((ok: boolean) => void) | null>(null);
  const inflight = useRef<Promise<boolean> | null>(null);

  const request = useCallback(() => {
    // Parallel requests share one prompt.
    inflight.current ??= new Promise<boolean>((resolve) => {
      pending.current = resolve;
      setCode('');
      setError(null);
      setOpen(true);
    }).finally(() => {
      inflight.current = null;
    });
    return inflight.current;
  }, []);

  useEffect(() => {
    setStepUpHandler(request);
    return () => setStepUpHandler(null);
  }, [request]);

  const finish = (ok: boolean) => {
    setOpen(false);
    pending.current?.(ok);
    pending.current = null;
  };

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api('/auth/step-up', { method: 'POST', body: { code: code.trim() } });
      finish(true);
    } catch (err) {
      setError(
        err instanceof ApiError && err.status === 429
          ? 'Too many attempts. Wait a minute and try again.'
          : 'That code is not right. Use the current code from your authenticator app.',
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      {children}
      <Dialog
        open={open}
        title="Confirm it's you"
        description="This action needs a fresh code from your authenticator app."
        onClose={() => finish(false)}
      >
        <form method="post" onSubmit={(e) => void submit(e)} className="grid gap-4" noValidate>
          {error ? <Alert tone="danger">{error}</Alert> : null}
          <Field label="Authentication code">
            {(p) => (
              <Input
                {...p}
                autoComplete="one-time-code"
                inputMode="numeric"
                autoFocus
                maxLength={6}
                value={code}
                onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))}
              />
            )}
          </Field>
          <div className="flex justify-end gap-2">
            <Button type="button" variant="secondary" onClick={() => finish(false)}>
              Cancel
            </Button>
            <Button type="submit" loading={busy} disabled={code.length !== 6}>
              Confirm
            </Button>
          </div>
        </form>
      </Dialog>
    </>
  );
}
