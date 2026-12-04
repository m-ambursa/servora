'use client';

import { useQueryClient } from '@tanstack/react-query';
import { type FormEvent, type ReactNode, useState } from 'react';
import {
  Alert,
  Button,
  type ButtonProps,
  Field,
  Input,
  Select,
  Textarea,
  useToast,
} from '@servora/ui';
import { ApiError, api, errorMessage, newIdempotencyKey } from '@/lib/api';
import { humanize, nairaToKobo } from '@/lib/format';
import { Dialog } from './dialog';

export type ActionField =
  | {
      name: string;
      label: string;
      type: 'text' | 'textarea';
      required?: boolean;
      minLength?: number;
      maxLength?: number;
      hint?: string;
      initial?: string;
    }
  | {
      name: string;
      label: string;
      type: 'naira';
      required?: boolean;
      hint?: string;
      initial?: string;
    }
  | {
      name: string;
      label: string;
      type: 'number';
      required?: boolean;
      hint?: string;
      min?: number;
      max?: number;
      initial?: string;
    }
  | {
      name: string;
      label: string;
      type: 'select';
      options: ReadonlyArray<string | { value: string; label: string }>;
      required?: boolean;
      hint?: string;
      initial?: string;
    }
  | { name: string; label: string; type: 'checkbox'; required?: boolean; hint?: string };

type Values = Record<string, string | boolean>;

/**
 * A button that opens a confirmation dialog, collects any inputs (a reason, an amount…), calls
 * the API and refreshes the page's data. Sensitive endpoints trigger the step-up prompt on their
 * own (see StepUpProvider). `danger` makes both buttons red for destructive actions.
 */
export function ActionButton({
  label,
  title,
  description,
  path,
  method = 'POST',
  fields = [],
  body,
  confirmLabel,
  success,
  danger,
  variant,
  size = 'sm',
  idempotent,
  invalidate = [],
  onDone,
  disabled,
}: {
  label: string;
  title?: string;
  description?: ReactNode;
  /** The endpoint, or a function of the collected values when it depends on them. */
  path: string | ((v: Values) => string);
  /** GET sends the collected values as the query string (e.g. a download reason). */
  method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  fields?: ActionField[];
  /** Builds the request body from the collected values (default: the values as entered). */
  body?: (v: Values) => unknown;
  confirmLabel?: string;
  success?: string | ((res: unknown) => string);
  danger?: boolean;
  variant?: ButtonProps['variant'];
  size?: ButtonProps['size'];
  idempotent?: boolean;
  /** Query keys to refresh afterwards (prefix match). */
  invalidate?: unknown[][];
  onDone?: (res: unknown) => void;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [values, setValues] = useState<Values>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [key, setKey] = useState('');
  const qc = useQueryClient();
  const toast = useToast();

  const start = () => {
    const init: Values = {};
    for (const f of fields) init[f.name] = f.type === 'checkbox' ? false : (f.initial ?? '');
    setValues(init);
    setErrors({});
    setError(null);
    setKey(newIdempotencyKey());
    setOpen(true);
  };

  function validate(): Values | null {
    const out: Values = {};
    const errs: Record<string, string> = {};
    for (const f of fields) {
      const v = values[f.name];
      if (f.type === 'checkbox') {
        if (f.required && v !== true) errs[f.name] = 'Required';
        out[f.name] = v === true;
        continue;
      }
      const s = String(v ?? '').trim();
      if (!s) {
        if (f.required) errs[f.name] = 'Required';
        continue;
      }
      if (f.type === 'naira') {
        const k = nairaToKobo(s);
        if (k === null) errs[f.name] = 'Enter an amount in naira, e.g. 1500 or 1500.50';
        else out[f.name] = k;
      } else if (f.type === 'number') {
        const n = Number(s);
        if (!Number.isFinite(n)) errs[f.name] = 'Enter a number';
        else if (f.min !== undefined && n < f.min) errs[f.name] = `At least ${f.min}`;
        else if (f.max !== undefined && n > f.max) errs[f.name] = `At most ${f.max}`;
        else out[f.name] = s;
      } else if (
        (f.type === 'text' || f.type === 'textarea') &&
        f.minLength &&
        s.length < f.minLength
      ) {
        errs[f.name] = `At least ${f.minLength} characters`;
      } else out[f.name] = s;
    }
    setErrors(errs);
    return Object.keys(errs).length ? null : out;
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    const v = validate();
    if (!v) return;
    setBusy(true);
    setError(null);
    try {
      const payload = body ? body(v) : fields.length ? v : undefined;
      const res = await api<unknown>(typeof path === 'function' ? path(v) : path, {
        method,
        ...(payload === undefined
          ? {}
          : method === 'GET'
            ? { query: payload as Record<string, string> }
            : { body: payload }),
        ...(idempotent ? { idempotencyKey: key } : {}),
      });
      setOpen(false);
      toast(typeof success === 'function' ? success(res) : (success ?? 'Done'), 'success');
      await Promise.all(invalidate.map((k) => qc.invalidateQueries({ queryKey: k })));
      onDone?.(res);
    } catch (err) {
      if (err instanceof ApiError && err.fieldErrors.length) {
        const fe: Record<string, string> = {};
        for (const f of err.fieldErrors) fe[f.path.split('.').pop() ?? f.path] = f.message;
        setErrors(fe);
        const known = fields.some((f) => fe[f.name]);
        setError(known ? null : errorMessage(err));
      } else if (err instanceof ApiError && err.code === 'STEP_UP_REQUIRED') {
        setError('This action needs your authentication code. Try again and enter the code.');
      } else setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  const set = (name: string, v: string | boolean) => setValues((s) => ({ ...s, [name]: v }));

  return (
    <>
      <Button
        size={size}
        variant={variant ?? (danger ? 'danger' : 'secondary')}
        onClick={start}
        disabled={disabled}
      >
        {label}
      </Button>
      <Dialog
        open={open}
        title={title ?? label}
        description={description}
        onClose={() => !busy && setOpen(false)}
        wide={fields.length > 3}
      >
        <form method="post" onSubmit={(e) => void submit(e)} className="grid gap-4" noValidate>
          {error ? <Alert tone="danger">{error}</Alert> : null}
          {fields.map((f) =>
            f.type === 'checkbox' ? (
              <label key={f.name} className="flex items-start gap-3 text-sm">
                <input
                  type="checkbox"
                  className="mt-0.5 size-5 accent-[var(--primary)]"
                  checked={values[f.name] === true}
                  onChange={(e) => set(f.name, e.target.checked)}
                  aria-invalid={errors[f.name] ? true : undefined}
                />
                <span>
                  {f.label}
                  {errors[f.name] ? (
                    <span className="block font-medium text-danger">{errors[f.name]}</span>
                  ) : null}
                </span>
              </label>
            ) : (
              <Field
                key={f.name}
                label={`${f.label}${f.required ? '' : ' (optional)'}`}
                hint={f.hint}
                error={errors[f.name]}
              >
                {(p) =>
                  f.type === 'textarea' ? (
                    <Textarea
                      {...p}
                      value={String(values[f.name] ?? '')}
                      maxLength={f.maxLength ?? 1000}
                      onChange={(e) => set(f.name, e.target.value)}
                    />
                  ) : f.type === 'select' ? (
                    <Select
                      {...p}
                      value={String(values[f.name] ?? '')}
                      onChange={(e) => set(f.name, e.target.value)}
                    >
                      <option value="">Choose…</option>
                      {f.options.map((o) =>
                        typeof o === 'string' ? (
                          <option key={o} value={o}>
                            {humanize(o)}
                          </option>
                        ) : (
                          <option key={o.value} value={o.value}>
                            {o.label}
                          </option>
                        ),
                      )}
                    </Select>
                  ) : (
                    <Input
                      {...p}
                      inputMode={f.type === 'naira' || f.type === 'number' ? 'decimal' : undefined}
                      value={String(values[f.name] ?? '')}
                      maxLength={f.type === 'text' ? (f.maxLength ?? 200) : 20}
                      onChange={(e) => set(f.name, e.target.value)}
                    />
                  )
                }
              </Field>
            ),
          )}
          <div className="flex justify-end gap-2">
            <Button
              type="button"
              variant="secondary"
              onClick={() => setOpen(false)}
              disabled={busy}
            >
              Cancel
            </Button>
            <Button type="submit" variant={danger ? 'danger' : 'primary'} loading={busy}>
              {confirmLabel ?? label}
            </Button>
          </div>
        </form>
      </Dialog>
    </>
  );
}

/** Standard "reason" input used by most status changes. */
export const reasonField = (label = 'Reason', minLength = 5): ActionField => ({
  name: 'reason',
  label,
  type: 'textarea',
  required: true,
  minLength,
  maxLength: 500,
  hint: 'Recorded in the audit log.',
});
