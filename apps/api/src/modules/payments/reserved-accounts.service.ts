import { HttpStatus, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import type { ReservedAccountRequestInput } from '@servora/shared';
import { AppError } from '../../common/errors/app-error.js';
import { JobRegistry } from '../../common/jobs/job-registry.js';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import type { Principal } from '../../common/security/principal.js';
import type { ReservedAccount } from '../../generated/prisma/client.js';
import {
  type GatewayCode,
  type ReservedAccountDetails,
  type ReservedBankAccount,
  ReservedAccountRefusedError,
  supportsReservedAccounts,
} from '../../integrations/payments/payment-gateway.port.js';
import { AuditService } from '../audit/audit.service.js';
import { GatewayRegistry } from './gateway.registry.js';
import { PaymentsService } from './payments.service.js';

const GATEWAY: GatewayCode = 'MONNIFY';

/** Deterministic per wallet, so a repeated or concurrent request can only ever find one account. */
export const reservedAccountReference = (walletId: string) =>
  `SVRW${walletId.replace(/-/g, '').toUpperCase()}`;

export function reservedAccountDto(r: ReservedAccount) {
  return {
    id: r.id,
    gateway: r.gateway,
    accountName: r.accountName,
    status: r.status,
    accounts: r.accounts as unknown as ReservedBankAccount[],
    createdAt: r.createdAt,
  };
}

/**
 * Dedicated bank accounts that fund a wallet by transfer (ADR-0017).
 *
 * - Creating one sends the owner's BVN or NIN to the gateway (bank KYC); we never store it.
 * - A transfer webhook is only a hint: the transfer is verified with the gateway by its
 *   transaction reference, then recorded as a WALLET_FUNDING payment keyed on that reference
 *   (redeliveries and replays cannot credit twice) and credited by the same code as card funding.
 */
@Injectable()
export class ReservedAccountsService implements OnModuleInit {
  private readonly logger = new Logger(ReservedAccountsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly gateways: GatewayRegistry,
    private readonly payments: PaymentsService,
    private readonly audit: AuditService,
    private readonly jobs: JobRegistry,
  ) {}

  onModuleInit(): void {
    this.jobs.register<{ gateway: string; transactionReference: string; webhookEventId?: string }>({
      topic: 'payment.reserved_transfer',
      queue: 'payments',
      attempts: 8,
      backoffMs: 10_000,
      handler: async (p) => {
        const note = await this.processTransfer(p.gateway, p.transactionReference);
        if (p.webhookEventId)
          await this.prisma.webhookEvent.update({
            where: { id: p.webhookEventId },
            data: { processedAt: new Date(), error: note },
          });
      },
    });
  }

  private gateway() {
    const g = this.gateways.require(GATEWAY);
    if (!supportsReservedAccounts(g))
      throw new AppError(
        'RESERVED_ACCOUNTS_UNAVAILABLE',
        'Bank transfer funding is not available right now.',
        HttpStatus.SERVICE_UNAVAILABLE,
      );
    return g;
  }

  async forWallet(walletId: string) {
    const rows = await this.prisma.reservedAccount.findMany({ where: { walletId } });
    return rows.map(reservedAccountDto);
  }

  /**
   * Returns the wallet's dedicated account, creating it at the gateway if needed.
   * `owner` is what the bank shows to people sending money (business or person name).
   */
  async ensureForWallet(
    actor: Principal,
    walletId: string,
    owner: { accountName: string; customerName: string; email: string | null },
    input: ReservedAccountRequestInput,
  ) {
    const existing = await this.prisma.reservedAccount.findUnique({
      where: { walletId_gateway: { walletId, gateway: GATEWAY } },
    });
    if (existing) return reservedAccountDto(existing);
    const email = input.email ?? owner.email;
    if (!email)
      throw AppError.validation([
        { path: 'email', message: 'Add an email address for bank transfer notifications' },
      ]);
    const gateway = this.gateway();
    const accountReference = reservedAccountReference(walletId);

    let details: ReservedAccountDetails | null = null;
    try {
      details = await gateway.createReservedAccount({
        accountReference,
        accountName: owner.accountName.slice(0, 60),
        customerName: owner.customerName.slice(0, 100),
        email,
        ...(input.idType === 'BVN' ? { bvn: input.idNumber } : { nin: input.idNumber }),
      });
    } catch (err) {
      // Unknown outcome or a refusal: look it up rather than retry blindly. A duplicate or a
      // create that succeeded before a timeout shows up here.
      try {
        details = await gateway.getReservedAccount(accountReference);
      } catch (lookupErr) {
        this.logger.warn({ err: lookupErr, walletId }, 'Reserved account lookup failed');
        throw new AppError(
          'GATEWAY_UNAVAILABLE',
          'We could not reach the bank partner. Try again in a few minutes.',
          HttpStatus.SERVICE_UNAVAILABLE,
        );
      }
      if (!details) {
        const refused = err instanceof ReservedAccountRefusedError;
        this.logger.warn({ err, walletId }, 'Reserved account not created');
        await this.audit.record({
          action: 'reserved_account.create',
          actorId: actor.userId,
          entityType: 'wallet',
          entityId: walletId,
          outcome: 'FAILURE',
          metadata: { idType: input.idType, refused },
        });
        throw refused
          ? new AppError(
              'RESERVED_ACCOUNT_REFUSED',
              `The bank could not open the account. Check the ${input.idType} and try again.`,
              HttpStatus.UNPROCESSABLE_ENTITY,
            )
          : new AppError(
              'GATEWAY_UNAVAILABLE',
              'We could not reach the bank partner. Try again in a few minutes.',
              HttpStatus.SERVICE_UNAVAILABLE,
            );
      }
    }
    if (details.accountReference !== accountReference)
      throw new Error('Gateway returned a different reserved account');

    await this.prisma.$transaction(async (tx) => {
      await tx.reservedAccount.createMany({
        data: [
          {
            walletId,
            gateway: GATEWAY,
            accountReference,
            accountName: (details.accountName || owner.accountName).slice(0, 160),
            accounts: details.accounts as never,
            status: details.status.slice(0, 16),
            createdById: actor.userId,
          },
        ],
        skipDuplicates: true,
      });
      // The identity number is never written anywhere, including the audit trail.
      await this.audit.record(
        {
          action: 'reserved_account.create',
          actorId: actor.userId,
          entityType: 'wallet',
          entityId: walletId,
          metadata: { idType: input.idType, banks: details.accounts.length },
        },
        tx,
      );
    });
    const row = await this.prisma.reservedAccount.findUniqueOrThrow({
      where: { walletId_gateway: { walletId, gateway: GATEWAY } },
    });
    return reservedAccountDto(row);
  }

  /**
   * Verifies one incoming transfer with the gateway and credits the wallet. Throws when the
   * gateway cannot be reached (the job retries). Returns a note for the webhook log, or null.
   */
  async processTransfer(gatewayCode: string, transactionReference: string): Promise<string | null> {
    const gateway = this.gateways.find(gatewayCode);
    if (!gateway?.isConfigured() || !supportsReservedAccounts(gateway))
      throw new Error(`Gateway ${gatewayCode} cannot verify transfers`);
    const result = await gateway.verifyTransfer(transactionReference);
    if (result.status !== 'SUCCESS') return `transfer ${result.status.toLowerCase()}`;
    if (result.product?.type !== 'RESERVED_ACCOUNT') return 'not a reserved account transfer';
    const account = await this.prisma.reservedAccount.findUnique({
      where: { accountReference: result.product.reference },
    });
    if (!account) {
      await this.audit.record({
        action: 'payment.reserved_unknown_account',
        actorType: 'SYSTEM',
        actorId: null,
        outcome: 'FAILURE',
        metadata: { transactionReference, accountReference: result.product.reference },
      });
      return 'unknown reserved account';
    }
    const paid = result.amountKobo!;
    await this.prisma.paymentRecord.createMany({
      data: [
        {
          walletId: account.walletId,
          purpose: 'WALLET_FUNDING',
          gateway: account.gateway,
          // The gateway's own payment reference, so the sweeper can re-verify it there.
          reference: (result.paymentReference ?? `RA-${transactionReference}`).slice(0, 64),
          gatewayReference: transactionReference,
          expectedKobo: paid,
          status: 'PENDING',
        },
      ],
      skipDuplicates: true,
    });
    const payment = await this.prisma.paymentRecord.findUniqueOrThrow({
      where: {
        gateway_gatewayReference: {
          gateway: account.gateway,
          gatewayReference: transactionReference,
        },
      },
    });
    if (payment.walletId !== account.walletId)
      throw new Error('Transfer already recorded against a different wallet');
    await this.payments.apply(payment.id, result);
    return null;
  }
}
