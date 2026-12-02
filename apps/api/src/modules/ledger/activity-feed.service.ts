import { Injectable } from '@nestjs/common';
import type { PrismaTx } from '../../common/prisma/prisma.service.js';
import type { EntryDirection, TransactionType } from '../../generated/prisma/client.js';

/** Customer-facing activity rows (display only; balances come from the ledger). Idempotent by reference. */
@Injectable()
export class ActivityFeedService {
  async record(
    tx: PrismaTx,
    row: {
      userId: string;
      orderId?: string | null;
      type: TransactionType;
      direction: EntryDirection;
      amountKobo: bigint;
      description: string;
      reference: string;
    },
  ): Promise<void> {
    await tx.transaction.createMany({
      data: [{ ...row, orderId: row.orderId ?? null, description: row.description.slice(0, 255) }],
      skipDuplicates: true,
    });
  }
}
