/** Shared HTTP helper for gateway adapters: timeouts, JSON parsing, error classification. */
export class GatewayHttpError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly body: unknown,
  ) {
    super(message);
    this.name = 'GatewayHttpError';
  }
}

export async function requestJson(
  fetchImpl: typeof fetch,
  url: URL,
  init: RequestInit & { timeoutMs?: number },
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetchImpl(url, {
    ...init,
    signal: AbortSignal.timeout(init.timeoutMs ?? 15_000),
  });
  const text = await res.text();
  let body: Record<string, unknown>;
  try {
    body = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    throw new GatewayHttpError(
      `Unparseable gateway response (HTTP ${res.status})`,
      res.status,
      null,
    );
  }
  if (res.status >= 500)
    throw new GatewayHttpError(`Gateway error HTTP ${res.status}`, res.status, body);
  return { status: res.status, body };
}

export function obj(v: unknown): Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};
}

export function str(v: unknown): string | undefined {
  return typeof v === 'string' ? v : typeof v === 'number' ? String(v) : undefined;
}

/** Integer kobo from a JSON number/string that must already be kobo. */
export function intKobo(v: unknown): bigint | undefined {
  if (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0) return BigInt(v);
  if (typeof v === 'string' && /^\d+$/.test(v)) return BigInt(v);
  return undefined;
}
