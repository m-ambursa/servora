import {
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Put,
  Req,
  Res,
} from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import { AppError } from '../../common/errors/app-error.js';
import { Public } from '../../common/security/decorators.js';
import { LOCAL_STORAGE_ROUTE, LocalObjectStorage } from './local.storage.js';
import { OBJECT_STORAGE, type ObjectStorage } from './storage.port.js';

/**
 * Serves signed upload/download URLs for the development/test local storage driver, playing the
 * role S3 plays in production. Answers 404 when another storage driver is configured.
 */
@ApiExcludeController()
@Controller(LOCAL_STORAGE_ROUTE)
@Public()
@SkipThrottle()
export class LocalStorageController {
  constructor(@Inject(OBJECT_STORAGE) private readonly storage: ObjectStorage) {}

  private local(): LocalObjectStorage {
    if (!(this.storage instanceof LocalObjectStorage)) throw AppError.notFound();
    return this.storage;
  }

  @Put(':token')
  @HttpCode(HttpStatus.OK)
  async upload(@Param('token') token: string, @Req() req: Request) {
    const storage = this.local();
    const grant = storage.verify(token);
    // Same answers as S3 for an expired or forged presigned URL.
    if (!grant || grant.op !== 'put')
      throw new AppError('UPLOAD_URL_INVALID', 'Upload link expired or invalid.', 403);
    const body = req.body as unknown;
    if (!Buffer.isBuffer(body))
      throw new AppError('UPLOAD_BODY_INVALID', 'Send the file as the request body.', 400);
    if (req.header('content-type') !== grant.ct || body.length !== grant.len)
      throw new AppError('UPLOAD_SIGNATURE_MISMATCH', 'File does not match the upload link.', 403);
    await storage.put(grant.k, body);
    return { stored: true };
  }

  @Get(':token')
  async download(@Param('token') token: string, @Res() res: Response) {
    const storage = this.local();
    const grant = storage.verify(token);
    if (!grant || grant.op !== 'get')
      throw new AppError('DOWNLOAD_URL_INVALID', 'Download link expired or invalid.', 403);
    let file: Buffer;
    try {
      file = await storage.get(grant.k, 50 * 1024 * 1024);
    } catch {
      throw AppError.notFound('DOCUMENT_NOT_FOUND', 'File not found');
    }
    res.setHeader('Content-Type', grant.ct);
    res.setHeader('Content-Disposition', LocalObjectStorage.disposition(grant.fn ?? 'document'));
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.send(file);
  }
}
