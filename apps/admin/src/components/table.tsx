'use client';

import Link from 'next/link';
import type { ReactNode } from 'react';
import { Alert, Button, EmptyState, Skeleton } from '@servora/ui';
import { errorMessage } from '@/lib/api';

export interface Column<T> {
  key: string;
  header: string;
  cell: (row: T) => ReactNode;
  align?: 'right';
  /** Hidden on narrow screens. */
  wide?: boolean;
}

/**
 * Data table with loading, error and empty states. On narrow screens it scrolls sideways
 * inside its own box, so the page itself never does.
 */
export function DataTable<T>({
  columns,
  rows,
  rowKey,
  rowHref,
  loading,
  error,
  empty = 'Nothing to show.',
  caption,
}: {
  columns: Column<T>[];
  rows: T[] | undefined;
  rowKey: (row: T) => string;
  rowHref?: (row: T) => string;
  loading?: boolean;
  error?: unknown;
  empty?: string;
  caption: string;
}) {
  if (error) return <Alert tone="danger">{errorMessage(error)}</Alert>;
  if (loading || !rows)
    return (
      <div className="grid gap-2" aria-busy="true" aria-label="Loading">
        {Array.from({ length: 5 }, (_, i) => (
          <Skeleton key={i} className="h-10" />
        ))}
      </div>
    );
  if (rows.length === 0) return <EmptyState title={empty} />;
  return (
    <div className="overflow-x-auto rounded-card border border-border">
      <table className="w-full min-w-[40rem] border-collapse text-sm">
        <caption className="sr-only">{caption}</caption>
        <thead className="bg-surface-muted text-left">
          <tr>
            {columns.map((c) => (
              <th
                key={c.key}
                scope="col"
                className={`px-3 py-2.5 font-semibold ${c.align === 'right' ? 'text-right' : ''} ${c.wide ? 'hidden md:table-cell' : ''}`}
              >
                {c.header}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => {
            const href = rowHref?.(row);
            return (
              <tr key={rowKey(row)} className="border-t border-border hover:bg-surface-muted/60">
                {columns.map((c, i) => (
                  <td
                    key={c.key}
                    className={`px-3 py-2.5 align-top ${c.align === 'right' ? 'text-right tabular-nums' : ''} ${c.wide ? 'hidden md:table-cell' : ''}`}
                  >
                    {href && i === 0 ? (
                      <Link href={href} className="font-medium text-primary hover:underline">
                        {c.cell(row)}
                      </Link>
                    ) : (
                      c.cell(row)
                    )}
                  </td>
                ))}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

export function Pager({
  page,
  totalPages,
  total,
  onPage,
}: {
  page: number;
  totalPages: number;
  total: number;
  onPage: (p: number) => void;
}) {
  if (total === 0) return null;
  return (
    <nav aria-label="Pages" className="flex items-center justify-between gap-2 text-sm">
      <span className="text-muted-foreground">
        {total.toLocaleString('en-NG')} {total === 1 ? 'result' : 'results'} · page {page} of{' '}
        {Math.max(totalPages, 1)}
      </span>
      <span className="flex gap-2">
        <Button size="sm" variant="secondary" disabled={page <= 1} onClick={() => onPage(page - 1)}>
          Previous
        </Button>
        <Button
          size="sm"
          variant="secondary"
          disabled={page >= totalPages}
          onClick={() => onPage(page + 1)}
        >
          Next
        </Button>
      </span>
    </nav>
  );
}

/** Label/value pairs for detail pages. */
export function Facts({ items }: { items: Array<[string, ReactNode]> }) {
  return (
    <dl className="grid gap-x-6 gap-y-3 sm:grid-cols-2">
      {items.map(([k, v]) => (
        <div key={k} className="grid gap-0.5">
          <dt className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{k}</dt>
          <dd className="break-words">{v ?? '—'}</dd>
        </div>
      ))}
    </dl>
  );
}
