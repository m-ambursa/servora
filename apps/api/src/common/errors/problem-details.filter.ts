import {
  type ArgumentsHost,
  Catch,
  type ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { ThrottlerException } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import { RequestContext } from '../context/request-context.js';
import { prismaErrorCode } from '../prisma/prisma-errors.js';
import { AppError, type FieldError } from './app-error.js';

interface ProblemDetails {
  type: string;
  title: string;
  status: number;
  code: string;
  detail: string;
  instance: string;
  correlationId?: string;
  errors?: FieldError[];
}

const DEFAULT_CODES: Record<number, string> = {
  400: 'BAD_REQUEST',
  401: 'UNAUTHENTICATED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  405: 'METHOD_NOT_ALLOWED',
  409: 'CONFLICT',
  413: 'PAYLOAD_TOO_LARGE',
  415: 'UNSUPPORTED_MEDIA_TYPE',
  422: 'VALIDATION_FAILED',
  429: 'RATE_LIMITED',
};

/**
 * Centralised error handling. Responds with RFC 9457 problem+json; never leaks stack traces,
 * SQL or provider payloads. Unexpected errors are logged with the correlation id.
 */
@Catch()
export class ProblemDetailsFilter implements ExceptionFilter {
  private readonly logger = new Logger('ProblemDetailsFilter');

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const res = ctx.getResponse<Response>();
    const req = ctx.getRequest<Request>();
    const problem = this.toProblem(exception, req);

    if (problem.status >= 500) {
      this.logger.error(
        { err: exception, correlationId: problem.correlationId, path: req.path },
        'Unhandled error',
      );
    }
    if (problem.status === 429) res.setHeader('Retry-After', '60');
    res.status(problem.status).type('application/problem+json').json(problem);
  }

  private toProblem(exception: unknown, req: Request): ProblemDetails {
    const correlationId = RequestContext.get()?.correlationId;
    const base = { instance: req.originalUrl.split('?')[0] ?? req.path, correlationId };

    if (exception instanceof AppError) {
      return this.build(
        exception.getStatus(),
        exception.code,
        exception.message,
        base,
        exception.fieldErrors,
      );
    }
    if (exception instanceof ThrottlerException) {
      return this.build(429, 'RATE_LIMITED', 'Too many requests. Please try again shortly.', base);
    }
    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const detail = status >= 500 ? 'An unexpected error occurred' : exception.message;
      return this.build(status, DEFAULT_CODES[status] ?? 'HTTP_ERROR', detail, base);
    }
    // body-parser errors (malformed JSON, too large) carry `status`/`type`.
    if (isBodyParserError(exception)) {
      const status = exception.status;
      const detail = status === 413 ? 'Request body is too large' : 'Malformed request body';
      return this.build(status, DEFAULT_CODES[status] ?? 'BAD_REQUEST', detail, base);
    }
    const prismaCode = prismaErrorCode(exception);
    if (prismaCode === 'P2002') {
      return this.build(409, 'CONFLICT', 'A record with these details already exists', base);
    }
    if (prismaCode === 'P2025') {
      return this.build(404, 'NOT_FOUND', 'Resource not found', base);
    }
    return this.build(
      HttpStatus.INTERNAL_SERVER_ERROR,
      'INTERNAL_ERROR',
      'An unexpected error occurred',
      base,
    );
  }

  private build(
    status: number,
    code: string,
    detail: string,
    base: { instance: string; correlationId?: string | undefined },
    errors?: FieldError[],
  ): ProblemDetails {
    return {
      type: `https://docs.servora.ng/problems/${code.toLowerCase().replaceAll('_', '-')}`,
      title: code
        .toLowerCase()
        .split('_')
        .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
        .join(' '),
      status,
      code,
      detail,
      instance: base.instance,
      ...(base.correlationId ? { correlationId: base.correlationId } : {}),
      ...(errors?.length ? { errors } : {}),
    };
  }
}

function isBodyParserError(e: unknown): e is { status: number; type: string } {
  return (
    typeof e === 'object' &&
    e !== null &&
    'status' in e &&
    'type' in e &&
    typeof (e as { status: unknown }).status === 'number' &&
    (e as { status: number }).status >= 400 &&
    (e as { status: number }).status < 500
  );
}
