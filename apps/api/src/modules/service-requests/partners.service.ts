import { HttpStatus, Injectable } from '@nestjs/common';
import { randomToken } from '../../common/crypto/tokens.js';
import { AppError } from '../../common/errors/app-error.js';
import { isUniqueViolation } from '../../common/prisma/prisma-errors.js';
import { PrismaService, type PrismaTx } from '../../common/prisma/prisma.service.js';
import type { Partner, PartnerType } from '../../generated/prisma/client.js';
import { AuditService } from '../audit/audit.service.js';
import { PasswordService } from '../auth/password.service.js';

export function partnerDto(p: Partner) {
  return {
    id: p.id,
    type: p.type,
    name: p.name,
    licenceNumber: p.licenceNumber,
    licenceExpiresAt: p.licenceExpiresAt,
    email: p.email,
    phone: p.phone,
    status: p.status,
    hasPortalAccount: p.userId !== null,
    createdAt: p.createdAt,
  };
}

export interface PartnerInput {
  type: PartnerType;
  name: string;
  licenceNumber?: string | null | undefined;
  licenceExpiresAt?: Date | null | undefined;
  email?: string | null | undefined;
  phone?: string | null | undefined;
}

/**
 * Accredited partners: CAC agents, NIMC-licensed front-end partners and legal practitioners.
 * Regulated work is only ever assigned to an active partner of the right type whose licence is
 * on file and not expired.
 */
@Injectable()
export class PartnersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly passwords: PasswordService,
    private readonly audit: AuditService,
  ) {}

  /** Licence rules per partner type. NIMC partners and legal practitioners must be licensed. */
  static assertLicenceRules(input: Pick<PartnerInput, 'type' | 'licenceNumber'>): void {
    if (
      (input.type === 'NIMC_PARTNER' || input.type === 'LEGAL_PRACTITIONER') &&
      !input.licenceNumber?.trim()
    ) {
      throw AppError.validation([
        {
          path: 'licenceNumber',
          message:
            input.type === 'NIMC_PARTNER'
              ? 'A NIMC front-end partner licence number is required'
              : 'An enrolment / practising licence number is required',
        },
      ]);
    }
  }

  async create(actorId: string, input: PartnerInput) {
    PartnersService.assertLicenceRules(input);
    const partner = await this.prisma.$transaction(async (tx) => {
      const created = await tx.partner.create({
        data: {
          type: input.type,
          name: input.name,
          licenceNumber: input.licenceNumber ?? null,
          licenceExpiresAt: input.licenceExpiresAt ?? null,
          email: input.email ?? null,
          phone: input.phone ?? null,
        },
      });
      await this.audit.record(
        {
          action: 'partner.created',
          actorId,
          actorType: 'STAFF',
          entityType: 'partner',
          entityId: created.id,
          after: { type: created.type, name: created.name, licenceNumber: created.licenceNumber },
        },
        tx,
      );
      return created;
    });
    return partnerDto(partner);
  }

  async update(
    actorId: string,
    id: string,
    input: Partial<Omit<PartnerInput, 'type'>> & { status?: 'ACTIVE' | 'SUSPENDED' | undefined },
  ) {
    const before = await this.prisma.partner.findUnique({ where: { id } });
    if (!before) throw AppError.notFound('PARTNER_NOT_FOUND', 'Partner not found');
    PartnersService.assertLicenceRules({
      type: before.type,
      licenceNumber: input.licenceNumber === undefined ? before.licenceNumber : input.licenceNumber,
    });
    const updated = await this.prisma.$transaction(async (tx) => {
      const p = await tx.partner.update({
        where: { id },
        data: {
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.licenceNumber !== undefined ? { licenceNumber: input.licenceNumber } : {}),
          ...(input.licenceExpiresAt !== undefined
            ? { licenceExpiresAt: input.licenceExpiresAt }
            : {}),
          ...(input.email !== undefined ? { email: input.email } : {}),
          ...(input.phone !== undefined ? { phone: input.phone } : {}),
          ...(input.status !== undefined ? { status: input.status } : {}),
        },
      });
      await this.audit.record(
        {
          action: 'partner.updated',
          actorId,
          actorType: 'STAFF',
          entityType: 'partner',
          entityId: id,
          before: {
            status: before.status,
            licenceNumber: before.licenceNumber,
            licenceExpiresAt: before.licenceExpiresAt?.toISOString() ?? null,
          },
          after: {
            status: p.status,
            licenceNumber: p.licenceNumber,
            licenceExpiresAt: p.licenceExpiresAt?.toISOString() ?? null,
          },
        },
        tx,
      );
      return p;
    });
    return partnerDto(updated);
  }

  async list(type?: PartnerType) {
    const rows = await this.prisma.partner.findMany({
      where: type ? { type } : {},
      orderBy: [{ status: 'asc' }, { name: 'asc' }],
    });
    return rows.map(partnerDto);
  }

  /**
   * Creates the partner's portal login (PARTNER role) with a one-time temporary password. The
   * partner must change it and enrol two-factor authentication before seeing any request.
   */
  async createPortalAccount(
    actorId: string,
    partnerId: string,
    input: { email: string; firstName: string; lastName: string },
  ) {
    const partner = await this.prisma.partner.findUnique({ where: { id: partnerId } });
    if (!partner) throw AppError.notFound('PARTNER_NOT_FOUND', 'Partner not found');
    if (partner.userId)
      throw AppError.conflict('PORTAL_ACCOUNT_EXISTS', 'This partner already has a portal login.');
    const role = await this.prisma.role.findUniqueOrThrow({ where: { code: 'PARTNER' } });
    const temporaryPassword = `${randomToken(12)}#1a`;
    const passwordHash = await this.passwords.hash(temporaryPassword);
    try {
      const user = await this.prisma.$transaction(async (tx) => {
        const created = await tx.user.create({
          data: {
            email: input.email,
            passwordHash,
            status: 'ACTIVE',
            mustChangePassword: true,
            roles: { create: { roleId: role.id, grantedBy: actorId } },
            customerProfile: { create: { firstName: input.firstName, lastName: input.lastName } },
          },
        });
        await tx.partner.update({ where: { id: partnerId }, data: { userId: created.id } });
        await this.audit.record(
          {
            action: 'partner.portal_account_created',
            actorId,
            actorType: 'STAFF',
            entityType: 'partner',
            entityId: partnerId,
            after: { userId: created.id, email: input.email },
          },
          tx,
        );
        return created;
      });
      return { partnerId, userId: user.id, email: input.email, temporaryPassword };
    } catch (err) {
      if (isUniqueViolation(err))
        throw AppError.conflict('ACCOUNT_EXISTS', 'A user with this email already exists');
      throw err;
    }
  }

  /** The active partner record behind a portal user. */
  async forUser(userId: string): Promise<Partner> {
    const partner = await this.prisma.partner.findUnique({ where: { userId } });
    if (!partner)
      throw AppError.forbidden('NOT_A_PARTNER', 'This account is not linked to a partner.');
    if (partner.status !== 'ACTIVE')
      throw AppError.forbidden('PARTNER_SUSPENDED', 'This partner account is suspended.');
    return partner;
  }

  /** Throws unless the partner may be given work of `type` right now. */
  async assertAssignable(tx: PrismaTx, partnerId: string, type: PartnerType): Promise<Partner> {
    const partner = await tx.partner.findUnique({ where: { id: partnerId } });
    if (!partner) throw AppError.notFound('PARTNER_NOT_FOUND', 'Partner not found');
    const problem =
      partner.status !== 'ACTIVE'
        ? 'This partner is suspended.'
        : partner.type !== type
          ? `This request needs a partner of type ${type}.`
          : partner.licenceExpiresAt && partner.licenceExpiresAt <= new Date()
            ? 'This partner’s licence has expired.'
            : (type === 'NIMC_PARTNER' || type === 'LEGAL_PRACTITIONER') && !partner.licenceNumber
              ? 'This partner has no licence on file.'
              : !partner.userId
                ? 'This partner has no portal login yet.'
                : null;
    if (problem)
      throw new AppError('PARTNER_NOT_ELIGIBLE', problem, HttpStatus.UNPROCESSABLE_ENTITY);
    return partner;
  }
}
