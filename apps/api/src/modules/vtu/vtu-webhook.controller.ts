import { SkipThrottle } from '@nestjs/throttler';
import { Body, Controller, HttpCode, HttpStatus, Param, Post, Req } from '@nestjs/common';
import { ApiExcludeEndpoint } from '@nestjs/swagger';
import type { Request } from 'express';
import { Public } from '../../common/security/decorators.js';
import { VtuWebhookService } from './vtu-webhook.service.js';

@SkipThrottle() // Signature-checked; see WebhooksController.
@Controller('webhooks/vtu')
export class VtuWebhookController {
  constructor(private readonly webhooks: VtuWebhookService) {}

  /** e.g. POST /api/v1/webhooks/vtu/vmonie */
  @Post(':provider')
  @Public()
  @HttpCode(HttpStatus.OK)
  @ApiExcludeEndpoint()
  receive(
    @Param('provider') provider: string,
    @Req() req: Request & { rawBody?: Buffer },
    @Body() body: unknown,
  ) {
    return this.webhooks.receive(provider, req.rawBody, req.headers, body);
  }
}
