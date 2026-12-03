import {
  Body,
  Controller,
  Get,
  Header,
  Headers,
  HttpCode,
  HttpStatus,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import { ApiExcludeEndpoint, ApiOperation, ApiTags } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import type { Request } from 'express';
import { z } from 'zod';
import { Idempotent } from '../../common/idempotency/idempotency.interceptor.js';
import { CurrentUser, Public } from '../../common/security/decorators.js';
import type { Principal } from '../../common/security/principal.js';
import { ApiZodBody, ZodPipe } from '../../common/validation/zod.js';
import { WalletLinksService } from './wallet-links.service.js';
import { WhatsAppInboundService } from './whatsapp-inbound.service.js';

const confirmSchema = z.strictObject({
  token: z.string().min(20).max(1000),
  pin: z.string().regex(/^\d{4}$/),
});
const describeSchema = z.strictObject({ token: z.string().min(20).max(1000) });

@ApiTags('whatsapp')
@Controller('whatsapp')
export class WhatsAppWebhookController {
  constructor(private readonly inbound: WhatsAppInboundService) {}

  @Get('webhook')
  @Public()
  @Header('Content-Type', 'text/plain')
  @ApiOperation({ summary: 'Meta webhook verification challenge' })
  verify(
    @Query('hub.mode') mode: unknown,
    @Query('hub.verify_token') token: unknown,
    @Query('hub.challenge') challenge: unknown,
  ) {
    return this.inbound.verifyChallenge(mode, token, challenge);
  }

  @Post('webhook')
  @Public()
  @SkipThrottle()
  @HttpCode(HttpStatus.OK)
  @ApiExcludeEndpoint()
  receive(
    @Req() req: Request & { rawBody?: Buffer },
    @Headers('x-hub-signature-256') signature: string | undefined,
    @Body() body: unknown,
  ) {
    return this.inbound.receive(req.rawBody, signature, body);
  }
}

/** Web confirmation of a wallet payment started in WhatsApp (ADR-0009). */
@ApiTags('wallet')
@Controller('wallet-links')
export class WalletLinksController {
  constructor(private readonly links: WalletLinksService) {}

  @Post('describe')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Order behind a wallet payment link (owner only)' })
  @ApiZodBody(describeSchema)
  describe(
    @CurrentUser() user: Principal,
    @Body(new ZodPipe(describeSchema)) body: z.output<typeof describeSchema>,
  ) {
    return this.links.describe(user, body.token);
  }

  @Post('confirm')
  @HttpCode(HttpStatus.OK)
  @Idempotent()
  @ApiOperation({ summary: 'Pay the linked order from the wallet with the transaction PIN' })
  @ApiZodBody(confirmSchema)
  confirm(
    @CurrentUser() user: Principal,
    @Body(new ZodPipe(confirmSchema)) body: z.output<typeof confirmSchema>,
  ) {
    return this.links.confirm(user, body.token, body.pin);
  }
}
