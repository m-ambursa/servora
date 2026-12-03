/**
 * Same-origin API client. Cookies carry the session; mutating requests send the CSRF token
 * (double-submit). An expired access token is refreshed once, transparently.
 */
export interface FieldError {
  path: string;
  message: string;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly fieldErrors: FieldError[] = [],
    readonly correlationId?: string,
  ) {
    super(message);
  }
}

export interface Paginated<T> {
  data: T[];
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
}

const BASE = '/api/v1';
let csrfToken: string | null = null;
let refreshing: Promise<boolean> | null = null;

export function setCsrfToken(token: string | null | undefined) {
  csrfToken = token ?? null;
}

async function ensureCsrf(): Promise<string | null> {
  if (csrfToken) return csrfToken;
  try {
    const res = await fetch(`${BASE}/auth/csrf`, { credentials: 'same-origin', cache: 'no-store' });
    if (res.ok) csrfToken = ((await res.json()) as { csrfToken: string | null }).csrfToken;
  } catch {
    /* offline: the request itself will report the error */
  }
  return csrfToken;
}

async function refresh(): Promise<boolean> {
  refreshing ??= (async () => {
    const token = await ensureCsrf();
    if (!token) return false;
    const res = await fetch(`${BASE}/auth/refresh`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': token },
      body: '{}',
    });
    if (!res.ok) {
      csrfToken = null;
      return false;
    }
    setCsrfToken(((await res.json()) as { csrfToken?: string }).csrfToken);
    return true;
  })().finally(() => {
    refreshing = null;
  });
  return refreshing;
}

export function newIdempotencyKey(): string {
  return crypto.randomUUID();
}

interface Options {
  method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  body?: unknown;
  idempotencyKey?: string;
  query?: Record<string, string | number | undefined>;
}

async function toError(res: Response): Promise<ApiError> {
  let body: Record<string, unknown> = {};
  try {
    body = (await res.json()) as Record<string, unknown>;
  } catch {
    /* non-JSON error */
  }
  const message =
    typeof body.detail === 'string'
      ? body.detail
      : res.status >= 500
        ? 'Something went wrong on our side. Please try again.'
        : 'The request could not be completed.';
  return new ApiError(
    res.status,
    typeof body.code === 'string' ? body.code : `HTTP_${res.status}`,
    message,
    Array.isArray(body.errors) ? (body.errors as FieldError[]) : [],
    typeof body.correlationId === 'string' ? body.correlationId : undefined,
  );
}

export async function api<T>(path: string, opts: Options = {}, retried = false): Promise<T> {
  const method = opts.method ?? 'GET';
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  if (method !== 'GET') {
    const token = await ensureCsrf();
    if (token) headers['X-CSRF-Token'] = token;
  }
  if (opts.idempotencyKey) headers['Idempotency-Key'] = opts.idempotencyKey;
  const qs = opts.query
    ? `?${new URLSearchParams(
        Object.entries(opts.query)
          .filter(([, v]) => v !== undefined && v !== '')
          .map(([k, v]) => [k, String(v)]),
      ).toString()}`
    : '';
  let res: Response;
  try {
    res = await fetch(`${BASE}${path}${qs}`, {
      method,
      headers,
      credentials: 'same-origin',
      cache: 'no-store',
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    });
  } catch {
    throw new ApiError(
      0,
      'NETWORK_ERROR',
      'You appear to be offline. Check your connection and try again.',
    );
  }
  if (res.status === 401 && !retried && !path.startsWith('/auth/')) {
    if (await refresh()) return api<T>(path, opts, true);
  }
  if (!res.ok) throw await toError(res);
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

/** Applies server-side field errors to a react-hook-form instance; returns true if any matched. */
export function applyFieldErrors(
  err: unknown,
  setError: (name: never, e: { type: string; message: string }) => void,
  fields: readonly string[],
): boolean {
  if (!(err instanceof ApiError)) return false;
  let matched = false;
  for (const fe of err.fieldErrors) {
    const name = fe.path.split('.').pop() ?? fe.path;
    if (fields.includes(name)) {
      setError(name as never, { type: 'server', message: fe.message });
      matched = true;
    }
  }
  return matched;
}

export function errorMessage(err: unknown): string {
  // Validation-style failures carry the useful text in the field errors.
  if (err instanceof ApiError && err.fieldErrors.length > 0) {
    const details = err.fieldErrors.map((f) =>
      /[.!?]$/.test(f.message) ? f.message : `${f.message}.`,
    );
    return err.code === 'VALIDATION_FAILED'
      ? details.join(' ')
      : `${err.message} ${details.join(' ')}`;
  }
  if (err instanceof ApiError) return err.message;
  return 'Something went wrong. Please try again.';
}
