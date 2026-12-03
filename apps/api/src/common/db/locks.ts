import { Prisma } from '../../generated/prisma/client.js';
import type { PrismaTx } from '../prisma/prisma.service.js';

const LOCKABLE = [
  'orders',
  'payment_records',
  'refunds',
  'wallets',
  'provider_transactions',
  'approval_requests',
  'users',
  'service_requests',
  'agents',
  'agent_commissions',
  'organizations',
] as const;
type Lockable = (typeof LOCKABLE)[number];

/**
 * Row lock (`SELECT … FOR UPDATE`) inside an interactive transaction. Serialises concurrent
 * state changes on the same entity (payment verification, refunds, wallet debits).
 * Returns false if the row does not exist.
 */
export async function lockRow(tx: PrismaTx, table: Lockable, id: string): Promise<boolean> {
  if (!LOCKABLE.includes(table)) throw new Error(`Table not lockable: ${table}`);
  const rows = await tx.$queryRaw<Array<{ id: string }>>(
    Prisma.sql`SELECT id FROM ${Prisma.raw(`"${table}"`)} WHERE id = ${id}::uuid FOR UPDATE`,
  );
  return rows.length === 1;
}
