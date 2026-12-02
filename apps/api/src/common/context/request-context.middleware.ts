import { randomUUID } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { RequestContext } from './request-context.js';

const INBOUND_ID = /^[A-Za-z0-9._-]{8,64}$/;

/** Accepts a well-formed X-Request-Id from the edge (Nginx) or generates one; echoes it back. */
export function requestContextMiddleware(req: Request, res: Response, next: NextFunction): void {
  const inbound = req.header('x-request-id');
  const correlationId = inbound && INBOUND_ID.test(inbound) ? inbound : randomUUID();
  res.setHeader('X-Request-Id', correlationId);
  (req as Request & { id?: string }).id = correlationId;
  RequestContext.run(
    { correlationId, ip: req.ip, userAgent: req.header('user-agent')?.slice(0, 512) },
    () => next(),
  );
}
