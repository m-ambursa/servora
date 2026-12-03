import Link from 'next/link';
import { Badge } from '@servora/ui';
import { STATUS_TEXT, STATUS_TONE, dateTime, naira } from '@/lib/format';
import type { Order, OrderStatus } from '@/lib/types';

export function StatusBadge({ status }: { status: OrderStatus }) {
  return <Badge tone={STATUS_TONE[status]}>{STATUS_TEXT[status]}</Badge>;
}

export function beneficiaryOf(o: Pick<Order, 'beneficiary'>): string | null {
  const b = o.beneficiary ?? {};
  return b.phone ?? b.meterNumber ?? b.smartcardNumber ?? null;
}

export function OrderRow({ order }: { order: Order }) {
  const to = beneficiaryOf(order);
  return (
    <li>
      <Link
        href={`/orders/${order.id}`}
        className="flex items-center justify-between gap-4 px-4 py-3 hover:bg-surface-muted sm:px-5"
      >
        <span className="min-w-0">
          <span className="block truncate font-medium">
            {order.service}
            {to ? <span className="text-muted-foreground"> · {to}</span> : null}
          </span>
          <span className="block text-sm text-muted-foreground">
            {order.orderNumber} · {dateTime(order.createdAt)}
          </span>
        </span>
        <span className="flex shrink-0 flex-col items-end gap-1">
          <span className="font-semibold">{naira(order.totalKobo)}</span>
          <StatusBadge status={order.status} />
        </span>
      </Link>
    </li>
  );
}
