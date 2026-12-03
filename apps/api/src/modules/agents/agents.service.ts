import { randomInt } from 'node:crypto';
import { HttpStatus, Injectable } from '@nestjs/common';
import {
  type AgentApplicationInput,
  type AgentTier,
  maskPhone,
  PERMISSIONS,
} from '@servora/shared';
import { AppConfig } from '../../common/config/app-config.js';
import { lockRow } from '../../common/db/locks.js';
import { AppError } from '../../common/errors/app-error.js';
import { kobo } from '../../common/money/kobo.js';
import { PrismaService, type PrismaTx } from '../../common/prisma/prisma.service.js';
import { toCsv } from '../../common/reporting/csv.js';
import { lagosRange } from '../../common/reporting/date-range.js';
import type { Principal } from '../../common/security/principal.js';
import type { Agent, AgentStatus, Prisma } from '../../generated/prisma/client.js';
import { AuditService } from '../audit/audit.service.js';
import { NotificationService } from '../notifications/notification.service.js';
import { WalletService } from '../wallets/wallet.service.js';

/** No look-alike characters (0/O, 1/I/L), so codes survive being read out or typed. */
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const REPORT_ROW_LIMIT = 10_000;

export function newReferralCode(): string {
  let s = '';
  for (let i = 0; i < 8; i++) s += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  return s;
}

/** "Ada O." — enough for an agent to recognise a referral, nothing more. */
export function shortName(first?: string | null, last?: string | null): string {
  const f = (first ?? '').trim();
  const l = (last ?? '').trim();
  if (!f && !l) return 'Customer';
  return l ? `${f} ${l[0]!.toUpperCase()}.`.trim() : f;
}

interface ListQuery {
  status?: AgentStatus;
  q?: string;
  page: number;
  pageSize: number;
}

@Injectable()
export class AgentsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationService,
    private readonly wallets: WalletService,
    private readonly config: AppConfig,
  ) {}

  // ── Referrals ──

  /** An APPROVED agent by referral code (case-insensitive), or null. */
  async referrerByCode(code: string, db: PrismaTx | PrismaService = this.prisma) {
    const agent = await db.agent.findUnique({ where: { referralCode: code.trim().toUpperCase() } });
    return agent?.status === 'APPROVED' ? agent : null;
  }

  referralLink(code: string): string {
    return `${this.config.get('WEB_APP_URL').replace(/\/+$/, '')}/register?ref=${code}`;
  }

  // ── Customer side ──

  async apply(user: Principal, input: AgentApplicationInput) {
    if (user.isStaff)
      throw AppError.forbidden('STAFF_CANNOT_APPLY', 'Staff accounts cannot apply to be agents.');
    const account = await this.prisma.user.findUniqueOrThrow({ where: { id: user.userId } });
    if (!account.phoneVerifiedAt) {
      throw new AppError(
        'PHONE_NOT_VERIFIED',
        'Verify your phone number before applying.',
        HttpStatus.UNPROCESSABLE_ENTITY,
      );
    }

    let referrer: Agent | null = null;
    if (input.referralCode) {
      referrer = await this.referrerByCode(input.referralCode);
      if (!referrer)
        throw AppError.validation([{ path: 'referralCode', message: 'Unknown referral code' }]);
    } else if (account.referredByAgentId) {
      // Signed up through an agent's link: that agent also referred them as an agent.
      const a = await this.prisma.agent.findUnique({ where: { id: account.referredByAgentId } });
      referrer = a?.status === 'APPROVED' ? a : null;
    }
    if (referrer?.userId === user.userId)
      throw AppError.validation([{ path: 'referralCode', message: 'You cannot refer yourself' }]);

    const details = {
      businessName: input.businessName,
      businessAddress: input.businessAddress,
      status: 'PENDING' as const,
      statusReason: null,
      statusChangedAt: new Date(),
      referredByAgentId: referrer?.id ?? null,
      referredAt: referrer ? new Date() : null,
    };
    const agent = await this.prisma.$transaction(async (tx) => {
      await lockRow(tx, 'users', user.userId);
      const existing = await tx.agent.findUnique({ where: { userId: user.userId } });
      if (existing && existing.status !== 'REJECTED') {
        throw AppError.conflict(
          'AGENT_EXISTS',
          existing.status === 'PENDING'
            ? 'Your application is already being reviewed.'
            : 'You already have an agent account.',
        );
      }
      // A rejected applicant may apply again; their code and history are kept.
      const row = existing
        ? await tx.agent.update({ where: { id: existing.id }, data: details })
        : await this.createWithCode(tx, user.userId, details);
      await this.audit.record(
        {
          action: existing ? 'agent.reapply' : 'agent.apply',
          actorId: user.userId,
          entityType: 'agent',
          entityId: row.id,
          after: { businessName: row.businessName, referredByAgentId: row.referredByAgentId },
        },
        tx,
      );
      return row;
    });
    await this.notifications.notifyStaff(
      PERMISSIONS.AGENTS_APPROVE,
      'agent.application_received',
      { agentId: agent.id },
      `agent.application:${agent.id}:${agent.statusChangedAt?.getTime() ?? 0}`,
    );
    return this.me(user.userId);
  }

  private async createWithCode(
    tx: PrismaTx,
    userId: string,
    data: Omit<Prisma.AgentUncheckedCreateInput, 'userId' | 'referralCode'>,
  ) {
    // 31^8 codes: a collision is rare, but checked rather than assumed (savepoint per try).
    for (let attempt = 0; attempt < 5; attempt++) {
      const referralCode = newReferralCode();
      if (await tx.agent.findUnique({ where: { referralCode }, select: { id: true } })) continue;
      return tx.agent.create({ data: { ...data, userId, referralCode } });
    }
    throw new Error('Could not allocate a referral code');
  }

  async forUser(userId: string, statuses: readonly AgentStatus[] = ['APPROVED']) {
    const agent = await this.prisma.agent.findUnique({ where: { userId } });
    if (!agent || !statuses.includes(agent.status)) {
      throw AppError.forbidden('NOT_AN_AGENT', 'This is for approved agents only.');
    }
    return agent;
  }

  async me(userId: string) {
    const agent = await this.prisma.agent.findUnique({
      where: { userId },
      include: { referredBy: { select: { businessName: true } } },
    });
    if (!agent) return { status: 'NONE' as const };
    const wallet = await this.wallets.find(userId, 'AGENT');
    return {
      id: agent.id,
      status: agent.status,
      statusReason: agent.status === 'APPROVED' ? null : agent.statusReason,
      businessName: agent.businessName,
      businessAddress: agent.businessAddress,
      tier: agent.tier,
      referralCode: agent.status === 'APPROVED' ? agent.referralCode : null,
      referralLink: agent.status === 'APPROVED' ? this.referralLink(agent.referralCode) : null,
      referredBy: agent.referredBy?.businessName ?? null,
      approvedAt: agent.approvedAt,
      appliedAt: agent.createdAt,
      walletBalanceKobo: kobo(wallet?.ledgerAccount.balanceKobo ?? 0n),
    };
  }

  // ── Agent portal reports (always scoped to the caller's own agent row) ──

  async dashboard(userId: string, from?: string, to?: string) {
    const agent = await this.forUser(userId, ['APPROVED', 'SUSPENDED']);
    const range = lagosRange(from, to);
    const sold = { agentId: agent.id, createdAt: { gte: range.gte, lt: range.lt } };
    const [delivered, open, byService, commissions, earned, referredCustomers, referredAgents] =
      await Promise.all([
        this.prisma.order.aggregate({
          where: { ...sold, status: 'SUCCESS' },
          _count: true,
          _sum: { totalKobo: true },
        }),
        this.prisma.order.count({
          where: { ...sold, status: { in: ['PAID', 'PROCESSING', 'REQUIRES_REVIEW'] } },
        }),
        this.prisma.order.groupBy({
          by: ['serviceId'],
          where: { ...sold, status: 'SUCCESS' },
          _count: true,
          _sum: { totalKobo: true },
        }),
        this.prisma.agentCommission.groupBy({
          by: ['status'],
          where: { agentId: agent.id },
          _sum: { amountKobo: true },
        }),
        this.prisma.agentCommission.aggregate({
          where: {
            agentId: agent.id,
            status: { not: 'REVERSED' },
            createdAt: { gte: range.gte, lt: range.lt },
          },
          _sum: { amountKobo: true },
        }),
        this.prisma.user.count({ where: { referredByAgentId: agent.id } }),
        this.prisma.agent.count({ where: { referredByAgentId: agent.id } }),
      ]);
    const services = new Map(
      (
        await this.prisma.service.findMany({
          where: { id: { in: byService.map((s) => s.serviceId) } },
          select: { id: true, name: true },
        })
      ).map((s) => [s.id, s.name]),
    );
    const wallet = await this.wallets.find(userId, 'AGENT');
    const byStatus = (s: string) => commissions.find((c) => c.status === s)?._sum.amountKobo ?? 0n;
    return {
      range: { from: range.from, to: range.to },
      tier: agent.tier,
      status: agent.status,
      walletBalanceKobo: kobo(wallet?.ledgerAccount.balanceKobo ?? 0n),
      sales: {
        deliveredCount: delivered._count,
        deliveredValueKobo: kobo(delivered._sum.totalKobo ?? 0n),
        inProgressCount: open,
        byService: byService
          .map((s) => ({
            service: services.get(s.serviceId) ?? 'Other',
            count: s._count,
            valueKobo: kobo(s._sum.totalKobo ?? 0n),
          }))
          .sort((a, b) => b.count - a.count),
      },
      commissions: {
        earnedInRangeKobo: kobo(earned._sum.amountKobo ?? 0n),
        pendingKobo: kobo(byStatus('PENDING')),
        creditedKobo: kobo(byStatus('CREDITED')),
        reversedKobo: kobo(byStatus('REVERSED')),
      },
      referrals: { customers: referredCustomers, agents: referredAgents },
    };
  }

  private async salesRows(agentId: string, gte: Date, lt: Date, skip: number, take: number) {
    return this.prisma.order.findMany({
      where: { agentId, createdAt: { gte, lt } },
      include: {
        service: { select: { name: true } },
        items: { include: { product: { select: { name: true } } } },
        commissions: { where: { agentId, kind: 'SALE' } },
      },
      orderBy: { createdAt: 'desc' },
      skip,
      take,
    });
  }

  async sales(userId: string, q: { from?: string; to?: string; page: number; pageSize: number }) {
    const agent = await this.forUser(userId, ['APPROVED', 'SUSPENDED']);
    const range = lagosRange(q.from, q.to);
    const where = { agentId: agent.id, createdAt: { gte: range.gte, lt: range.lt } };
    const [rows, total, sum] = await Promise.all([
      this.salesRows(agent.id, range.gte, range.lt, (q.page - 1) * q.pageSize, q.pageSize),
      this.prisma.order.count({ where }),
      this.prisma.order.aggregate({
        where: { ...where, status: 'SUCCESS' },
        _sum: { totalKobo: true },
      }),
    ]);
    return {
      range: { from: range.from, to: range.to },
      deliveredValueKobo: kobo(sum._sum.totalKobo ?? 0n),
      data: rows.map((o) => saleDto(o)),
      page: q.page,
      pageSize: q.pageSize,
      total,
    };
  }

  async salesCsv(userId: string, from?: string, to?: string) {
    const agent = await this.forUser(userId, ['APPROVED', 'SUSPENDED']);
    const range = lagosRange(from, to);
    const rows = await this.salesRows(agent.id, range.gte, range.lt, 0, REPORT_ROW_LIMIT);
    const csv = toCsv(
      [
        'Date',
        'Order',
        'Service',
        'Product',
        'Customer',
        'Status',
        'Amount (NGN)',
        'Commission (NGN)',
        'Commission status',
      ],
      rows.map((o) => {
        const s = saleDto(o);
        return [
          o.createdAt,
          s.orderNumber,
          s.service,
          s.product,
          s.beneficiary,
          s.status,
          naira(o.totalKobo),
          s.commission ? naira(BigInt(s.commission.amountKobo)) : '',
          s.commission?.status ?? '',
        ];
      }),
    );
    return { filename: `sales-${range.from}-to-${range.to}.csv`, csv };
  }

  async referrals(userId: string) {
    const agent = await this.forUser(userId, ['APPROVED', 'SUSPENDED']);
    const [customers, agents, earned] = await Promise.all([
      this.prisma.user.findMany({
        where: { referredByAgentId: agent.id },
        select: {
          id: true,
          referredAt: true,
          customerProfile: { select: { firstName: true, lastName: true } },
        },
        orderBy: { referredAt: 'desc' },
        take: 200,
      }),
      this.prisma.agent.findMany({
        where: { referredByAgentId: agent.id },
        select: { businessName: true, status: true, referredAt: true },
        orderBy: { referredAt: 'desc' },
        take: 200,
      }),
      this.prisma.agentCommission.aggregate({
        where: { agentId: agent.id, kind: 'REFERRAL', status: { not: 'REVERSED' } },
        _sum: { amountKobo: true },
      }),
    ]);
    return {
      referralCode: agent.referralCode,
      referralLink: this.referralLink(agent.referralCode),
      earnedKobo: kobo(earned._sum.amountKobo ?? 0n),
      // Names are shortened: an agent sees who joined, never their contact details.
      customers: customers.map((c) => ({
        name: shortName(c.customerProfile?.firstName, c.customerProfile?.lastName),
        joinedAt: c.referredAt,
      })),
      agents: agents.map((a) => ({
        businessName: a.businessName,
        status: a.status,
        joinedAt: a.referredAt,
      })),
    };
  }

  // ── Back office ──

  async adminList(q: ListQuery) {
    const where: Prisma.AgentWhereInput = {
      ...(q.status ? { status: q.status } : {}),
      ...(q.q
        ? {
            OR: [
              { businessName: { contains: q.q, mode: 'insensitive' } },
              { referralCode: q.q.toUpperCase() },
              { user: { phone: { contains: q.q } } },
            ],
          }
        : {}),
    };
    const [rows, total] = await Promise.all([
      this.prisma.agent.findMany({
        where,
        include: { user: { select: { phone: true, email: true } } },
        orderBy: { createdAt: 'desc' },
        skip: (q.page - 1) * q.pageSize,
        take: q.pageSize,
      }),
      this.prisma.agent.count({ where }),
    ]);
    return { rows: rows.map(adminDto), total };
  }

  async adminGet(id: string) {
    const agent = await this.prisma.agent.findUnique({
      where: { id },
      include: {
        user: {
          select: {
            phone: true,
            email: true,
            phoneVerifiedAt: true,
            customerProfile: { select: { firstName: true, lastName: true } },
          },
        },
        referredBy: { select: { id: true, businessName: true } },
        approvedBy: { select: { email: true } },
      },
    });
    if (!agent) throw AppError.notFound('AGENT_NOT_FOUND', 'Agent not found');
    const [orders, referrals] = await Promise.all([
      this.prisma.order.count({ where: { agentId: id, status: 'SUCCESS' } }),
      this.prisma.user.count({ where: { referredByAgentId: id } }),
    ]);
    return {
      ...adminDto(agent),
      businessAddress: agent.businessAddress,
      verificationNotes: agent.verificationNotes,
      applicant: {
        name: `${agent.user.customerProfile?.firstName ?? ''} ${agent.user.customerProfile?.lastName ?? ''}`.trim(),
        phoneVerified: agent.user.phoneVerifiedAt !== null,
      },
      referredBy: agent.referredBy,
      approvedBy: agent.approvedBy?.email ?? null,
      deliveredOrders: orders,
      referredCustomers: referrals,
    };
  }

  private async changeStatus(
    actorId: string,
    id: string,
    from: readonly AgentStatus[],
    to: AgentStatus,
    action: string,
    extra: { reason?: string; tier?: AgentTier; notes?: string } = {},
  ) {
    const agent = await this.prisma.$transaction(async (tx) => {
      if (!(await lockRow(tx, 'agents', id)))
        throw AppError.notFound('AGENT_NOT_FOUND', 'Agent not found');
      const before = await tx.agent.findUniqueOrThrow({ where: { id } });
      if (!from.includes(before.status)) {
        throw AppError.conflict(
          'AGENT_STATUS_CONFLICT',
          `This agent is ${before.status.toLowerCase()}; that action is not possible.`,
        );
      }
      const approving = to === 'APPROVED' && before.status === 'PENDING';
      const after = await tx.agent.update({
        where: { id },
        data: {
          status: to,
          statusReason: extra.reason ?? null,
          statusChangedAt: new Date(),
          ...(extra.tier ? { tier: extra.tier } : {}),
          ...(extra.notes ? { verificationNotes: extra.notes } : {}),
          ...(approving ? { approvedById: actorId, approvedAt: new Date() } : {}),
        },
      });
      if (to === 'APPROVED') {
        const role = await tx.role.findUniqueOrThrow({ where: { code: 'AGENT' } });
        await tx.userRole.createMany({
          data: [{ userId: after.userId, roleId: role.id, grantedBy: actorId }],
          skipDuplicates: true,
        });
        await this.wallets.getOrCreate(tx, after.userId, 'AGENT');
      }
      await this.audit.record(
        {
          action,
          actorType: 'STAFF',
          actorId,
          entityType: 'agent',
          entityId: id,
          before: { status: before.status, tier: before.tier },
          after: { status: after.status, tier: after.tier },
          metadata: extra.reason ? { reason: extra.reason } : undefined,
        },
        tx,
      );
      await this.notifications.notifyUser(tx, {
        userId: after.userId,
        template: 'agent.status_changed',
        payload: { agentId: id },
        dedupeKey: `agent.status:${id}:${to}:${after.statusChangedAt!.getTime()}`,
      });
      return after;
    });
    return this.adminGet(agent.id);
  }

  approve(actorId: string, id: string, input: { tier?: AgentTier; notes?: string }) {
    return this.changeStatus(actorId, id, ['PENDING'], 'APPROVED', 'agent.approve', input);
  }

  reject(actorId: string, id: string, reason: string) {
    return this.changeStatus(actorId, id, ['PENDING'], 'REJECTED', 'agent.reject', { reason });
  }

  suspend(actorId: string, id: string, reason: string) {
    return this.changeStatus(actorId, id, ['APPROVED'], 'SUSPENDED', 'agent.suspend', { reason });
  }

  reinstate(actorId: string, id: string, reason: string) {
    return this.changeStatus(actorId, id, ['SUSPENDED'], 'APPROVED', 'agent.reinstate', {
      reason,
    });
  }

  async setTier(actorId: string, id: string, tier: AgentTier, reason: string) {
    await this.prisma.$transaction(async (tx) => {
      if (!(await lockRow(tx, 'agents', id)))
        throw AppError.notFound('AGENT_NOT_FOUND', 'Agent not found');
      const before = await tx.agent.findUniqueOrThrow({ where: { id } });
      if (before.status !== 'APPROVED' && before.status !== 'SUSPENDED')
        throw AppError.conflict('AGENT_STATUS_CONFLICT', 'Only active agents have a tier.');
      if (before.tier === tier) return;
      await tx.agent.update({ where: { id }, data: { tier } });
      await this.audit.record(
        {
          action: 'agent.tier_change',
          actorType: 'STAFF',
          actorId,
          entityType: 'agent',
          entityId: id,
          before: { tier: before.tier },
          after: { tier },
          metadata: { reason },
        },
        tx,
      );
    });
    return this.adminGet(id);
  }

  /** Records which agent referred a new customer (sign-up only; never changed afterwards). */
  async attributeSignup(tx: PrismaTx, userId: string, code: string): Promise<void> {
    const agent = await this.referrerByCode(code, tx);
    if (!agent)
      throw AppError.validation([{ path: 'referralCode', message: 'Unknown referral code' }]);
    await tx.user.update({
      where: { id: userId },
      data: { referredByAgentId: agent.id, referredAt: new Date() },
    });
  }
}

function naira(k: bigint): string {
  const neg = k < 0n;
  const a = neg ? -k : k;
  return `${neg ? '-' : ''}${a / 100n}.${(a % 100n).toString().padStart(2, '0')}`;
}

type SaleRow = Awaited<ReturnType<AgentsService['salesRows']>>[number];

function saleDto(o: SaleRow) {
  const b = (o.beneficiary ?? {}) as Record<string, string>;
  const c = o.commissions[0];
  return {
    id: o.id,
    orderNumber: o.orderNumber,
    createdAt: o.createdAt,
    service: o.service.name,
    product: o.items[0]?.product.name ?? o.service.name,
    // Already masked when the order was placed.
    beneficiary: b.phone ?? b.meterNumber ?? b.smartcardNumber ?? b.requestNumber ?? '',
    status: o.status,
    totalKobo: kobo(o.totalKobo),
    commission: c ? { amountKobo: kobo(c.amountKobo), status: c.status } : null,
  };
}

function adminDto(a: Agent & { user: { phone: string | null; email: string | null } }) {
  return {
    id: a.id,
    businessName: a.businessName,
    status: a.status,
    statusReason: a.statusReason,
    tier: a.tier,
    referralCode: a.referralCode,
    phone: a.user.phone ? maskPhone(a.user.phone) : null,
    email: a.user.email,
    appliedAt: a.createdAt,
    approvedAt: a.approvedAt,
    statusChangedAt: a.statusChangedAt,
  };
}
