import { HttpStatus, Injectable } from '@nestjs/common';
import {
  type AddMemberInput,
  type CreateOrganizationInput,
  ORGANIZATION_ROLE_RIGHTS,
  type OrganizationRole,
  PERMISSIONS,
  type ReservedAccountRequestInput,
} from '@servora/shared';
import { lockRow } from '../../common/db/locks.js';
import { AppError } from '../../common/errors/app-error.js';
import { kobo } from '../../common/money/kobo.js';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import { isUniqueViolation } from '../../common/prisma/prisma-errors.js';
import { toCsv } from '../../common/reporting/csv.js';
import { lagosMonthStart, lagosRange } from '../../common/reporting/date-range.js';
import type { Principal } from '../../common/security/principal.js';
import type {
  Organization,
  OrganizationStatus,
  OrderStatus,
} from '../../generated/prisma/client.js';
import type { GatewayCode } from '../../integrations/payments/payment-gateway.port.js';
import { AuditService } from '../audit/audit.service.js';
import { NotificationService } from '../notifications/notification.service.js';
import { newReference, OrdersService } from '../orders/orders.service.js';
import { PaymentsService } from '../payments/payments.service.js';
import { ReservedAccountsService } from '../payments/reserved-accounts.service.js';
import { WalletService } from '../wallets/wallet.service.js';

type Right = keyof (typeof ORGANIZATION_ROLE_RIGHTS)['OWNER'];

/** Orders that count against a member's monthly limit (paid and not given back). */
const SPENT_STATUSES: OrderStatus[] = ['PAID', 'PROCESSING', 'SUCCESS', 'REQUIRES_REVIEW'];
const STATEMENT_ROW_LIMIT = 10_000;

const maskPhone = (p: string | null) => (p ? `${p.slice(0, 7)}****${p.slice(-2)}` : null);

function naira(k: bigint): string {
  const neg = k < 0n;
  const a = neg ? -k : k;
  return `${neg ? '-' : ''}${a / 100n}.${(a % 100n).toString().padStart(2, '0')}`;
}

function orgDto(o: Organization) {
  return {
    id: o.id,
    name: o.name,
    rcNumber: o.rcNumber,
    status: o.status,
    statusReason: o.status === 'ACTIVE' ? null : o.statusReason,
    billingEmail: o.billingEmail,
    address: o.address,
    verifiedAt: o.verifiedAt,
    createdAt: o.createdAt,
  };
}

/**
 * Corporate accounts (ADR-0017): an organisation with members in roles, one shared wallet funded
 * by card or bank transfer, purchases by members from that wallet within per-member monthly
 * limits, and statements. Staff verify an organisation before its wallet can be used.
 *
 * Every read and write is scoped by membership: a user who is not a member gets 404, never a hint
 * that the organisation exists.
 */
@Injectable()
export class OrganizationsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly wallets: WalletService,
    private readonly payments: PaymentsService,
    private readonly reserved: ReservedAccountsService,
    private readonly orders: OrdersService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationService,
  ) {}

  // ── Membership ──

  private async membership(userId: string, organizationId: string) {
    const m = await this.prisma.organizationMember.findUnique({
      where: { organizationId_userId: { organizationId, userId } },
      include: { organization: true },
    });
    if (!m) throw AppError.notFound('ORGANIZATION_NOT_FOUND', 'Organisation not found');
    return m;
  }

  /** The caller's membership, requiring a right (and an active organisation unless `anyStatus`). */
  async require(userId: string, organizationId: string, right: Right, anyStatus = false) {
    const m = await this.membership(userId, organizationId);
    if (!ORGANIZATION_ROLE_RIGHTS[m.role][right])
      throw AppError.forbidden(
        'ORGANIZATION_ROLE',
        'Your role in this organisation does not allow that.',
      );
    if (!anyStatus && m.organization.status !== 'ACTIVE')
      throw AppError.conflict(
        'ORGANIZATION_NOT_ACTIVE',
        m.organization.status === 'PENDING_VERIFICATION'
          ? 'This organisation is waiting for verification.'
          : 'This organisation is not active.',
      );
    return m;
  }

  private async assertWalletsEnabled() {
    await this.wallets.assertEnabled('ORGANIZATION');
  }

  // ── Customer side ──

  async create(user: Principal, input: CreateOrganizationInput) {
    if (user.isStaff)
      throw AppError.forbidden(
        'STAFF_CANNOT_APPLY',
        'Staff accounts cannot open business accounts.',
      );
    const account = await this.prisma.user.findUniqueOrThrow({ where: { id: user.userId } });
    if (!account.phoneVerifiedAt)
      throw new AppError(
        'PHONE_NOT_VERIFIED',
        'Verify your phone number first.',
        HttpStatus.UNPROCESSABLE_ENTITY,
      );
    const rc = input.rcNumber?.replace(/\s+/g, '') ?? null;
    let org: Organization;
    try {
      org = await this.prisma.$transaction(async (tx) => {
        const o = await tx.organization.create({
          data: {
            name: input.name,
            rcNumber: rc,
            billingEmail: input.billingEmail ?? account.email,
            address: input.address ?? {},
            createdById: user.userId,
          },
        });
        await tx.organizationMember.create({
          data: {
            organizationId: o.id,
            userId: user.userId,
            role: 'OWNER',
            addedById: user.userId,
          },
        });
        await this.audit.record(
          {
            action: 'organization.create',
            actorId: user.userId,
            entityType: 'organization',
            entityId: o.id,
            after: { name: o.name, rcNumber: o.rcNumber },
          },
          tx,
        );
        return o;
      });
    } catch (err) {
      if (isUniqueViolation(err))
        throw AppError.conflict(
          'RC_NUMBER_TAKEN',
          'A business with this registration number already has an account. Ask its owner to add you.',
        );
      throw err;
    }
    await this.notifications.notifyStaff(
      PERMISSIONS.CUSTOMERS_MANAGE,
      'organization.application_received',
      { organizationId: org.id },
      `organization.application:${org.id}`,
    );
    return this.get(user.userId, org.id);
  }

  async listMine(userId: string) {
    const rows = await this.prisma.organizationMember.findMany({
      where: { userId },
      include: { organization: true },
      orderBy: { createdAt: 'asc' },
    });
    return rows.map((m) => ({ ...orgDto(m.organization), role: m.role }));
  }

  async get(userId: string, organizationId: string) {
    const m = await this.membership(userId, organizationId);
    const rights = ORGANIZATION_ROLE_RIGHTS[m.role];
    const wallet =
      rights.statements || rights.fund || rights.buy
        ? await this.wallets.findForOrganization(organizationId)
        : null;
    const spent = rights.buy ? await this.spentThisMonth(organizationId, userId) : 0n;
    return {
      ...orgDto(m.organization),
      role: m.role,
      rights,
      wallet: {
        balanceKobo:
          rights.statements || rights.fund ? kobo(wallet?.ledgerAccount.balanceKobo ?? 0n) : null,
        status: wallet?.status ?? 'ACTIVE',
      },
      myLimit: rights.buy
        ? {
            monthlySpendLimitKobo:
              m.monthlySpendLimitKobo === null ? null : kobo(m.monthlySpendLimitKobo),
            spentThisMonthKobo: kobo(spent),
          }
        : null,
    };
  }

  async members(userId: string, organizationId: string) {
    await this.require(userId, organizationId, 'manageMembers', true);
    const month = lagosMonthStart();
    const rows = await this.prisma.organizationMember.findMany({
      where: { organizationId },
      include: {
        user: {
          select: {
            phone: true,
            email: true,
            customerProfile: { select: { firstName: true, lastName: true } },
          },
        },
      },
      orderBy: { createdAt: 'asc' },
    });
    const spend = await this.prisma.order.groupBy({
      by: ['userId'],
      where: { organizationId, status: { in: SPENT_STATUSES }, createdAt: { gte: month } },
      _sum: { totalKobo: true },
    });
    const spentBy = new Map(spend.map((s) => [s.userId, s._sum.totalKobo ?? 0n]));
    return rows.map((m) => ({
      userId: m.userId,
      name: `${m.user.customerProfile?.firstName ?? ''} ${m.user.customerProfile?.lastName ?? ''}`.trim(),
      phone: maskPhone(m.user.phone),
      email: m.user.email,
      role: m.role,
      monthlySpendLimitKobo:
        m.monthlySpendLimitKobo === null ? null : kobo(m.monthlySpendLimitKobo),
      spentThisMonthKobo: kobo(spentBy.get(m.userId) ?? 0n),
      addedAt: m.createdAt,
    }));
  }

  /** Only an OWNER may create or change OWNERs; ADMINs manage everyone else. */
  private assertMayAssign(
    actorRole: OrganizationRole,
    role: OrganizationRole,
    target?: OrganizationRole,
  ) {
    if ((role === 'OWNER' || target === 'OWNER') && actorRole !== 'OWNER')
      throw AppError.forbidden('ORGANIZATION_ROLE', 'Only an owner can add or change owners.');
  }

  async addMember(actor: Principal, organizationId: string, input: AddMemberInput) {
    const me = await this.require(actor.userId, organizationId, 'manageMembers', true);
    this.assertMayAssign(me.role, input.role);
    const isEmail = input.identifier.includes('@');
    const target = await this.prisma.user.findFirst({
      where: isEmail ? { email: input.identifier.toLowerCase() } : { phone: input.identifier },
      include: { roles: { include: { role: true } } },
    });
    // Same answer for "no such user" and "not eligible": no account enumeration.
    const eligible =
      target &&
      target.status === 'ACTIVE' &&
      !target.roles.some((r) => !['CUSTOMER', 'AGENT'].includes(r.role.code));
    if (!target || !eligible)
      throw AppError.validation([
        {
          path: 'identifier',
          message: 'No customer account with that phone or email. Ask them to sign up first.',
        },
      ]);
    try {
      await this.prisma.$transaction(async (tx) => {
        await tx.organizationMember.create({
          data: {
            organizationId,
            userId: target.id,
            role: input.role,
            monthlySpendLimitKobo:
              input.monthlySpendLimitKobo === null || input.monthlySpendLimitKobo === undefined
                ? null
                : BigInt(input.monthlySpendLimitKobo),
            addedById: actor.userId,
          },
        });
        await this.audit.record(
          {
            action: 'organization.member.add',
            actorId: actor.userId,
            entityType: 'organization',
            entityId: organizationId,
            after: { userId: target.id, role: input.role },
          },
          tx,
        );
        await this.notifications.notifyUser(tx, {
          userId: target.id,
          template: 'organization.member_added',
          payload: { organizationId, role: input.role },
          dedupeKey: `organization.member:${organizationId}:${target.id}:${Date.now()}`,
        });
      });
    } catch (err) {
      if (isUniqueViolation(err))
        throw AppError.conflict('ALREADY_MEMBER', 'That person is already a member.');
      throw err;
    }
    return this.members(actor.userId, organizationId);
  }

  async updateMember(
    actor: Principal,
    organizationId: string,
    userId: string,
    input: { role?: OrganizationRole; monthlySpendLimitKobo?: string | null },
  ) {
    const me = await this.require(actor.userId, organizationId, 'manageMembers', true);
    await this.prisma.$transaction(async (tx) => {
      await lockRow(tx, 'organizations', organizationId);
      const member = await tx.organizationMember.findUnique({
        where: { organizationId_userId: { organizationId, userId } },
      });
      if (!member) throw AppError.notFound('MEMBER_NOT_FOUND', 'Member not found');
      if (input.role) this.assertMayAssign(me.role, input.role, member.role);
      else if (member.role === 'OWNER' && me.role !== 'OWNER')
        throw AppError.forbidden('ORGANIZATION_ROLE', 'Only an owner can change an owner.');
      if (member.role === 'OWNER' && input.role && input.role !== 'OWNER')
        await this.assertAnotherOwner(tx, organizationId, userId);
      const updated = await tx.organizationMember.update({
        where: { organizationId_userId: { organizationId, userId } },
        data: {
          ...(input.role ? { role: input.role } : {}),
          ...(input.monthlySpendLimitKobo !== undefined
            ? {
                monthlySpendLimitKobo:
                  input.monthlySpendLimitKobo === null ? null : BigInt(input.monthlySpendLimitKobo),
              }
            : {}),
        },
      });
      await this.audit.record(
        {
          action: 'organization.member.update',
          actorId: actor.userId,
          entityType: 'organization',
          entityId: organizationId,
          before: {
            userId,
            role: member.role,
            monthlySpendLimitKobo: member.monthlySpendLimitKobo?.toString() ?? null,
          },
          after: {
            userId,
            role: updated.role,
            monthlySpendLimitKobo: updated.monthlySpendLimitKobo?.toString() ?? null,
          },
        },
        tx,
      );
    });
    return this.members(actor.userId, organizationId);
  }

  async removeMember(actor: Principal, organizationId: string, userId: string) {
    // Anyone may leave; removing others needs the members right.
    const me =
      actor.userId === userId
        ? await this.membership(actor.userId, organizationId)
        : await this.require(actor.userId, organizationId, 'manageMembers', true);
    await this.prisma.$transaction(async (tx) => {
      await lockRow(tx, 'organizations', organizationId);
      const member = await tx.organizationMember.findUnique({
        where: { organizationId_userId: { organizationId, userId } },
      });
      if (!member) throw AppError.notFound('MEMBER_NOT_FOUND', 'Member not found');
      if (member.role === 'OWNER') {
        if (me.role !== 'OWNER')
          throw AppError.forbidden('ORGANIZATION_ROLE', 'Only an owner can remove an owner.');
        await this.assertAnotherOwner(tx, organizationId, userId);
      }
      await tx.organizationMember.delete({
        where: { organizationId_userId: { organizationId, userId } },
      });
      await this.audit.record(
        {
          action: 'organization.member.remove',
          actorId: actor.userId,
          entityType: 'organization',
          entityId: organizationId,
          before: { userId, role: member.role },
        },
        tx,
      );
    });
    return { removed: true };
  }

  private async assertAnotherOwner(
    tx: Parameters<Parameters<PrismaService['$transaction']>[0]>[0],
    organizationId: string,
    exceptUserId: string,
  ) {
    const others = await tx.organizationMember.count({
      where: { organizationId, role: 'OWNER', userId: { not: exceptUserId } },
    });
    if (others === 0)
      throw AppError.conflict('LAST_OWNER', 'An organisation must keep at least one owner.');
  }

  // ── Wallet ──

  private async walletFor(organizationId: string) {
    return this.prisma.$transaction((tx) =>
      this.wallets.getOrCreateForOrganization(tx, organizationId),
    );
  }

  async fundByCard(
    actor: Principal,
    organizationId: string,
    amountKobo: bigint,
    gateway?: GatewayCode,
  ) {
    const m = await this.require(actor.userId, organizationId, 'fund');
    await this.assertWalletsEnabled();
    const wallet = await this.walletFor(organizationId);
    const user = await this.prisma.user.findUniqueOrThrow({ where: { id: actor.userId } });
    const email = m.organization.billingEmail ?? user.email;
    if (!email)
      throw AppError.validation([
        { path: 'billingEmail', message: 'Add a billing email to the organisation first' },
      ]);
    return this.payments.startFunding(wallet, amountKobo, gateway, {
      email,
      name: m.organization.name,
    });
  }

  async reservedAccounts(actor: Principal, organizationId: string) {
    await this.require(actor.userId, organizationId, 'fund');
    const wallet = await this.wallets.findForOrganization(organizationId);
    return { accounts: wallet ? await this.reserved.forWallet(wallet.id) : [] };
  }

  async openReservedAccount(
    actor: Principal,
    organizationId: string,
    input: ReservedAccountRequestInput,
  ) {
    const m = await this.require(actor.userId, organizationId, 'fund');
    await this.assertWalletsEnabled();
    const wallet = await this.walletFor(organizationId);
    return this.reserved.ensureForWallet(
      actor,
      wallet.id,
      {
        accountName: m.organization.name,
        customerName: m.organization.name,
        email: m.organization.billingEmail,
      },
      input,
    );
  }

  private async spentThisMonth(
    organizationId: string,
    userId: string,
    tx?: Parameters<Parameters<PrismaService['$transaction']>[0]>[0],
  ) {
    const agg = await (tx ?? this.prisma).order.aggregate({
      where: {
        organizationId,
        userId,
        status: { in: SPENT_STATUSES },
        createdAt: { gte: lagosMonthStart() },
      },
      _sum: { totalKobo: true },
    });
    return agg._sum.totalKobo ?? 0n;
  }

  /**
   * Pays the caller's own pending order from the organisation wallet. Checks the member's role,
   * PIN and monthly limit; the organisation wallet lock serialises concurrent purchases so two
   * orders cannot both fit under the same remaining limit.
   */
  async payOrder(actor: Principal, organizationId: string, orderId: string, pin: string) {
    const m = await this.require(actor.userId, organizationId, 'buy');
    await this.assertWalletsEnabled();
    const order = await this.prisma.order.findFirst({
      where: { id: orderId, userId: actor.userId },
    });
    if (!order) throw AppError.notFound('ORDER_NOT_FOUND', 'Order not found');
    await this.wallets.verifyPin(actor.userId, pin);

    await this.prisma.$transaction(async (tx) => {
      const wallet = await this.wallets.getOrCreateForOrganization(tx, organizationId);
      this.wallets.assertActive(wallet);
      await lockRow(tx, 'wallets', wallet.id);
      await lockRow(tx, 'orders', orderId);
      const locked = await tx.order.findUniqueOrThrow({ where: { id: orderId } });
      if (locked.status !== 'PENDING_PAYMENT')
        throw AppError.conflict('ORDER_NOT_PAYABLE', 'This order is not awaiting payment.');
      if (locked.expiresAt && locked.expiresAt < new Date())
        throw AppError.conflict(
          'ORDER_EXPIRED',
          'This order has expired. Please place a new order.',
        );
      // Re-read the limit under the lock: it may have just been lowered.
      const member = await tx.organizationMember.findUnique({
        where: { organizationId_userId: { organizationId, userId: actor.userId } },
      });
      if (!member || !ORGANIZATION_ROLE_RIGHTS[member.role].buy)
        throw AppError.forbidden(
          'ORGANIZATION_ROLE',
          'Your role in this organisation does not allow that.',
        );
      if (member.monthlySpendLimitKobo !== null) {
        const spent = await this.spentThisMonth(organizationId, actor.userId, tx);
        if (spent + locked.totalKobo > member.monthlySpendLimitKobo)
          throw new AppError(
            'SPEND_LIMIT_EXCEEDED',
            `This purchase is over your monthly limit for ${m.organization.name}. Ask an admin to raise it.`,
            HttpStatus.UNPROCESSABLE_ENTITY,
          );
      }
      await tx.order.update({ where: { id: orderId }, data: { organizationId } });
      const payment = await tx.paymentRecord.create({
        data: {
          orderId,
          walletId: wallet.id,
          purpose: 'ORDER',
          gateway: 'WALLET',
          reference: newReference('B'),
          expectedKobo: locked.totalKobo,
          paidKobo: locked.totalKobo,
          status: 'SUCCESS',
          verifiedAt: new Date(),
        },
      });
      // The ledger pre-check raises INSUFFICIENT_BALANCE before anything is committed.
      await this.orders.markPaid(tx, { ...locked, organizationId }, payment, {
        accountId: wallet.ledgerAccountId,
      });
      await this.audit.record(
        {
          action: 'organization.order.pay',
          actorId: actor.userId,
          entityType: 'order',
          entityId: orderId,
          metadata: { organizationId, amountKobo: locked.totalKobo.toString() },
        },
        tx,
      );
    });
    return this.orders.get(actor.userId, orderId);
  }

  // ── Statements ──

  private async statementData(organizationId: string, from?: string, to?: string) {
    const range = lagosRange(from, to, { defaultDays: 31, maxDays: 366 });
    const wallet = await this.wallets.findForOrganization(organizationId);
    if (!wallet)
      return {
        range,
        openingKobo: 0n,
        closingKobo: 0n,
        inKobo: 0n,
        outKobo: 0n,
        rows: [],
        truncated: false,
      };
    const accountId = wallet.ledgerAccountId;
    const [before, rows] = await Promise.all([
      this.prisma.ledgerEntry.findFirst({
        where: { accountId, createdAt: { lt: range.gte } },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      }),
      this.prisma.ledgerEntry.findMany({
        where: { accountId, createdAt: { gte: range.gte, lt: range.lt } },
        include: {
          ledgerTransaction: {
            select: {
              kind: true,
              description: true,
              order: {
                select: {
                  orderNumber: true,
                  user: {
                    select: { customerProfile: { select: { firstName: true, lastName: true } } },
                  },
                },
              },
            },
          },
        },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take: STATEMENT_ROW_LIMIT + 1,
      }),
    ]);
    const truncated = rows.length > STATEMENT_ROW_LIMIT;
    const kept = rows.slice(0, STATEMENT_ROW_LIMIT);
    const openingKobo = before?.balanceAfterKobo ?? 0n;
    let inKobo = 0n;
    let outKobo = 0n;
    for (const r of kept) {
      if (r.direction === 'CREDIT') inKobo += r.amountKobo;
      else outKobo += r.amountKobo;
    }
    const closingKobo = kept.length ? kept[kept.length - 1]!.balanceAfterKobo : openingKobo;
    return { range, openingKobo, closingKobo, inKobo, outKobo, rows: kept, truncated };
  }

  async statement(userId: string, organizationId: string, from?: string, to?: string) {
    const m = await this.require(userId, organizationId, 'statements', true);
    const s = await this.statementData(organizationId, from, to);
    return {
      organization: m.organization.name,
      from: s.range.from,
      to: s.range.to,
      openingBalanceKobo: kobo(s.openingKobo),
      totalInKobo: kobo(s.inKobo),
      totalOutKobo: kobo(s.outKobo),
      closingBalanceKobo: kobo(s.closingKobo),
      truncated: s.truncated,
      entries: s.rows.map((r) => {
        const p = r.ledgerTransaction.order?.user.customerProfile;
        return {
          id: r.id,
          at: r.createdAt,
          description: r.ledgerTransaction.description,
          orderNumber: r.ledgerTransaction.order?.orderNumber ?? null,
          member: p ? `${p.firstName} ${p.lastName.slice(0, 1)}.` : null,
          direction: r.direction === 'CREDIT' ? 'IN' : 'OUT',
          amountKobo: kobo(r.amountKobo),
          balanceAfterKobo: kobo(r.balanceAfterKobo),
        };
      }),
    };
  }

  async statementCsv(userId: string, organizationId: string, from?: string, to?: string) {
    const m = await this.require(userId, organizationId, 'statements', true);
    const s = await this.statementData(organizationId, from, to);
    const csv = toCsv(
      ['Date', 'Description', 'Order', 'Member', 'In (NGN)', 'Out (NGN)', 'Balance (NGN)'],
      [
        [s.range.from, 'Opening balance', '', '', '', '', naira(s.openingKobo)],
        ...s.rows.map((r) => {
          const p = r.ledgerTransaction.order?.user.customerProfile;
          return [
            r.createdAt,
            r.ledgerTransaction.description,
            r.ledgerTransaction.order?.orderNumber ?? '',
            p ? `${p.firstName} ${p.lastName.slice(0, 1)}.` : '',
            r.direction === 'CREDIT' ? naira(r.amountKobo) : '',
            r.direction === 'DEBIT' ? naira(r.amountKobo) : '',
            naira(r.balanceAfterKobo),
          ];
        }),
        [
          s.range.to,
          'Closing balance',
          '',
          '',
          naira(s.inKobo),
          naira(s.outKobo),
          naira(s.closingKobo),
        ],
      ],
    );
    const slug = m.organization.name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .slice(0, 40);
    return { filename: `statement-${slug}-${s.range.from}-to-${s.range.to}.csv`, csv };
  }

  /** Orders paid from the organisation wallet (statements right). */
  async listOrders(userId: string, organizationId: string, page: number, pageSize: number) {
    await this.require(userId, organizationId, 'statements', true);
    const where = { organizationId };
    const [rows, total] = await Promise.all([
      this.prisma.order.findMany({
        where,
        include: {
          service: { select: { name: true } },
          user: { select: { customerProfile: { select: { firstName: true, lastName: true } } } },
        },
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
      this.prisma.order.count({ where }),
    ]);
    return {
      rows: rows.map((o) => ({
        id: o.id,
        orderNumber: o.orderNumber,
        service: o.service.name,
        status: o.status,
        totalKobo: kobo(o.totalKobo),
        member: o.user.customerProfile
          ? `${o.user.customerProfile.firstName} ${o.user.customerProfile.lastName.slice(0, 1)}.`
          : null,
        createdAt: o.createdAt,
      })),
      total,
    };
  }

  // ── Staff ──

  async adminList(q: { status?: OrganizationStatus; q?: string; page: number; pageSize: number }) {
    const where = {
      ...(q.status ? { status: q.status } : {}),
      ...(q.q
        ? {
            OR: [
              { name: { contains: q.q, mode: 'insensitive' as const } },
              { rcNumber: { contains: q.q.toUpperCase().replace(/\s+/g, '') } },
            ],
          }
        : {}),
    };
    const [rows, total] = await Promise.all([
      this.prisma.organization.findMany({
        where,
        include: { _count: { select: { members: true } } },
        orderBy: { createdAt: 'desc' },
        skip: (q.page - 1) * q.pageSize,
        take: q.pageSize,
      }),
      this.prisma.organization.count({ where }),
    ]);
    return { rows: rows.map((o) => ({ ...orgDto(o), members: o._count.members })), total };
  }

  async adminGet(id: string) {
    const o = await this.prisma.organization.findUnique({
      where: { id },
      include: {
        members: {
          include: {
            user: {
              select: {
                phone: true,
                email: true,
                customerProfile: { select: { firstName: true, lastName: true } },
              },
            },
          },
        },
      },
    });
    if (!o) throw AppError.notFound('ORGANIZATION_NOT_FOUND', 'Organisation not found');
    const wallet = await this.wallets.findForOrganization(id);
    return {
      ...orgDto(o),
      statusReason: o.statusReason,
      walletId: wallet?.id ?? null,
      walletBalanceKobo: kobo(wallet?.ledgerAccount.balanceKobo ?? 0n),
      members: o.members.map((m) => ({
        userId: m.userId,
        role: m.role,
        name: `${m.user.customerProfile?.firstName ?? ''} ${m.user.customerProfile?.lastName ?? ''}`.trim(),
        phone: maskPhone(m.user.phone),
        email: m.user.email,
      })),
    };
  }

  async changeStatus(
    actorId: string,
    id: string,
    from: readonly OrganizationStatus[],
    to: OrganizationStatus,
    reason: string | null,
  ) {
    await this.prisma.$transaction(async (tx) => {
      if (!(await lockRow(tx, 'organizations', id)))
        throw AppError.notFound('ORGANIZATION_NOT_FOUND', 'Organisation not found');
      const before = await tx.organization.findUniqueOrThrow({ where: { id } });
      if (!from.includes(before.status))
        throw AppError.conflict(
          'ORGANIZATION_STATUS_CONFLICT',
          `This organisation is ${before.status.toLowerCase().replace('_', ' ')}; that action is not possible.`,
        );
      const verifying = to === 'ACTIVE' && before.status === 'PENDING_VERIFICATION';
      await tx.organization.update({
        where: { id },
        data: {
          status: to,
          statusReason: reason,
          ...(verifying ? { verifiedById: actorId, verifiedAt: new Date() } : {}),
        },
      });
      if (verifying) await this.wallets.getOrCreateForOrganization(tx, id);
      await this.audit.record(
        {
          action: `organization.${to.toLowerCase()}`,
          actorType: 'STAFF',
          actorId,
          entityType: 'organization',
          entityId: id,
          before: { status: before.status },
          after: { status: to },
          metadata: reason ? { reason } : undefined,
        },
        tx,
      );
      const owners = await tx.organizationMember.findMany({
        where: { organizationId: id, role: 'OWNER' },
        select: { userId: true },
      });
      for (const o of owners)
        await this.notifications.notifyUser(tx, {
          userId: o.userId,
          template: 'organization.status_changed',
          payload: { organizationId: id },
          dedupeKey: `organization.status:${id}:${to}:${o.userId}:${Date.now()}`,
        });
    });
    return this.adminGet(id);
  }
}
