import { createHmac, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import {
  attachmentDisposition,
  type ObjectStorage,
  type PresignedUpload,
  StorageError,
  type StoredObject,
} from './storage.port.js';

/** Route served by LocalStorageController. */
export const LOCAL_STORAGE_ROUTE = 'storage/local';

const KEY_PATTERN = /^[a-z0-9][a-z0-9/_-]{0,200}$/;

export interface LocalGrant {
  /** Object key. */
  k: string;
  op: 'put' | 'get';
  /** Expiry, epoch seconds. */
  exp: number;
  /** put: required content type and exact length. get: response type and filename. */
  ct: string;
  len?: number;
  fn?: string;
}

/**
 * Development/test storage on the local disk, with HMAC-signed, expiring URLs served by the API
 * itself so the whole upload flow (presign → PUT → complete → scan → download) runs without S3.
 * Refused outside development/test, like every other stand-in adapter (ADR-0006).
 */
export class LocalObjectStorage implements ObjectStorage {
  readonly name = 'local';
  private readonly root: string;

  constructor(
    root: string,
    private readonly publicBaseUrl: string,
    private readonly key: Buffer,
  ) {
    this.root = resolve(root);
  }

  private path(key: string): string {
    if (!KEY_PATTERN.test(key) || key.includes('..')) throw new StorageError('Invalid key');
    return join(this.root, key);
  }

  sign(grant: LocalGrant): string {
    const body = Buffer.from(JSON.stringify(grant)).toString('base64url');
    const mac = createHmac('sha256', this.key).update(body).digest('base64url');
    return `${body}.${mac}`;
  }

  /** Verified grant, or null when tampered with or expired. */
  verify(token: string, now = Date.now()): LocalGrant | null {
    const [body, mac] = token.split('.');
    if (!body || !mac) return null;
    const expected = createHmac('sha256', this.key).update(body).digest();
    const given = Buffer.from(mac, 'base64url');
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
    try {
      const grant = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as LocalGrant;
      return grant.exp * 1000 > now ? grant : null;
    } catch {
      return null;
    }
  }

  private url(grant: LocalGrant): string {
    return `${this.publicBaseUrl.replace(/\/$/, '')}/api/v1/${LOCAL_STORAGE_ROUTE}/${this.sign(grant)}`;
  }

  presignUpload(
    key: string,
    opts: { contentType: string; contentLength: number; expiresInSeconds: number },
  ): Promise<PresignedUpload> {
    this.path(key);
    const exp = Math.floor(Date.now() / 1000) + opts.expiresInSeconds;
    return Promise.resolve({
      url: this.url({ k: key, op: 'put', exp, ct: opts.contentType, len: opts.contentLength }),
      method: 'PUT',
      headers: { 'content-type': opts.contentType },
      expiresAt: new Date(exp * 1000),
    });
  }

  presignDownload(
    key: string,
    opts: { filename: string; contentType: string; expiresInSeconds: number },
  ): Promise<{ url: string; expiresAt: Date }> {
    this.path(key);
    const exp = Math.floor(Date.now() / 1000) + opts.expiresInSeconds;
    return Promise.resolve({
      url: this.url({ k: key, op: 'get', exp, ct: opts.contentType, fn: opts.filename }),
      expiresAt: new Date(exp * 1000),
    });
  }

  static disposition(filename: string): string {
    return attachmentDisposition(filename);
  }

  async head(key: string): Promise<StoredObject | null> {
    try {
      const s = await stat(this.path(key));
      return { sizeBytes: s.size, contentType: null };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
  }

  async get(key: string, maxBytes: number): Promise<Buffer> {
    const info = await this.head(key);
    if (!info) throw new StorageError('Object not found', 404);
    if (info.sizeBytes > maxBytes) throw new StorageError('Object larger than allowed');
    return readFile(this.path(key));
  }

  async put(key: string, body: Buffer): Promise<void> {
    const file = this.path(key);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, body);
  }

  async delete(key: string): Promise<void> {
    await rm(this.path(key), { force: true });
  }
}
