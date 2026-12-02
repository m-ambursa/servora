import {
  type CallHandler,
  type ExecutionContext,
  HttpStatus,
  Injectable,
  type NestInterceptor,
  SetMetadata,
  UseInterceptors,
  applyDecorators,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ApiHeader } from '@nestjs/swagger';
import type { Response } from 'express';
import { from, lastValueFrom, type Observable } from 'rxjs';
import { sha256Hex } from '../crypto/tokens.js';
import { AppError } from '../errors/app-error.js';
import { isUniqueViolation } from '../prisma/prisma-errors.js';
import { PrismaService } from '../prisma/prisma.service.js';
import type { AuthenticatedRequest } from '../security/principal.js';

const IDEMPOTENT = 'servora:idempotent';
const KEY_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;
const LOCK_MS = 60_000;
const RETENTION_MS = 24 * 3_600_000;

/**
 * Requires an `Idempotency-Key` header. A retried request with the same key and body replays the
 * original response; the same key with a different body is rejected; a concurrent duplicate gets 409.
 * Failed requests release the key so the client can retry. Business tables carry their own unique
 * constraints as a second line of defence.
 */
export const Idempotent = () =>
  applyDecorators(
    SetMetadata(IDEMPOTENT, true),
    UseInterceptors(IdempotencyInterceptor),
    ApiHeader({
      name: 'Idempotency-Key',
      required: true,
      description: 'Unique key per logical operation (8–128 chars: A-Z a-z 0-9 _ -)',
    }),
  );

@Injectable()
export class IdempotencyInterceptor implements NestInterceptor {
  constructor(
    private readonly prisma: PrismaService,
    private readonly reflector: Reflector,
  ) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (!this.reflector.get<boolean>(IDEMPOTENT, context.getHandler())) return next.handle();
    return from(this.run(context, next));
  }

  private async run(context: ExecutionContext, next: CallHandler): Promise<unknown> {
    const req = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const res = context.switchToHttp().getResponse<Response>();
    const key = req.header('idempotency-key');
    if (!key || !KEY_PATTERN.test(key)) {
      throw new AppError(
        'IDEMPOTENCY_KEY_REQUIRED',
        'A valid Idempotency-Key header is required for this request.',
        HttpStatus.BAD_REQUEST,
      );
    }
    const scope = req.principal?.userId ?? `anon:${req.ip ?? 'unknown'}`;
    const path = req.originalUrl.split('?')[0] ?? req.path;
    const requestHash = sha256Hex(`${req.method}\n${path}\n${stableStringify(req.body)}`);
    const now = Date.now();

    try {
      await this.prisma.idempotencyKey.create({
        data: {
          scope,
          key,
          method: req.method,
          path,
          requestHash,
          lockedUntil: new Date(now + LOCK_MS),
          expiresAt: new Date(now + RETENTION_MS),
        },
      });
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
      const existing = await this.prisma.idempotencyKey.findUniqueOrThrow({
        where: { scope_key: { scope, key } },
      });
      if (existing.requestHash !== requestHash) {
        throw new AppError(
          'IDEMPOTENCY_KEY_REUSED',
          'This Idempotency-Key was already used for a different request.',
          HttpStatus.UNPROCESSABLE_ENTITY,
        );
      }
      if (existing.responseStatus !== null) {
        res.status(existing.responseStatus);
        res.setHeader('Idempotent-Replayed', 'true');
        return existing.responseBody;
      }
      // Take over a stale lock (the original request died); otherwise report in-progress.
      const claimed = await this.prisma.idempotencyKey.updateMany({
        where: { id: existing.id, responseStatus: null, lockedUntil: { lt: new Date(now) } },
        data: { lockedUntil: new Date(now + LOCK_MS) },
      });
      if (claimed.count !== 1) {
        throw new AppError(
          'IDEMPOTENCY_REQUEST_IN_PROGRESS',
          'An identical request is still being processed.',
          HttpStatus.CONFLICT,
        );
      }
    }

    try {
      const body: unknown = await lastValueFrom(next.handle(), { defaultValue: null });
      await this.prisma.idempotencyKey.update({
        where: { scope_key: { scope, key } },
        data: {
          responseStatus: res.statusCode,
          responseBody: (body ?? null) as never,
          lockedUntil: null,
        },
      });
      return body;
    } catch (err) {
      await this.prisma.idempotencyKey.deleteMany({ where: { scope, key, responseStatus: null } });
      throw err;
    }
  }
}

/** JSON with sorted object keys, so semantically identical bodies hash identically. */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`;
}
