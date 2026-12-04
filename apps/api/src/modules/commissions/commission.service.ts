import { HttpStatus, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import {
  AGENT_TIERS,
  type CommissionKind,
  type CommissionRuleInput,
  computeCommission,
  formatNaira,
  pickCommissionRule,
  PERMISSIONS,
} from '@servora/shared';
import { lockRow } from '../../common/db/locks.js';
import { AppError } from '../../common/errors/app-error.js';
import { JobRegistry } from '../../common/jobs/job-registry.js';
import { JobsService } from '../../common/jobs/jobs.service.js';
import { kobo } from '../../common/money/kobo.js';
import { PrismaService, type PrismaTx } from '../../common/prisma/prisma.service.js';
import { isUniqueViolation } from '../../common/prisma/prisma-errors.js';
import type { Principal } from '../../common/security/principal.js';
import { SettingsService } from '../../common/settings/settings.service.js';
import type {
  AgentCommission,
  CommissionRule,
  CommissionStatus,
  Prisma,
} from '../../generated/prisma/client.js';
import { ApprovalService } from '../approvals/approval.service.js';
import { AuditService } from '../audit/audit.service.js';
import { PricingService } from '../catalogue/pricing.service.js';
import { ActivityFeedService } from '../ledger/activity-feed.service.js';
import { LedgerService } from '../ledger/ledger.service.js';
import { WalletService } from '../wallets/wallet.service.js';

export const COMMISSION_EXPENSE = 'EXPENSE:AGENT_COMMISSION';
/** What an agent owes back after a clawback their wallet could not cover. */
export const agentReceivable = (agentId: string) => `ASSET:AGENT_RECEIVABLE:${agentId}`;

const DAY_MS = 86_400_000;
const RELEASE_BATCH = 200;
const DEFAULT_SAMPLES = [10_000n, 100_000n, 500_000n, 2_000_000n];

/** Approval payloads are JSON: money and dates travel as strings. */
type RulePayload = Record<string, string | number | null>;

function ruleFromPayload(p: RulePayload): Prisma.CommissionRuleUncheckedCreateInput {
  const big = (v: unknown) => (typeof v === 'string' ? BigInt(v) : null);
  return {
    serviceId: String(p.serviceId),
    productId: (p.productId as string | null) ?? null,
    agentTier: (p.agentTier as string | null) ?? null,
    kind: p.kind as CommissionKind,
    name: (p.name as string | null) ?? null,
    bps: typeof p.bps === 'number' ? p.bps : null,
    flatKobo: big(p.flatKobo),
    capKobo: big(p.capKobo),
    effectiveFrom: new Date(String(p.effectiveFrom)),
    effectiveTo: p.effectiveTo ? new Date(String(p.effectiveTo)) : null,
    createdById: (p.requestedById as string | null) ?? null,
  };
}

export function ruleDto(r: CommissionRule) {
  return {
    id: r.id,
    serviceId: r.serviceId,
    productId: r.productId,
    agentTier: r.agentTier,
    kind: r.kind,
    name: r.name,
    bps: r.bps,
    flatKobo: r.flatKobo === null ? null : kobo(r.flatKobo),
    capKobo: r.capKobo === null ? null : kobo(r.capKobo),
    effectiveFrom: r.effectiveFrom,
    effectiveTo: r.effectiveTo,
    createdAt: r.createdAt,
  };
}

function commissionDto(
  c: AgentCommission & { order?: { orderNumber: string; createdAt: Date } | null },
) {
  return {
    id: c.id,
    orderId: c.orderId,
    orderNumber: c.order?.orderNumber ?? null,
    kind: c.kind,
    baseKobo: kobo(c.baseKobo),
    amountKobo: kobo(c.amountKobo),
    status: c.status,
    availableAt: c.availableAt,
    creditedAt: c.creditedAt,
    reversedAt: c.reversedAt,
    reversalReason: c.reversalReason,
    createdAt: c.createdAt,
  };
}

/**
 * Post-sale and referral commissions (docs/architecture/transactions.md §7, ADR-0017).
 *
 * - Accrued once per order, kind and agent, when the order is delivered (`commission.accrue`,
 *   written by the settlement transaction). The rule is chosen as it stood when the order was
 *   priced, and a snapshot of it is stored with the figure.
 * - Held as PENDING for `commissions.hold_hours`, then credited to the agent wallet
 *   (EXPENSE:AGENT_COMMISSION → wallet), first paying off anything the agent owes from an earlier
 *   clawback.
 * - Reversed when a delivered order is reversed: PENDING commissions are cancelled; credited ones
 *   are clawed back from the wallet, and whatever the wallet cannot cover is recorded as owed
 *   (ASSET:AGENT_RECEIVABLE:{agent}) and recovered from later commissions.
 */
@Injectable()
export class CommissionService implements OnModuleInit {
  private readonly logger = new Logger(CommissionService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly ledger: LedgerService,
    private readonly wallets: WalletService,
    private readonly settings: SettingsService,
    private readonly feed: ActivityFeedService,
    private readonly approvals: ApprovalService,
    private readonly audit: AuditService,
    private readonly pricing: PricingService,
    private readonly jobs: JobRegistry,
    private readonly scheduler: JobsService,
  ) {}

  onModuleInit(): void {
    this.jobs.register<{ orderId: string }>({
      topic: 'commission.accrue',
      queue: 'maintenance',
      handler: (p) => this.accrue(p.orderId).then(() => undefined),
    });
    this.jobs.register({
      topic: 'commission.release',
      queue: 'maintenance',
      attempts: 2,
      handler: () => this.releaseDue().then(() => undefined),
    });
    this.scheduler.registerSchedule({
      id: 'commission-release',
      topic: 'commission.release',
      everyMs: 10 * 60_000,
    });
    this.approvals.register({
      action: 'commission_rule.create',
      requestPermission: PERMISSIONS.COMMISSIONS_MANAGE,
      approvePermission: PERMISSIONS.COMMISSIONS_MANAGE,
      execute: async (tx, approval) => {
        const data = ruleFromPayload({
          ...(approval.payload as RulePayload),
          requestedById: approval.requestedById,
        });
        // A start date that passed while the request waited starts now instead.
        if (data.effectiveFrom && new Date(data.effectiveFrom) < new Date())
          data.effectiveFrom = new Date();
        const rule = await tx.commissionRule.create({ data });
        return { ruleId: rule.id };
      },
    });
    this.approvals.register({
      action: 'commission_rule.retire',
      requestPermission: PERMISSIONS.COMMISSIONS_MANAGE,
      approvePermission: PERMISSIONS.COMMISSIONS_MANAGE,
      execute: async (tx, approval) => {
        const id = String((approval.payload as RulePayload).ruleId);
        const rule = await tx.commissionRule.findUnique({ where: { id } });
        if (!rule) throw AppError.notFound('RULE_NOT_FOUND', 'Commission rule not found');
        const now = new Date();
        if (rule.effectiveTo && rule.effectiveTo <= now) return { ruleId: id, already: true };
        if (rule.effectiveFrom > now) {
          // Never applied to anything: remove it.
          await tx.commissionRule.delete({ where: { id } });
          return { ruleId: id, deleted: true };
        }
        await tx.commissionRule.update({ where: { id }, data: { effectiveTo: now } });
        return { ruleId: id, endedAt: now.toISOString() };
      },
    });
  }

  // ── Accrual ──

  /** Creates the order's SALE and REFERRAL commissions (idempotent). */
  async accrue(orderId: string): Promise<AgentCommission[]> {
    const holdHours = await this.settings.get('commissions.hold_hours');
    const windowDays = await this.settings.get('referrals.window_days');
    const created = await this.prisma.$transaction(async (tx) => {
      await lockRow(tx, 'orders', orderId);
      const order = await tx.order.findUniqueOrThrow({
        where: { id: orderId },
        include: {
          items: true,
          agent: true,
          user: { include: { referredBy: true } },
        },
      });
      if (order.status !== 'SUCCESS') return [];
      const item = order.items[0];
      if (!item) return [];
      // Commission is on what was sold (unit price × quantity); service fees are excluded.
      const base = item.unitPriceKobo * BigInt(item.quantity);
      const rules = await tx.commissionRule.findMany({ where: { serviceId: order.serviceId } });

      const candidates: Array<{ kind: CommissionKind; agentId: string; tier: string }> = [];
      if (order.agent) {
        candidates.push({ kind: 'SALE', agentId: order.agent.id, tier: order.agent.tier });
      }
      // Referral: an agent's sales earn for the agent who recruited them; anyone else's purchase
      // earns for the agent whose code they signed up with. Only within the referral window.
      const referrer = order.agent
        ? order.agent.referredByAgentId
          ? {
              id: order.agent.referredByAgentId,
              at: order.agent.referredAt ?? order.agent.createdAt,
            }
          : null
        : order.user.referredByAgentId
          ? { id: order.user.referredByAgentId, at: order.user.referredAt ?? order.user.createdAt }
          : null;
      if (
        referrer &&
        referrer.id !== order.agentId &&
        order.createdAt.getTime() - referrer.at.getTime() <= windowDays * DAY_MS
      ) {
        const r = await tx.agent.findUnique({ where: { id: referrer.id } });
        if (r?.status === 'APPROVED' && r.userId !== order.userId)
          candidates.push({ kind: 'REFERRAL', agentId: r.id, tier: r.tier });
      }

      const out: AgentCommission[] = [];
      for (const c of candidates) {
        const rule = pickCommissionRule(
          rules.map((r) => ({ ...r, kind: r.kind })),
          {
            kind: c.kind,
            serviceId: order.serviceId,
            productId: item.productId,
            agentTier: c.tier,
            at: order.createdAt,
          },
        );
        if (!rule) continue;
        const amount = computeCommission(rule, base);
        if (amount <= 0n) continue;
        const existing = await tx.agentCommission.findUnique({
          where: { orderId_agentId_kind: { orderId, agentId: c.agentId, kind: c.kind } },
        });
        if (existing) continue;
        const row = await tx.agentCommission.create({
          data: {
            agentId: c.agentId,
            orderId,
            ruleId: rule.id,
            kind: c.kind,
            ruleSnapshot: {
              ruleId: rule.id,
              name: rule.name,
              productId: rule.productId,
              agentTier: rule.agentTier,
              bps: rule.bps,
              flatKobo: rule.flatKobo?.toString() ?? null,
              capKobo: rule.capKobo?.toString() ?? null,
              effectiveFrom: rule.effectiveFrom.toISOString(),
              appliedTier: c.tier,
              pricedAt: order.createdAt.toISOString(),
            },
            baseKobo: base,
            amountKobo: amount,
            availableAt: new Date(Date.now() + holdHours * 3_600_000),
          },
        });
        out.push(row);
        if (holdHours === 0) await this.credit(tx, row.id);
      }
      return out;
    });
    return created;
  }

  /** Credits commissions whose hold has ended. Each is its own transaction. */
  async releaseDue(now = new Date()): Promise<number> {
    const due = await this.prisma.agentCommission.findMany({
      where: { status: 'PENDING', availableAt: { lte: now } },
      select: { id: true },
      orderBy: { availableAt: 'asc' },
      take: RELEASE_BATCH,
    });
    let credited = 0;
    for (const { id } of due) {
      try {
        if (await this.prisma.$transaction((tx) => this.credit(tx, id))) credited++;
      } catch (err) {
        this.logger.error({ err, commissionId: id }, 'Commission credit failed');
      }
    }
    return credited;
  }

  private async credit(tx: PrismaTx, id: string): Promise<boolean> {
    await lockRow(tx, 'agent_commissions', id);
    const c = await tx.agentCommission.findUniqueOrThrow({
      where: { id },
      include: { agent: true, order: { select: { orderNumber: true, status: true } } },
    });
    if (c.status !== 'PENDING') return false;
    if (c.order.status !== 'SUCCESS') {
      // The order was reversed during the hold.
      await tx.agentCommission.update({
        where: { id },
        data: {
          status: 'REVERSED',
          reversedAt: new Date(),
          reversalReason: 'Order no longer delivered',
        },
      });
      return false;
    }
    const wallet = await this.wallets.getOrCreate(tx, c.agent.userId, 'AGENT');
    await lockRow(tx, 'wallets', wallet.id);
    const owed = await this.ledger.balanceOf(tx, agentReceivable(c.agentId));
    const settleDebt = owed < c.amountKobo ? owed : c.amountKobo;
    const toWallet = c.amountKobo - settleDebt;
    const receivableId =
      settleDebt > 0n
        ? (
            await this.ledger.ensureAccount(
              tx,
              agentReceivable(c.agentId),
              'Agent receivable',
              'ASSET',
            )
          ).id
        : null;
    const { transaction } = await this.ledger.post(tx, {
      kind: 'commission.credited',
      idempotencyKey: `commission:${id}:credit`,
      description: `${c.kind === 'SALE' ? 'Sales' : 'Referral'} commission — ${c.order.orderNumber}`,
      orderId: c.orderId,
      entries: [
        { accountCode: COMMISSION_EXPENSE, direction: 'DEBIT', amountKobo: c.amountKobo },
        ...(receivableId
          ? [{ accountId: receivableId, direction: 'CREDIT' as const, amountKobo: settleDebt }]
          : []),
        { accountId: wallet.ledgerAccountId, direction: 'CREDIT', amountKobo: toWallet },
      ],
    });
    await tx.agentCommission.update({
      where: { id },
      data: { status: 'CREDITED', creditedAt: new Date(), ledgerTransactionId: transaction.id },
    });
    if (toWallet > 0n)
      await this.feed.record(tx, {
        userId: c.agent.userId,
        orderId: c.orderId,
        type: 'COMMISSION',
        direction: 'CREDIT',
        amountKobo: toWallet,
        description: `Commission — ${c.order.orderNumber}`,
        reference: `commission-${id}`,
      });
    return true;
  }

  // ── Reversal ──

  /** Reverses every live commission on an order. Caller holds the order lock. */
  async reverseForOrder(
    tx: PrismaTx,
    orderId: string,
    reason: string,
    actorId: string | null,
  ): Promise<number> {
    const live = await tx.agentCommission.findMany({
      where: { orderId, status: { in: ['PENDING', 'CREDITED'] } },
      select: { id: true },
    });
    for (const { id } of live) await this.reverseOne(tx, id, reason, actorId);
    return live.length;
  }

  async reverseOne(tx: PrismaTx, id: string, reason: string, actorId: string | null) {
    await lockRow(tx, 'agent_commissions', id);
    const c = await tx.agentCommission.findUniqueOrThrow({
      where: { id },
      include: { agent: true, order: { select: { orderNumber: true } } },
    });
    if (c.status === 'REVERSED') return c;
    let reversalId: string | null = null;
    if (c.status === 'CREDITED') {
      const wallet = await this.wallets.getOrCreate(tx, c.agent.userId, 'AGENT');
      await lockRow(tx, 'wallets', wallet.id);
      const balance = (
        await tx.ledgerAccount.findUniqueOrThrow({ where: { id: wallet.ledgerAccountId } })
      ).balanceKobo;
      const fromWallet = balance < c.amountKobo ? (balance > 0n ? balance : 0n) : c.amountKobo;
      const shortfall = c.amountKobo - fromWallet;
      const receivable =
        shortfall > 0n
          ? await this.ledger.ensureAccount(
              tx,
              agentReceivable(c.agentId),
              'Agent receivable',
              'ASSET',
            )
          : null;
      const { transaction } = await this.ledger.post(tx, {
        kind: 'commission.reversed',
        idempotencyKey: `commission:${id}:reverse`,
        description: `Commission reversed — ${c.order.orderNumber}`,
        orderId: c.orderId,
        createdById: actorId,
        entries: [
          { accountCode: COMMISSION_EXPENSE, direction: 'CREDIT', amountKobo: c.amountKobo },
          { accountId: wallet.ledgerAccountId, direction: 'DEBIT', amountKobo: fromWallet },
          ...(receivable
            ? [{ accountId: receivable.id, direction: 'DEBIT' as const, amountKobo: shortfall }]
            : []),
        ],
      });
      reversalId = transaction.id;
      if (fromWallet > 0n)
        await this.feed.record(tx, {
          userId: c.agent.userId,
          orderId: c.orderId,
          type: 'COMMISSION',
          direction: 'DEBIT',
          amountKobo: fromWallet,
          description: `Commission reversed — ${c.order.orderNumber}`,
          reference: `commission-reversal-${id}`,
        });
    }
    const updated = await tx.agentCommission.update({
      where: { id },
      data: {
        status: 'REVERSED',
        reversedAt: new Date(),
        reversalReason: reason.slice(0, 255),
        reversalLedgerTxId: reversalId,
      },
    });
    await this.audit.record(
      {
        action: 'commission.reverse',
        actorType: actorId ? 'STAFF' : 'SYSTEM',
        actorId,
        entityType: 'agent_commission',
        entityId: id,
        before: { status: c.status },
        after: { status: 'REVERSED' },
        metadata: { reason, amountKobo: c.amountKobo.toString(), orderId: c.orderId },
      },
      tx,
    );
    return updated;
  }

  async reverseManually(actor: Principal, id: string, reason: string) {
    const c = await this.prisma.agentCommission.findUnique({ where: { id } });
    if (!c) throw AppError.notFound('COMMISSION_NOT_FOUND', 'Commission not found');
    if (c.status === 'REVERSED')
      throw AppError.conflict('ALREADY_REVERSED', 'This commission is already reversed.');
    const updated = await this.prisma.$transaction(async (tx) => {
      await lockRow(tx, 'orders', c.orderId); // Same lock order as order reversal.
      return this.reverseOne(tx, id, reason, actor.userId);
    });
    return commissionDto(updated);
  }

  // ── Reading ──

  async listForAgent(
    agentId: string,
    q: { status?: CommissionStatus; page: number; pageSize: number },
  ) {
    const where = { agentId, ...(q.status ? { status: q.status } : {}) };
    const [rows, total, owed] = await Promise.all([
      this.prisma.agentCommission.findMany({
        where,
        include: { order: { select: { orderNumber: true, createdAt: true } } },
        orderBy: { createdAt: 'desc' },
        skip: (q.page - 1) * q.pageSize,
        take: q.pageSize,
      }),
      this.prisma.agentCommission.count({ where }),
      this.prisma.ledgerAccount.findUnique({
        where: { code: agentReceivable(agentId) },
        select: { balanceKobo: true },
      }),
    ]);
    return {
      rows: rows.map(commissionDto),
      total,
      /** Clawbacks not yet recovered; taken from the next commissions. */
      owedKobo: kobo(owed?.balanceKobo ?? 0n),
    };
  }

  async adminList(q: {
    agentId?: string;
    status?: CommissionStatus;
    page: number;
    pageSize: number;
  }) {
    const where = {
      ...(q.agentId ? { agentId: q.agentId } : {}),
      ...(q.status ? { status: q.status } : {}),
    };
    const [rows, total] = await Promise.all([
      this.prisma.agentCommission.findMany({
        where,
        include: {
          order: { select: { orderNumber: true, createdAt: true } },
          agent: { select: { businessName: true } },
        },
        orderBy: { createdAt: 'desc' },
        skip: (q.page - 1) * q.pageSize,
        take: q.pageSize,
      }),
      this.prisma.agentCommission.count({ where }),
    ]);
    return {
      rows: rows.map((r) => ({
        ...commissionDto(r),
        agentId: r.agentId,
        agentBusinessName: r.agent.businessName,
        ruleSnapshot: r.ruleSnapshot,
      })),
      total,
    };
  }

  // ── Rules ──

  /** Services and products a rule can target (for the rule form; names only). */
  async ruleTargets() {
    const services = await this.prisma.service.findMany({
      orderBy: { sortOrder: 'asc' },
      select: {
        id: true,
        name: true,
        kind: true,
        isActive: true,
        products: {
          where: { isActive: true },
          orderBy: { sortOrder: 'asc' },
          select: { id: true, name: true },
        },
      },
    });
    return { services };
  }

  async listRules(q: { serviceId?: string; kind?: CommissionKind; activeAt?: Date }) {
    const at = q.activeAt;
    const rules = await this.prisma.commissionRule.findMany({
      where: {
        ...(q.serviceId ? { serviceId: q.serviceId } : {}),
        ...(q.kind ? { kind: q.kind } : {}),
        ...(at
          ? {
              effectiveFrom: { lte: at },
              OR: [{ effectiveTo: null }, { effectiveTo: { gt: at } }],
            }
          : {}),
      },
      orderBy: [{ serviceId: 'asc' }, { kind: 'asc' }, { effectiveFrom: 'desc' }],
      take: 500,
    });
    return rules.map(ruleDto);
  }

  private async assertRuleTargets(input: CommissionRuleInput) {
    const service = await this.prisma.service.findUnique({ where: { id: input.serviceId } });
    if (!service) throw AppError.validation([{ path: 'serviceId', message: 'Unknown service' }]);
    if (input.productId) {
      const p = await this.prisma.serviceProduct.findUnique({ where: { id: input.productId } });
      if (p?.serviceId !== input.serviceId)
        throw AppError.validation([
          { path: 'productId', message: 'The product does not belong to this service' },
        ]);
    }
    return service;
  }

  /** Shows what a draft rule pays, what it replaces, and where it would exceed the margin. */
  async preview(input: CommissionRuleInput, samples?: string[]) {
    const service = await this.assertRuleTargets(input);
    const draft = {
      bps: input.bps ?? null,
      flatKobo: input.flatKobo ? BigInt(input.flatKobo) : null,
      capKobo: input.capKobo ? BigInt(input.capKobo) : null,
    };
    const amounts = samples?.map((s) => BigInt(s)) ?? DEFAULT_SAMPLES;
    const at = input.effectiveFrom ? new Date(input.effectiveFrom) : new Date();
    const rules = (
      await this.prisma.commissionRule.findMany({ where: { serviceId: service.id } })
    ).map((r) => ({ ...r, kind: r.kind }));
    const tiers = input.agentTier ? [input.agentTier] : [...AGENT_TIERS];
    const products = await this.prisma.serviceProduct.findMany({
      where: {
        serviceId: service.id,
        isActive: true,
        ...(input.productId ? { id: input.productId } : {}),
      },
      orderBy: { sortOrder: 'asc' },
      take: 20,
    });

    const byProduct = [];
    for (const p of products) {
      for (const tier of tiers) {
        const current = pickCommissionRule(rules, {
          kind: input.kind,
          serviceId: service.id,
          productId: p.id,
          agentTier: tier,
          at,
        });
        // Margin check uses the agent price for SALE (what agents pay) and the customer price
        // for REFERRAL (referred customers buy at customer prices).
        const face = p.faceValueKobo ?? amounts[1] ?? 100_000n;
        const quote = await this.pricing
          .quote(p.id, {
            audience: input.kind === 'SALE' ? 'AGENT' : 'CUSTOMER',
            agentTier: tier,
            amountKobo: p.faceValueKobo === null ? face : undefined,
          })
          .catch(() => null);
        const commission = quote ? computeCommission(draft, quote.unitPriceKobo) : null;
        const margin =
          quote && quote.unitCostKobo !== null ? quote.unitPriceKobo - quote.unitCostKobo : null;
        byProduct.push({
          productId: p.id,
          product: p.name,
          tier,
          priceKobo: quote ? kobo(quote.unitPriceKobo) : null,
          expectedMarginKobo: margin === null ? null : kobo(margin),
          commissionKobo: commission === null ? null : kobo(commission),
          exceedsMargin: margin !== null && commission !== null && commission > margin,
          replaces: current ? ruleDto(current) : null,
        });
      }
    }
    return {
      service: service.name,
      samples: amounts.map((a) => ({
        saleKobo: kobo(a),
        commissionKobo: kobo(computeCommission(draft, a)),
        label: `${formatNaira(a)} sale → ${formatNaira(computeCommission(draft, a))}`,
      })),
      products: byProduct,
      warnings: byProduct.some((b) => b.exceedsMargin)
        ? ['This commission is more than the expected margin on some products.']
        : [],
    };
  }

  async requestRule(actor: Principal, input: CommissionRuleInput, reason: string) {
    await this.assertRuleTargets(input);
    const payload: RulePayload = {
      serviceId: input.serviceId,
      productId: input.productId ?? null,
      agentTier: input.agentTier ?? null,
      kind: input.kind,
      name: input.name ?? null,
      bps: input.bps ?? null,
      flatKobo: input.flatKobo ?? null,
      capKobo: input.capKobo ?? null,
      effectiveFrom: input.effectiveFrom ?? new Date().toISOString(),
      effectiveTo: input.effectiveTo ?? null,
    };
    const approval = await this.prisma.$transaction((tx) =>
      this.approvals.request(tx, {
        action: 'commission_rule.create',
        entityType: 'commission_rule',
        payload,
        reason,
        requester: actor,
      }),
    );
    return { status: 'PENDING_APPROVAL' as const, approvalId: approval.id };
  }

  async requestRetire(actor: Principal, ruleId: string, reason: string) {
    const rule = await this.prisma.commissionRule.findUnique({ where: { id: ruleId } });
    if (!rule) throw AppError.notFound('RULE_NOT_FOUND', 'Commission rule not found');
    if (rule.effectiveTo && rule.effectiveTo <= new Date())
      throw new AppError(
        'RULE_ALREADY_ENDED',
        'This rule has already ended.',
        HttpStatus.UNPROCESSABLE_ENTITY,
      );
    const approval = await this.prisma.$transaction((tx) =>
      this.approvals.request(tx, {
        action: 'commission_rule.retire',
        entityType: 'commission_rule',
        entityId: ruleId,
        payload: { ruleId },
        reason,
        requester: actor,
      }),
    );
    return { status: 'PENDING_APPROVAL' as const, approvalId: approval.id };
  }

  /** For tests and the ops endpoint: accrue now (normally driven by the outbox). */
  async accrueNow(orderId: string) {
    try {
      return (await this.accrue(orderId)).map(commissionDto);
    } catch (err) {
      if (isUniqueViolation(err)) return [];
      throw err;
    }
  }
}
