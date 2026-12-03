import { randomUUID } from 'node:crypto';
import { HttpStatus, Injectable, type OnModuleInit } from '@nestjs/common';
import { PERMISSIONS } from '@servora/shared';
import { lockRow } from '../../common/db/locks.js';
import { AppError } from '../../common/errors/app-error.js';
import { kobo } from '../../common/money/kobo.js';
import { PrismaService, type PrismaTx } from '../../common/prisma/prisma.service.js';
import type { Principal } from '../../common/security/principal.js';
import { SettingsService } from '../../common/settings/settings.service.js';
import type { Wallet, WalletType } from '../../generated/prisma/client.js';
import { ApprovalService } from '../approvals/approval.service.js';
import { AuditService } from '../audit/audit.service.js';
import { PasswordService } from '../auth/password.service.js';
import { ActivityFeedService } from '../ledger/activity-feed.service.js';
import { ACCOUNTS, LedgerService } from '../ledger/ledger.service.js';

const PIN_MAX_FAILURES = 5;
const PIN_LOCK_MINUTES = 30;

export interface WalletAdjustmentPayload {
  walletId: string;
  direction: 'CREDIT' | 'DEBIT';
  amountKobo: string;
  reason: string;
  [key: string]: string;
}

@Injectable()
export class WalletService implements OnModuleInit {
  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SettingsService,
    private readonly ledger: LedgerService,
    private readonly feed: ActivityFeedService,
    private readonly passwords: PasswordService,
    private readonly approvals: ApprovalService,
    private readonly audit: AuditService,
  ) {}

  onModuleInit(): void {
    this.approvals.register({
      action: 'wallet.adjust',
      requestPermission: PERMISSIONS.WALLETS_ADJUST,
      approvePermission: PERMISSIONS.WALLETS_APPROVE_ADJUSTMENT,
      execute: async (tx, approval, approver) => {
        const p = approval.payload as WalletAdjustmentPayload;
        await this.applyAdjustment(tx, p, approval.id, approver.userId);
        return { walletId: p.walletId, direction: p.direction, amountKobo: p.amountKobo };
      },
    });
  }

  /** Wallet type for a user: approved agents transact from their agent wallet. */
  async typeFor(userId: string, tx?: PrismaTx): Promise<WalletType> {
    const agent = await (tx ?? this.prisma).agent.findUnique({
      where: { userId },
      select: { status: true },
    });
    return agent?.status === 'APPROVED' ? 'AGENT' : 'CUSTOMER';
  }

  async isEnabled(type: WalletType, tx?: PrismaTx): Promise<boolean> {
    return this.settings.get(
      type === 'AGENT'
        ? 'wallets.agent.enabled'
        : type === 'ORGANIZATION'
          ? 'wallets.organization.enabled'
          : 'wallets.customer.enabled',
      tx,
    );
  }

  async assertEnabled(type: WalletType, tx?: PrismaTx): Promise<void> {
    if (!(await this.isEnabled(type, tx))) {
      throw new AppError(
        'WALLET_DISABLED',
        'Wallets are not available for your account.',
        HttpStatus.FORBIDDEN,
      );
    }
  }

  async find(userId: string, type: WalletType, tx?: PrismaTx) {
    return (tx ?? this.prisma).wallet.findUnique({
      where: { userId_type: { userId, type } },
      include: { ledgerAccount: true },
    });
  }

  /** Creates the wallet and its ledger account on first use (serialised per user). */
  async getOrCreate(tx: PrismaTx, userId: string, type: WalletType) {
    const existing = await this.find(userId, type, tx);
    if (existing) return existing;
    await lockRow(tx, 'users', userId);
    const again = await this.find(userId, type, tx);
    if (again) return again;
    const walletId = randomUUID();
    const account = await this.ledger.ensureAccount(
      tx,
      `LIABILITY:WALLET:${walletId}`,
      `${type.toLowerCase()} wallet ${userId}`,
      'LIABILITY',
    );
    await tx.wallet.create({ data: { id: walletId, userId, type, ledgerAccountId: account.id } });
    return tx.wallet.findUniqueOrThrow({
      where: { id: walletId },
      include: { ledgerAccount: true },
    });
  }

  async findForOrganization(organizationId: string, tx?: PrismaTx) {
    return (tx ?? this.prisma).wallet.findUnique({
      where: { organizationId },
      include: { ledgerAccount: true },
    });
  }

  /** The organisation's single shared wallet, created on first use (serialised per organisation). */
  async getOrCreateForOrganization(tx: PrismaTx, organizationId: string) {
    const existing = await this.findForOrganization(organizationId, tx);
    if (existing) return existing;
    await lockRow(tx, 'organizations', organizationId);
    const again = await this.findForOrganization(organizationId, tx);
    if (again) return again;
    const walletId = randomUUID();
    const account = await this.ledger.ensureAccount(
      tx,
      `LIABILITY:WALLET:${walletId}`,
      `organization wallet ${organizationId}`,
      'LIABILITY',
    );
    await tx.wallet.create({
      data: { id: walletId, organizationId, type: 'ORGANIZATION', ledgerAccountId: account.id },
    });
    return tx.wallet.findUniqueOrThrow({
      where: { id: walletId },
      include: { ledgerAccount: true },
    });
  }

  async summary(userId: string) {
    const type = await this.typeFor(userId);
    const [enabled, wallet, user] = await Promise.all([
      this.isEnabled(type),
      this.find(userId, type),
      this.prisma.user.findUniqueOrThrow({
        where: { id: userId },
        select: { transactionPinHash: true },
      }),
    ]);
    return {
      type,
      enabled,
      walletId: wallet?.id ?? null,
      status: wallet?.status ?? 'ACTIVE',
      balanceKobo: kobo(wallet?.ledgerAccount.balanceKobo ?? 0n),
      hasPin: user.transactionPinHash !== null,
    };
  }

  async history(userId: string, page: number, pageSize: number) {
    const wallet = await this.find(userId, await this.typeFor(userId));
    if (!wallet) return { rows: [], total: 0 };
    const where = { accountId: wallet.ledgerAccountId };
    const [rows, total] = await Promise.all([
      this.prisma.ledgerEntry.findMany({
        where,
        include: {
          ledgerTransaction: { select: { kind: true, description: true, orderId: true } },
        },
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
      this.prisma.ledgerEntry.count({ where }),
    ]);
    return {
      rows: rows.map((e) => ({
        id: e.id,
        kind: e.ledgerTransaction.kind,
        description: e.ledgerTransaction.description,
        orderId: e.ledgerTransaction.orderId,
        // Liability account: CREDIT = money in, DEBIT = money out.
        direction: e.direction === 'CREDIT' ? 'IN' : 'OUT',
        amountKobo: kobo(e.amountKobo),
        balanceAfterKobo: kobo(e.balanceAfterKobo),
        createdAt: e.createdAt,
      })),
      total,
    };
  }

  // ── Transaction PIN ──

  async setPin(userId: string, pin: string, password: string): Promise<void> {
    const user = await this.prisma.user.findUniqueOrThrow({ where: { id: userId } });
    if (!(await this.passwords.verify(user.passwordHash, password))) {
      throw new AppError('INVALID_CREDENTIALS', 'Password is incorrect.', HttpStatus.UNAUTHORIZED);
    }
    if (/^(\d)\1{3}$/.test(pin) || ['1234', '4321', '0123', '9876'].includes(pin)) {
      throw AppError.validation([{ path: 'pin', message: 'Choose a less predictable PIN' }]);
    }
    await this.prisma.user.update({
      where: { id: userId },
      data: {
        transactionPinHash: await this.passwords.hash(pin),
        failedPinCount: 0,
        pinLockedUntil: null,
      },
    });
    await this.audit.record({
      action: 'wallet.pin.set',
      actorId: userId,
      entityType: 'user',
      entityId: userId,
    });
  }

  /** Verifies the PIN outside any business transaction so failure counts persist. */
  async verifyPin(userId: string, pin: string): Promise<void> {
    const user = await this.prisma.user.findUniqueOrThrow({ where: { id: userId } });
    if (!user.transactionPinHash)
      throw new AppError(
        'PIN_NOT_SET',
        'Set a transaction PIN first.',
        HttpStatus.UNPROCESSABLE_ENTITY,
      );
    if (user.pinLockedUntil && user.pinLockedUntil > new Date()) {
      throw new AppError(
        'PIN_LOCKED',
        'Too many incorrect PIN attempts. Try again later.',
        HttpStatus.LOCKED,
      );
    }
    if (await this.passwords.verify(user.transactionPinHash, pin)) {
      if (user.failedPinCount > 0)
        await this.prisma.user.update({
          where: { id: userId },
          data: { failedPinCount: 0, pinLockedUntil: null },
        });
      return;
    }
    const failures = user.failedPinCount + 1;
    const lock = failures >= PIN_MAX_FAILURES;
    await this.prisma.user.update({
      where: { id: userId },
      data: {
        failedPinCount: lock ? 0 : failures,
        pinLockedUntil: lock ? new Date(Date.now() + PIN_LOCK_MINUTES * 60_000) : null,
      },
    });
    await this.audit.recordSafely({
      action: 'wallet.pin.failed',
      actorId: userId,
      entityType: 'user',
      entityId: userId,
      outcome: 'FAILURE',
      metadata: { locked: lock },
    });
    throw new AppError(
      lock ? 'PIN_LOCKED' : 'INVALID_PIN',
      lock ? 'Too many incorrect PIN attempts. Try again later.' : 'Incorrect transaction PIN.',
      lock ? HttpStatus.LOCKED : HttpStatus.UNAUTHORIZED,
    );
  }

  assertActive(wallet: Pick<Wallet, 'status'>): void {
    if (wallet.status !== 'ACTIVE')
      throw new AppError(
        'WALLET_FROZEN',
        'This wallet is frozen. Contact support.',
        HttpStatus.FORBIDDEN,
      );
  }

  // ── Admin adjustments (maker–checker) ──

  async requestAdjustment(
    actor: Principal,
    walletId: string,
    input: { direction: 'CREDIT' | 'DEBIT'; amountKobo: bigint; reason: string },
  ) {
    const wallet = await this.prisma.wallet.findUnique({ where: { id: walletId } });
    if (!wallet) throw AppError.notFound('WALLET_NOT_FOUND', 'Wallet not found');
    const payload: WalletAdjustmentPayload = {
      walletId,
      direction: input.direction,
      amountKobo: input.amountKobo.toString(),
      reason: input.reason,
    };
    return this.prisma.$transaction(async (tx) => {
      const threshold = await this.settings.getKobo(
        'approvals.wallet_adjustment_threshold_kobo',
        tx,
      );
      if (threshold > 0n && input.amountKobo <= threshold) {
        const key = `adj-direct-${randomUUID()}`;
        await this.applyAdjustment(tx, payload, key, actor.userId);
        await this.audit.record(
          {
            action: 'wallet.adjust.direct',
            entityType: 'wallet',
            entityId: walletId,
            after: payload,
          },
          tx,
        );
        return { status: 'EXECUTED' as const, approvalId: null };
      }
      const approval = await this.approvals.request(tx, {
        action: 'wallet.adjust',
        entityType: 'wallet',
        entityId: walletId,
        payload,
        reason: input.reason,
        requester: actor,
      });
      return { status: 'PENDING_APPROVAL' as const, approvalId: approval.id };
    });
  }

  private async applyAdjustment(
    tx: PrismaTx,
    p: WalletAdjustmentPayload,
    key: string,
    actorId: string,
  ) {
    const wallet = await tx.wallet.findUniqueOrThrow({ where: { id: p.walletId } });
    const amount = BigInt(p.amountKobo);
    const credit = p.direction === 'CREDIT';
    await this.ledger.post(tx, {
      kind: credit ? 'wallet.adjustment.credit' : 'wallet.adjustment.debit',
      idempotencyKey: `wallet-adjustment:${key}`,
      description: `Wallet adjustment: ${p.reason}`,
      createdById: actorId,
      entries: [
        {
          accountCode: ACCOUNTS.WALLET_ADJUSTMENTS,
          direction: credit ? 'DEBIT' : 'CREDIT',
          amountKobo: amount,
        },
        {
          accountId: wallet.ledgerAccountId,
          direction: credit ? 'CREDIT' : 'DEBIT',
          amountKobo: amount,
        },
      ],
    });
    // Organisation wallets have no personal activity feed; their statement is the ledger.
    if (wallet.userId)
      await this.feed.record(tx, {
        userId: wallet.userId,
        type: 'ADJUSTMENT',
        direction: credit ? 'CREDIT' : 'DEBIT',
        amountKobo: amount,
        description: credit ? 'Wallet credit' : 'Wallet debit',
        reference: `adj-${key}`,
      });
  }
}
