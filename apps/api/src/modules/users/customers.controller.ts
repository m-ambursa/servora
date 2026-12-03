import { Body, Controller, Get, Patch } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { AppError } from '../../common/errors/app-error.js';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import { CurrentUser } from '../../common/security/decorators.js';
import type { Principal } from '../../common/security/principal.js';
import { ApiZodBody, ZodPipe } from '../../common/validation/zod.js';
import { AuditService } from '../audit/audit.service.js';

const updateProfileSchema = z
  .strictObject({
    firstName: z.string().trim().min(1).max(80).optional(),
    lastName: z.string().trim().min(1).max(80).optional(),
    marketingOptIn: z.boolean().optional(),
    notifyWhatsapp: z.boolean().optional(),
    notifySms: z.boolean().optional(),
    notifyEmail: z.boolean().optional(),
  })
  .refine((v) => Object.keys(v).length > 0, 'Provide at least one field to update');

@ApiTags('customers')
@Controller('customers')
export class CustomersController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  @Get('me')
  @ApiOperation({ summary: 'Current customer profile' })
  async me(@CurrentUser() principal: Principal) {
    return this.load(principal.userId);
  }

  @Patch('me')
  @ApiOperation({ summary: 'Update profile (name, marketing and notification preferences)' })
  @ApiZodBody(updateProfileSchema)
  async update(
    @CurrentUser() principal: Principal,
    @Body(new ZodPipe(updateProfileSchema)) body: z.output<typeof updateProfileSchema>,
  ) {
    const profile = await this.prisma.customerProfile.findUnique({
      where: { userId: principal.userId },
    });
    if (!profile) throw AppError.notFound('PROFILE_NOT_FOUND', 'Customer profile not found');
    await this.prisma.$transaction(async (tx) => {
      await tx.customerProfile.update({ where: { userId: principal.userId }, data: body });
      await this.audit.record(
        {
          action: 'customer.profile_updated',
          entityType: 'customer_profile',
          entityId: profile.id,
          before: {
            firstName: profile.firstName,
            lastName: profile.lastName,
            marketingOptIn: profile.marketingOptIn,
            notifyWhatsapp: profile.notifyWhatsapp,
            notifySms: profile.notifySms,
            notifyEmail: profile.notifyEmail,
          },
          after: body,
        },
        tx,
      );
    });
    return this.load(principal.userId);
  }

  private async load(userId: string) {
    const user = await this.prisma.user.findUniqueOrThrow({
      where: { id: userId },
      include: { customerProfile: true },
    });
    const p = user.customerProfile;
    if (!p) throw AppError.notFound('PROFILE_NOT_FOUND', 'Customer profile not found');
    return {
      id: p.id,
      userId: user.id,
      firstName: p.firstName,
      lastName: p.lastName,
      phone: user.phone,
      email: user.email,
      phoneVerified: Boolean(user.phoneVerifiedAt),
      marketingOptIn: p.marketingOptIn,
      notifications: { whatsapp: p.notifyWhatsapp, sms: p.notifySms, email: p.notifyEmail },
      createdAt: p.createdAt.toISOString(),
    };
  }
}
