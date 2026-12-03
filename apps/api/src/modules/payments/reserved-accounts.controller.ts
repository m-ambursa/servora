import { Body, Controller, Get, HttpCode, HttpStatus, Post } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { reservedAccountRequestSchema } from '@servora/shared';
import type { z } from 'zod';
import { AppError } from '../../common/errors/app-error.js';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import { CurrentUser } from '../../common/security/decorators.js';
import type { Principal } from '../../common/security/principal.js';
import { ApiZodBody, ZodPipe } from '../../common/validation/zod.js';
import { WalletService } from '../wallets/wallet.service.js';
import { ReservedAccountsService } from './reserved-accounts.service.js';

/** Bank-transfer funding for agent wallets. Organisation wallets have their own routes. */
@ApiTags('wallet')
@Controller('wallet/reserved-account')
export class ReservedAccountsController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly wallets: WalletService,
    private readonly reserved: ReservedAccountsService,
  ) {}

  private async agentWallet(userId: string) {
    if ((await this.wallets.typeFor(userId)) !== 'AGENT')
      throw AppError.forbidden(
        'AGENTS_ONLY',
        'Bank transfer funding is available to approved agents and business accounts.',
      );
    return this.prisma.$transaction((tx) => this.wallets.getOrCreate(tx, userId, 'AGENT'));
  }

  @Get()
  @ApiOperation({ summary: 'Your dedicated bank account for wallet top-ups (empty if none)' })
  async get(@CurrentUser() user: Principal) {
    const wallet = await this.agentWallet(user.userId);
    return { accounts: await this.reserved.forWallet(wallet.id) };
  }

  @Post()
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 5, ttl: 3_600_000 } })
  @ApiOperation({ summary: 'Open your dedicated bank account (BVN or NIN; not stored)' })
  @ApiZodBody(reservedAccountRequestSchema)
  async create(
    @CurrentUser() user: Principal,
    @Body(new ZodPipe(reservedAccountRequestSchema))
    body: z.output<typeof reservedAccountRequestSchema>,
  ) {
    const wallet = await this.agentWallet(user.userId);
    const u = await this.prisma.user.findUniqueOrThrow({
      where: { id: user.userId },
      include: { customerProfile: true, agent: true },
    });
    const person =
      `${u.customerProfile?.firstName ?? ''} ${u.customerProfile?.lastName ?? ''}`.trim();
    return this.reserved.ensureForWallet(
      user,
      wallet.id,
      {
        accountName: u.agent?.businessName ?? person,
        customerName: person || (u.agent?.businessName ?? 'Servora agent'),
        email: u.email,
      },
      body,
    );
  }
}
