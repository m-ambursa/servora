import {
  attachmentDisposition,
  type ObjectStorage,
  type PresignedUpload,
  StorageError,
  type StoredObject,
} from './storage.port.js';
import {
  canonicalPath,
  type Credentials,
  EMPTY_SHA256,
  presignUrl,
  sha256Hex,
  signRequest,
} from './sigv4.js';

export interface S3Config {
  bucket: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** Custom endpoint (R2, MinIO, Spaces). Default: AWS S3 for the region. */
  endpoint?: string;
  /** Path-style addressing (https://endpoint/bucket/key); needed by MinIO. */
  forcePathStyle: boolean;
  /** Server-side encryption for objects we write: AES256 or aws:kms (with kmsKeyId). */
  sse?: 'AES256' | 'aws:kms';
  kmsKeyId?: string;
  timeoutMs?: number;
}

/** S3-compatible object storage over plain fetch + SigV4. */
export class S3ObjectStorage implements ObjectStorage {
  readonly name = 's3';
  private readonly creds: Credentials;

  constructor(private readonly config: S3Config) {
    this.creds = {
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
      region: config.region,
    };
  }

  private target(key: string): { origin: string; path: string } {
    const endpoint = new URL(
      this.config.endpoint ?? `https://s3.${this.config.region}.amazonaws.com`,
    );
    if (this.config.forcePathStyle) {
      return { origin: endpoint.origin, path: `/${this.config.bucket}/${key}` };
    }
    return {
      origin: `${endpoint.protocol}//${this.config.bucket}.${endpoint.host}`,
      path: `/${key}`,
    };
  }

  private sseHeaders(): Record<string, string> {
    if (!this.config.sse) return {};
    return {
      'x-amz-server-side-encryption': this.config.sse,
      ...(this.config.sse === 'aws:kms' && this.config.kmsKeyId
        ? { 'x-amz-server-side-encryption-aws-kms-key-id': this.config.kmsKeyId }
        : {}),
    };
  }

  presignUpload(
    key: string,
    opts: { contentType: string; contentLength: number; expiresInSeconds: number },
  ): Promise<PresignedUpload> {
    const { origin, path } = this.target(key);
    // Content type and exact length are signed: the URL cannot be used for another file.
    const headers = {
      'content-type': opts.contentType,
      'content-length': String(opts.contentLength),
      ...this.sseHeaders(),
    };
    const url = presignUrl(this.creds, {
      method: 'PUT',
      origin,
      path,
      headers,
      expiresInSeconds: opts.expiresInSeconds,
    });
    // Browsers set Content-Length themselves; it is still checked by the storage signature.
    const { 'content-length': _len, ...clientHeaders } = headers;
    return Promise.resolve({
      url,
      method: 'PUT',
      headers: clientHeaders,
      expiresAt: new Date(Date.now() + opts.expiresInSeconds * 1000),
    });
  }

  presignDownload(
    key: string,
    opts: { filename: string; contentType: string; expiresInSeconds: number },
  ): Promise<{ url: string; expiresAt: Date }> {
    const { origin, path } = this.target(key);
    const url = presignUrl(this.creds, {
      method: 'GET',
      origin,
      path,
      query: {
        'response-content-disposition': attachmentDisposition(opts.filename),
        'response-content-type': opts.contentType,
      },
      expiresInSeconds: opts.expiresInSeconds,
    });
    return Promise.resolve({
      url,
      expiresAt: new Date(Date.now() + opts.expiresInSeconds * 1000),
    });
  }

  private async call(
    method: string,
    key: string,
    body?: Buffer,
    headers: Record<string, string> = {},
  ): Promise<Response> {
    const { origin, path } = this.target(key);
    const signed = signRequest(this.creds, {
      method,
      origin,
      path,
      headers,
      payloadHash: body ? sha256Hex(body) : EMPTY_SHA256,
    });
    try {
      return await fetch(`${origin}${canonicalPath(path)}`, {
        method,
        headers: signed,
        body: body ? new Uint8Array(body) : undefined,
        signal: AbortSignal.timeout(this.config.timeoutMs ?? 30_000),
      });
    } catch (err) {
      throw new StorageError(`Storage ${method} failed: ${(err as Error).message}`);
    }
  }

  async head(key: string): Promise<StoredObject | null> {
    const res = await this.call('HEAD', key);
    if (res.status === 404) return null;
    if (!res.ok) throw new StorageError(`Storage HEAD returned ${res.status}`, res.status);
    return {
      sizeBytes: Number(res.headers.get('content-length') ?? '0'),
      contentType: res.headers.get('content-type'),
    };
  }

  async get(key: string, maxBytes: number): Promise<Buffer> {
    const res = await this.call('GET', key);
    if (!res.ok) throw new StorageError(`Storage GET returned ${res.status}`, res.status);
    const declared = Number(res.headers.get('content-length') ?? '0');
    if (declared > maxBytes) throw new StorageError('Object larger than allowed');
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > maxBytes) throw new StorageError('Object larger than allowed');
    return buf;
  }

  async put(key: string, body: Buffer, contentType: string): Promise<void> {
    const res = await this.call('PUT', key, body, {
      'content-type': contentType,
      ...this.sseHeaders(),
    });
    if (!res.ok) throw new StorageError(`Storage PUT returned ${res.status}`, res.status);
  }

  async delete(key: string): Promise<void> {
    const res = await this.call('DELETE', key);
    if (!res.ok && res.status !== 404)
      throw new StorageError(`Storage DELETE returned ${res.status}`, res.status);
  }
}
