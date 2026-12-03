import { createHash, randomUUID } from 'node:crypto';
import { HttpStatus, Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import {
  type DocumentCategory,
  documentRequirements,
  MAX_UPLOAD_BYTES,
  type UploadMimeType,
} from '@servora/shared';
import { AppConfig } from '../../common/config/app-config.js';
import { AppError } from '../../common/errors/app-error.js';
import { JobRegistry, type JobContext } from '../../common/jobs/job-registry.js';
import { JobsService } from '../../common/jobs/jobs.service.js';
import { OutboxService } from '../../common/jobs/outbox.service.js';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import type { Document, ServiceRequest } from '../../generated/prisma/client.js';
import { MALWARE_SCANNER, type MalwareScanner } from '../../integrations/scanner/scanner.port.js';
import { OBJECT_STORAGE, type ObjectStorage } from '../../integrations/storage/storage.port.js';
import { AuditService } from '../audit/audit.service.js';
import {
  type Actor,
  actorType,
  CUSTOMER_EDITABLE,
  PARTNER_ACTIVE,
  TERMINAL_STATUSES,
} from './actor.js';
import { safeFilename, sniffMimeType } from './file-type.js';

/** Documents a request may hold at once; keeps a runaway client from filling the bucket. */
const MAX_DOCUMENTS_PER_REQUEST = 30;
/** Unfinished uploads are removed this long after their upload URL expired. */
const ABANDONED_GRACE_MS = 15 * 60_000;
const SCAN_ATTEMPTS = 5;

/** Results produced by partners/staff; customers cannot upload these. */
const OUTPUT_CATEGORIES: readonly DocumentCategory[] = [
  'CERTIFICATE',
  'AFFIDAVIT_FINAL',
  'RECEIPT',
];

export type DocumentState = 'UPLOADING' | 'SCANNING' | 'READY' | 'REJECTED';

export function documentState(d: Document): DocumentState {
  if (d.scanStatus === 'INFECTED' || d.scanStatus === 'FAILED') return 'REJECTED';
  if (!d.uploadedAt) return 'UPLOADING';
  return d.scanStatus === 'CLEAN' ? 'READY' : 'SCANNING';
}

export function documentDto(d: Document) {
  const state = documentState(d);
  return {
    id: d.id,
    category: d.category,
    filename: d.originalFilename,
    mimeType: d.mimeType,
    sizeBytes: d.sizeBytes === null ? null : Number(d.sizeBytes),
    visibility: d.visibility,
    state,
    rejectionReason:
      d.scanStatus === 'INFECTED'
        ? 'This file failed our security check and was deleted. Please upload a clean copy.'
        : d.scanStatus === 'FAILED'
          ? 'We could not check this file. Please upload it again.'
          : null,
    uploadedAt: d.uploadedAt,
    createdAt: d.createdAt,
  };
}

/**
 * Request documents (ADR-0015):
 * 1. `createUpload` validates type/size/category, records a pending row and returns a presigned
 *    PUT URL into the quarantine prefix.
 * 2. `complete` checks the stored object (exists, exact size, real file type from its bytes),
 *    hashes it and queues a malware scan. Anything wrong removes the object and the row.
 * 3. The scan job moves clean files out of quarantine; infected files are deleted at once and
 *    the row is kept (soft-deleted) as the audit record.
 * 4. Downloads are short-lived presigned URLs, issued only to the owner, the assigned partner or
 *    permitted staff, and every issuance is written to the audit log.
 * Abandoned uploads (URL expired, never completed) are swept with their objects.
 */
@Injectable()
export class DocumentsService implements OnModuleInit {
  private readonly logger = new Logger(DocumentsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly registry: JobRegistry,
    private readonly jobs: JobsService,
    private readonly outbox: OutboxService,
    private readonly audit: AuditService,
    private readonly config: AppConfig,
    @Inject(OBJECT_STORAGE) private readonly storage: ObjectStorage,
    @Inject(MALWARE_SCANNER) private readonly scanner: MalwareScanner,
  ) {}

  onModuleInit(): void {
    this.registry.register<{ documentId: string }>({
      topic: 'document.scan',
      queue: 'documents',
      attempts: SCAN_ATTEMPTS,
      backoffMs: 15_000,
      handler: (p, ctx) => this.scan(p.documentId, ctx),
      onExhausted: (p, err) => this.scanFailed(p.documentId, err.message),
    });
    this.registry.register({
      topic: 'documents.sweep',
      queue: 'maintenance',
      attempts: 1,
      handler: () => this.sweepAbandoned().then(() => undefined),
    });
    this.jobs.registerSchedule({
      id: 'documents-sweep',
      topic: 'documents.sweep',
      everyMs: this.config.get('SWEEPER_INTERVAL_SECONDS') * 1000,
    });
  }

  // ── Access ──

  /** Throws unless `actor` may see this request's documents. */
  async assertCanRead(actor: Actor, request: ServiceRequest): Promise<void> {
    if (actor.kind === 'staff') return; // Permission checked by the controller.
    if (actor.kind === 'customer') {
      if (request.userId !== actor.userId) throw notFound();
      return;
    }
    const assignment = await this.prisma.partnerAssignment.findFirst({
      where: { serviceRequestId: request.id, partnerId: actor.partnerId, status: 'ACCEPTED' },
    });
    if (!assignment) throw notFound();
  }

  private async assertCanUpload(
    actor: Actor,
    request: ServiceRequest,
    category: DocumentCategory,
  ): Promise<void> {
    await this.assertCanRead(actor, request);
    if (TERMINAL_STATUSES.includes(request.status))
      throw AppError.conflict('REQUEST_CLOSED', 'This request is closed.');
    if (actor.kind === 'customer') {
      if (!CUSTOMER_EDITABLE.includes(request.status))
        throw AppError.conflict(
          'REQUEST_LOCKED',
          'Documents cannot be changed while your request is being processed.',
        );
      const allowed = new Set<DocumentCategory>([
        ...documentRequirements(request.type).map((r) => r.category),
        'OTHER',
        'PROOF_OF_ADDRESS',
      ]);
      if (!allowed.has(category) || OUTPUT_CATEGORIES.includes(category))
        throw AppError.validation([
          { path: 'category', message: 'This document type is not needed for this request' },
        ]);
    }
    if (actor.kind === 'partner' && !PARTNER_ACTIVE.includes(request.status))
      throw AppError.conflict('REQUEST_NOT_IN_PROGRESS', 'Accept the assignment first.');
  }

  // ── Upload ──

  async createUpload(
    actor: Actor,
    request: ServiceRequest,
    input: {
      category: DocumentCategory;
      filename: string;
      mimeType: UploadMimeType;
      sizeBytes: number;
      visibility?: 'CUSTOMER' | 'STAFF_ONLY';
    },
  ) {
    await this.assertCanUpload(actor, request, input.category);
    const live = await this.prisma.document.count({
      where: { serviceRequestId: request.id, deletedAt: null },
    });
    if (live >= MAX_DOCUMENTS_PER_REQUEST)
      throw AppError.conflict(
        'TOO_MANY_DOCUMENTS',
        'This request has too many documents. Remove some before adding more.',
      );
    const id = randomUUID();
    const ttl = this.config.get('UPLOAD_URL_TTL_SECONDS');
    const key = `quarantine/${request.id}/${id}`;
    const upload = await this.storage.presignUpload(key, {
      contentType: input.mimeType,
      contentLength: input.sizeBytes,
      expiresInSeconds: ttl,
    });
    const doc = await this.prisma.document.create({
      data: {
        id,
        ownerUserId: request.userId,
        serviceRequestId: request.id,
        category: input.category,
        storageKey: key,
        originalFilename: safeFilename(input.filename, input.mimeType),
        mimeType: input.mimeType,
        sizeBytes: BigInt(input.sizeBytes),
        visibility: actor.kind === 'customer' ? 'CUSTOMER' : (input.visibility ?? 'CUSTOMER'),
        uploadedById: actor.userId,
        uploadExpiresAt: upload.expiresAt,
      },
    });
    return {
      document: documentDto(doc),
      upload: { url: upload.url, method: upload.method, headers: upload.headers },
      expiresAt: upload.expiresAt,
    };
  }

  /** Called by the client after its PUT succeeded. */
  async complete(actor: Actor, request: ServiceRequest, documentId: string) {
    await this.assertCanRead(actor, request);
    const doc = await this.prisma.document.findFirst({
      where: { id: documentId, serviceRequestId: request.id, deletedAt: null },
    });
    if (!doc || (actor.kind !== 'staff' && doc.uploadedById !== actor.userId)) throw notFound();
    if (doc.uploadedAt) return documentDto(doc); // Already completed: idempotent.

    const expired = doc.uploadExpiresAt !== null && doc.uploadExpiresAt < new Date();
    const stored = await this.storage.head(doc.storageKey);
    if (!stored) {
      if (expired) {
        await this.discard(doc);
        throw new AppError(
          'UPLOAD_EXPIRED',
          'The upload link expired before the file arrived. Please upload it again.',
          HttpStatus.GONE,
        );
      }
      throw AppError.conflict(
        'UPLOAD_NOT_FOUND',
        'We have not received the file yet. Upload it, then try again.',
      );
    }
    const reject = async (code: string, message: string): Promise<never> => {
      await this.discard(doc);
      throw new AppError(code, message, HttpStatus.UNPROCESSABLE_ENTITY);
    };
    if (stored.sizeBytes !== Number(doc.sizeBytes) || stored.sizeBytes > MAX_UPLOAD_BYTES)
      return reject('UPLOAD_SIZE_MISMATCH', 'The file size does not match. Please upload again.');
    const content = await this.storage.get(doc.storageKey, MAX_UPLOAD_BYTES);
    const actual = sniffMimeType(content);
    if (actual !== doc.mimeType)
      return reject(
        'FILE_TYPE_MISMATCH',
        'This file is not a valid PDF, JPG or PNG. Please upload a different file.',
      );

    const completed = await this.prisma.$transaction(async (tx) => {
      const res = await tx.document.updateMany({
        where: { id: doc.id, uploadedAt: null, deletedAt: null },
        data: {
          uploadedAt: new Date(),
          sizeBytes: BigInt(content.length),
          sha256: createHash('sha256').update(content).digest('hex'),
        },
      });
      if (res.count === 1)
        await this.outbox.add(tx, {
          topic: 'document.scan',
          dedupeKey: `document.scan:${doc.id}`,
          payload: { documentId: doc.id },
        });
      return tx.document.findUniqueOrThrow({ where: { id: doc.id } });
    });
    return documentDto(completed);
  }

  /** Customer removes one of their own documents while they can still edit the request. */
  async remove(actor: Actor, request: ServiceRequest, documentId: string): Promise<void> {
    await this.assertCanRead(actor, request);
    const doc = await this.prisma.document.findFirst({
      where: { id: documentId, serviceRequestId: request.id, deletedAt: null },
    });
    if (!doc || (actor.kind !== 'staff' && doc.uploadedById !== actor.userId)) throw notFound();
    if (actor.kind === 'customer' && !CUSTOMER_EDITABLE.includes(request.status))
      throw AppError.conflict(
        'REQUEST_LOCKED',
        'Documents cannot be changed while your request is being processed.',
      );
    if (!doc.uploadedAt) {
      await this.discard(doc);
      return;
    }
    await this.prisma.document.update({ where: { id: doc.id }, data: { deletedAt: new Date() } });
    await this.deleteObject(doc.storageKey);
    await this.audit.record({
      action: 'document.deleted',
      actorId: actor.userId,
      actorType: actorType(actor),
      entityType: 'document',
      entityId: doc.id,
      metadata: { serviceRequestId: request.id, category: doc.category },
    });
  }

  // ── Scanning ──

  async scan(documentId: string, ctx: JobContext = { attempt: 1, maxAttempts: 1 }): Promise<void> {
    const doc = await this.prisma.document.findUnique({ where: { id: documentId } });
    if (!doc || doc.scanStatus !== 'PENDING' || !doc.uploadedAt || doc.deletedAt) return;
    let verdict: Awaited<ReturnType<MalwareScanner['scan']>>;
    try {
      const content = await this.storage.get(doc.storageKey, MAX_UPLOAD_BYTES);
      verdict = await this.scanner.scan(content);
    } catch (err) {
      // No verdict is never a clean verdict: retry, and give up as FAILED.
      if (ctx.attempt >= ctx.maxAttempts) {
        await this.scanFailed(documentId, (err as Error).message);
        return;
      }
      throw err;
    }
    if (verdict.verdict === 'INFECTED') {
      await this.deleteObject(doc.storageKey);
      const updated = await this.prisma.document.updateMany({
        where: { id: doc.id, scanStatus: 'PENDING' },
        data: {
          scanStatus: 'INFECTED',
          scanDetail: verdict.signature?.slice(0, 200) ?? null,
          scannedAt: new Date(),
          deletedAt: new Date(),
        },
      });
      if (updated.count === 1)
        await this.audit.record({
          action: 'document.infected',
          actorType: 'SYSTEM',
          actorId: null,
          entityType: 'document',
          entityId: doc.id,
          metadata: {
            serviceRequestId: doc.serviceRequestId,
            signature: verdict.signature ?? null,
            scanner: this.scanner.name,
          },
        });
      return;
    }
    // Clean: copy out of quarantine, then flip the row, then remove the quarantined copy.
    const cleanKey = doc.storageKey.replace(/^quarantine\//, 'documents/');
    const content = await this.storage.get(doc.storageKey, MAX_UPLOAD_BYTES);
    await this.storage.put(cleanKey, content, doc.mimeType);
    const updated = await this.prisma.document.updateMany({
      where: { id: doc.id, scanStatus: 'PENDING', deletedAt: null },
      data: {
        scanStatus: 'CLEAN',
        storageKey: cleanKey,
        scannedAt: new Date(),
        scanDetail: this.scanner.name,
      },
    });
    if (updated.count === 1) await this.deleteObject(doc.storageKey);
    else if (cleanKey !== doc.storageKey) await this.deleteObject(cleanKey);
  }

  private async scanFailed(documentId: string, reason: string): Promise<void> {
    const doc = await this.prisma.document.findUnique({ where: { id: documentId } });
    if (!doc || doc.scanStatus !== 'PENDING') return;
    await this.deleteObject(doc.storageKey);
    await this.prisma.document.updateMany({
      where: { id: doc.id, scanStatus: 'PENDING' },
      data: {
        scanStatus: 'FAILED',
        scanDetail: reason.slice(0, 200),
        scannedAt: new Date(),
        deletedAt: new Date(),
      },
    });
    this.logger.warn({ documentId, reason }, 'Document scan failed; file removed');
  }

  // ── Downloads ──

  async downloadUrl(
    actor: Actor,
    request: ServiceRequest,
    documentId: string,
    reason: string | null,
  ) {
    await this.assertCanRead(actor, request);
    const doc = await this.prisma.document.findFirst({
      where: { id: documentId, serviceRequestId: request.id, deletedAt: null },
    });
    if (!doc || (actor.kind === 'customer' && doc.visibility !== 'CUSTOMER')) throw notFound();
    if (doc.scanStatus !== 'CLEAN')
      throw AppError.conflict(
        'DOCUMENT_NOT_READY',
        'This document is still being checked. Try again shortly.',
      );
    const link = await this.storage.presignDownload(doc.storageKey, {
      filename: doc.originalFilename ?? `document-${doc.id}`,
      contentType: doc.mimeType,
      expiresInSeconds: this.config.get('DOWNLOAD_URL_TTL_SECONDS'),
    });
    await this.audit.record({
      action: 'document.access',
      actorId: actor.userId,
      actorType: actorType(actor),
      entityType: 'document',
      entityId: doc.id,
      metadata: {
        serviceRequestId: request.id,
        category: doc.category,
        via: actor.kind,
        ...(actor.kind === 'partner' ? { partnerId: actor.partnerId } : {}),
        reason,
      },
    });
    return { url: link.url, expiresAt: link.expiresAt };
  }

  /** Documents of a request as `actor` may see them. */
  async list(actor: Actor, request: ServiceRequest) {
    await this.assertCanRead(actor, request);
    const docs = await this.prisma.document.findMany({
      where: {
        serviceRequestId: request.id,
        ...(actor.kind === 'customer' ? { visibility: 'CUSTOMER' as const } : {}),
        // Removed files are hidden; rejected ones stay visible so the customer knows to re-upload.
        OR: [{ deletedAt: null }, { scanStatus: { in: ['INFECTED', 'FAILED'] } }],
      },
      orderBy: { createdAt: 'asc' },
    });
    return docs.map(documentDto);
  }

  // ── Housekeeping ──

  /** Removes uploads whose URL expired without the upload being completed (row and object). */
  async sweepAbandoned(now = new Date()): Promise<number> {
    const stale = await this.prisma.document.findMany({
      where: {
        uploadedAt: null,
        deletedAt: null,
        uploadExpiresAt: { lt: new Date(now.getTime() - ABANDONED_GRACE_MS) },
      },
      take: 200,
    });
    for (const doc of stale) await this.discard(doc);
    return stale.length;
  }

  /** Deletes an upload that never became a document: the object (if any) and the row. */
  private async discard(doc: Document): Promise<void> {
    await this.deleteObject(doc.storageKey);
    await this.prisma.document.deleteMany({ where: { id: doc.id, uploadedAt: null } });
  }

  private async deleteObject(key: string): Promise<void> {
    try {
      await this.storage.delete(key);
    } catch (err) {
      // The sweeper retries rows; a stray object holds no record and is caught by bucket lifecycle
      // rules on the quarantine prefix (deployment guide).
      this.logger.warn({ err, key }, 'Could not delete stored object');
    }
  }
}

function notFound() {
  return AppError.notFound('DOCUMENT_NOT_FOUND', 'Document not found');
}
