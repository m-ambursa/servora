import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { PERMISSIONS } from '@servora/shared';
import { z } from 'zod';
import { AppError } from '../../common/errors/app-error.js';
import { kobo } from '../../common/money/kobo.js';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import { CurrentUser, RequirePermissions } from '../../common/security/decorators.js';
import type { Principal } from '../../common/security/principal.js';
import { paginated, paginationSchema, skipTake } from '../../common/validation/pagination.js';
import { ApiZodBody, ApiZodQuery, ZodPipe } from '../../common/validation/zod.js';
import { AuditService } from '../audit/audit.service.js';
import { ReconciliationService } from './reconciliation.service.js';

const accountsQuery = paginationSchema.extend({ codePrefix: z.string().max(64).optional() });
const resolveSchema = z.strictObject({ resolution: z.string().trim().min(5).max(1000) });

@ApiTags('admin')
@Controller('admin')
export class LedgerController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly recon: ReconciliationService,
    private readonly audit: AuditService,
  ) {}

  @Get('ledger/accounts')
  @RequirePermissions(PERMISSIONS.LEDGER_READ)
  @ApiZodQuery(accountsQuery)
  async accounts(@Query(new ZodPipe(accountsQuery)) q: z.output<typeof accountsQuery>) {
    const where = q.codePrefix ? { code: { startsWith: q.codePrefix } } : {};
    const [rows, total] = await Promise.all([
      this.prisma.ledgerAccount.findMany({
        where,
        orderBy: { code: 'asc' },
        ...skipTake(q.page, q.pageSize),
      }),
      this.prisma.ledgerAccount.count({ where }),
    ]);
    return paginated(
      rows.map((a) => ({
        id: a.id,
        code: a.code,
        name: a.name,
        type: a.type,
        normalSide: a.normalSide,
        balanceKobo: kobo(a.balanceKobo),
        allowNegative: a.allowNegative,
      })),
      total,
      q.page,
      q.pageSize,
    );
  }

  @Get('ledger/accounts/:id/entries')
  @RequirePermissions(PERMISSIONS.LEDGER_READ)
  @ApiZodQuery(paginationSchema)
  async entries(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Query(new ZodPipe(paginationSchema)) q: z.output<typeof paginationSchema>,
  ) {
    const [rows, total] = await Promise.all([
      this.prisma.ledgerEntry.findMany({
        where: { accountId: id },
        include: {
          ledgerTransaction: { select: { kind: true, description: true, orderId: true } },
        },
        orderBy: { createdAt: 'desc' },
        ...skipTake(q.page, q.pageSize),
      }),
      this.prisma.ledgerEntry.count({ where: { accountId: id } }),
    ]);
    return paginated(
      rows.map((e) => ({
        id: e.id,
        ledgerTransactionId: e.ledgerTransactionId,
        kind: e.ledgerTransaction.kind,
        description: e.ledgerTransaction.description,
        orderId: e.ledgerTransaction.orderId,
        direction: e.direction,
        amountKobo: kobo(e.amountKobo),
        balanceAfterKobo: kobo(e.balanceAfterKobo),
        createdAt: e.createdAt,
      })),
      total,
      q.page,
      q.pageSize,
    );
  }

  @Get('ledger/transactions/:id')
  @RequirePermissions(PERMISSIONS.LEDGER_READ)
  async transaction(@Param('id', new ParseUUIDPipe()) id: string) {
    const t = await this.prisma.ledgerTransaction.findUnique({
      where: { id },
      include: { entries: { include: { account: { select: { code: true } } } } },
    });
    if (!t) throw AppError.notFound();
    return {
      id: t.id,
      kind: t.kind,
      idempotencyKey: t.idempotencyKey,
      description: t.description,
      orderId: t.orderId,
      paymentRecordId: t.paymentRecordId,
      refundId: t.refundId,
      createdAt: t.createdAt,
      entries: t.entries.map((e) => ({
        account: e.account.code,
        direction: e.direction,
        amountKobo: kobo(e.amountKobo),
        balanceAfterKobo: kobo(e.balanceAfterKobo),
      })),
    };
  }

  @Get('reconciliation/runs')
  @RequirePermissions(PERMISSIONS.RECONCILIATION_READ)
  @ApiZodQuery(paginationSchema)
  async runs(@Query(new ZodPipe(paginationSchema)) q: z.output<typeof paginationSchema>) {
    const [rows, total] = await Promise.all([
      this.prisma.reconciliationRun.findMany({
        orderBy: { startedAt: 'desc' },
        ...skipTake(q.page, q.pageSize),
        include: { _count: { select: { items: true } } },
      }),
      this.prisma.reconciliationRun.count(),
    ]);
    return paginated(
      rows.map(({ _count, ...r }) => ({ ...r, itemCount: _count.items })),
      total,
      q.page,
      q.pageSize,
    );
  }

  @Get('reconciliation/runs/:id/items')
  @RequirePermissions(PERMISSIONS.RECONCILIATION_READ)
  async items(@Param('id', new ParseUUIDPipe()) id: string) {
    return {
      items: await this.prisma.reconciliationItem.findMany({
        where: { runId: id },
        orderBy: { createdAt: 'asc' },
      }),
    };
  }

  @Post('reconciliation/ledger-invariants')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.RECONCILIATION_MANAGE)
  @ApiOperation({ summary: 'Run ledger invariant checks now' })
  async runInvariants() {
    const result = await this.recon.runLedgerInvariants();
    await this.audit.record({
      action: 'reconciliation.ledger_invariants.run',
      entityType: 'reconciliation_run',
      entityId: result.runId,
    });
    return result;
  }

  @Post('reconciliation/items/:id/resolve')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.RECONCILIATION_MANAGE)
  @ApiZodBody(resolveSchema)
  async resolve(
    @CurrentUser() actor: Principal,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body(new ZodPipe(resolveSchema)) body: z.output<typeof resolveSchema>,
  ) {
    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.reconciliationItem.updateMany({
        where: { id, resolvedAt: null },
        data: { resolvedAt: new Date(), resolvedById: actor.userId, resolution: body.resolution },
      });
      if (updated.count !== 1)
        throw AppError.conflict('ITEM_ALREADY_RESOLVED', 'Item not found or already resolved.');
      await this.audit.record(
        {
          action: 'reconciliation.item.resolve',
          entityType: 'reconciliation_item',
          entityId: id,
          metadata: { resolution: body.resolution },
        },
        tx,
      );
      return { resolved: true };
    });
  }
}
