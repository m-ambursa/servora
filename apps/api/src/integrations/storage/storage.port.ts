/** Port for document storage (ADR-0015). Keys never contain names or other personal data. */
export interface PresignedUpload {
  url: string;
  method: 'PUT';
  /** Headers the client must send exactly (they are part of the signature). */
  headers: Record<string, string>;
  expiresAt: Date;
}

export interface StoredObject {
  sizeBytes: number;
  contentType: string | null;
}

export interface ObjectStorage {
  readonly name: string;
  presignUpload(
    key: string,
    opts: { contentType: string; contentLength: number; expiresInSeconds: number },
  ): Promise<PresignedUpload>;
  presignDownload(
    key: string,
    opts: { filename: string; contentType: string; expiresInSeconds: number },
  ): Promise<{ url: string; expiresAt: Date }>;
  /** null when the object does not exist. */
  head(key: string): Promise<StoredObject | null>;
  /** Whole object (uploads are capped at a few MB). Throws if larger than `maxBytes`. */
  get(key: string, maxBytes: number): Promise<Buffer>;
  put(key: string, body: Buffer, contentType: string): Promise<void>;
  /** Idempotent: deleting a missing object succeeds. */
  delete(key: string): Promise<void>;
}

export const OBJECT_STORAGE = Symbol('OBJECT_STORAGE');

export class StorageError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'StorageError';
  }
}

/** RFC 6266 attachment header with an ASCII fallback and a UTF-8 filename*. */
export function attachmentDisposition(filename: string): string {
  const ascii = filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}
