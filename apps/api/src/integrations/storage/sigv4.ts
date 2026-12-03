import { createHash, createHmac } from 'node:crypto';

/**
 * AWS Signature Version 4 for S3-compatible storage (AWS S3, Cloudflare R2, MinIO, DigitalOcean
 * Spaces...). Hand-written to avoid pulling the AWS SDK into the API for five calls; checked
 * against the worked examples in the AWS S3 documentation (see sigv4.spec.ts).
 */

export interface Credentials {
  accessKeyId: string;
  secretAccessKey: string;
  region: string;
  service?: string;
}

export const UNSIGNED_PAYLOAD = 'UNSIGNED-PAYLOAD';
export const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

/** RFC 3986 encoding as SigV4 requires (encodeURIComponent leaves !'()* unescaped). */
export function rfc3986(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/** Each path segment encoded, slashes kept. */
export function canonicalPath(path: string): string {
  return path
    .split('/')
    .map((segment) => rfc3986(segment))
    .join('/');
}

export function sha256Hex(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

function hmac(key: Buffer | string, data: string): Buffer {
  return createHmac('sha256', key).update(data, 'utf8').digest();
}

export function amzDate(date: Date): string {
  return date.toISOString().replace(/[:-]|\.\d{3}/g, '');
}

function scope(creds: Credentials, date: string): string {
  return `${date.slice(0, 8)}/${creds.region}/${creds.service ?? 's3'}/aws4_request`;
}

function signingKey(creds: Credentials, date: string): Buffer {
  const kDate = hmac(`AWS4${creds.secretAccessKey}`, date.slice(0, 8));
  const kRegion = hmac(kDate, creds.region);
  const kService = hmac(kRegion, creds.service ?? 's3');
  return hmac(kService, 'aws4_request');
}

function canonicalQuery(params: Record<string, string>): string {
  return Object.keys(params)
    .sort()
    .map((k) => `${rfc3986(k)}=${rfc3986(params[k]!)}`)
    .join('&');
}

function canonicalHeaders(headers: Record<string, string>): { block: string; signed: string } {
  const entries = Object.entries(headers)
    .map(([k, v]) => [k.toLowerCase(), v.trim().replace(/\s+/g, ' ')] as const)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return {
    block: entries.map(([k, v]) => `${k}:${v}\n`).join(''),
    signed: entries.map(([k]) => k).join(';'),
  };
}

function signature(
  creds: Credentials,
  date: string,
  method: string,
  path: string,
  query: string,
  headers: { block: string; signed: string },
  payloadHash: string,
): string {
  const canonicalRequest = [
    method,
    canonicalPath(path),
    query,
    headers.block,
    headers.signed,
    payloadHash,
  ].join('\n');
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    date,
    scope(creds, date),
    sha256Hex(canonicalRequest),
  ].join('\n');
  return createHmac('sha256', signingKey(creds, date)).update(stringToSign).digest('hex');
}

export interface PresignInput {
  method: 'GET' | 'PUT' | 'HEAD' | 'DELETE';
  /** Origin including scheme, e.g. https://bucket.s3.eu-west-2.amazonaws.com */
  origin: string;
  /** Absolute path, e.g. /key or /bucket/key for path-style endpoints. */
  path: string;
  /** Headers the client MUST send with exactly these values (always includes host). */
  headers?: Record<string, string>;
  /** Extra query parameters (e.g. response-content-disposition). */
  query?: Record<string, string>;
  expiresInSeconds: number;
  now?: Date;
}

/** Query-string authentication: a URL anyone can use until it expires. */
export function presignUrl(creds: Credentials, input: PresignInput): string {
  const url = new URL(input.origin);
  const date = amzDate(input.now ?? new Date());
  const headers = canonicalHeaders({ host: url.host, ...input.headers });
  const params: Record<string, string> = {
    ...input.query,
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': `${creds.accessKeyId}/${scope(creds, date)}`,
    'X-Amz-Date': date,
    'X-Amz-Expires': String(input.expiresInSeconds),
    'X-Amz-SignedHeaders': headers.signed,
  };
  const query = canonicalQuery(params);
  const sig = signature(creds, date, input.method, input.path, query, headers, UNSIGNED_PAYLOAD);
  return `${url.origin}${canonicalPath(input.path)}?${query}&X-Amz-Signature=${sig}`;
}

export interface SignRequestInput {
  method: string;
  origin: string;
  path: string;
  query?: Record<string, string>;
  headers?: Record<string, string>;
  payloadHash: string;
  now?: Date;
}

/** Header authentication for server-to-storage calls. Returns the headers to send. */
export function signRequest(creds: Credentials, input: SignRequestInput): Record<string, string> {
  const url = new URL(input.origin);
  const date = amzDate(input.now ?? new Date());
  const all: Record<string, string> = {
    host: url.host,
    ...input.headers,
    'x-amz-content-sha256': input.payloadHash,
    'x-amz-date': date,
  };
  const headers = canonicalHeaders(all);
  const query = canonicalQuery(input.query ?? {});
  const sig = signature(creds, date, input.method, input.path, query, headers, input.payloadHash);
  const { host: _host, ...rest } = all;
  return {
    ...rest,
    authorization:
      `AWS4-HMAC-SHA256 Credential=${creds.accessKeyId}/${scope(creds, date)}, ` +
      `SignedHeaders=${headers.signed}, Signature=${sig}`,
  };
}
