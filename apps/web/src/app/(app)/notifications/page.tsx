'use client';

import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Bell } from 'lucide-react';
import Link from 'next/link';
import { Button, Card, EmptyState, Skeleton, cn } from '@servora/ui';
import { PageHeader } from '@/components/app-shell';
import { type Paginated, api, errorMessage } from '@/lib/api';
import { dateTime } from '@/lib/format';
import type { Notification } from '@/lib/types';

export default function NotificationsPage() {
  const qc = useQueryClient();
  const q = useInfiniteQuery({
    queryKey: ['notifications', 'list'],
    queryFn: ({ pageParam }) =>
      api<Paginated<Notification>>('/notifications', { query: { page: pageParam, pageSize: 20 } }),
    initialPageParam: 1,
    getNextPageParam: (last) => (last.page < last.totalPages ? last.page + 1 : undefined),
  });
  const refresh = () => qc.invalidateQueries({ queryKey: ['notifications'] });
  const readAll = useMutation({
    mutationFn: () => api('/notifications/read-all', { method: 'POST' }),
    onSuccess: refresh,
  });
  const read = useMutation({
    mutationFn: (id: string) => api(`/notifications/${id}/read`, { method: 'POST' }),
    onSuccess: refresh,
  });
  const items = q.data?.pages.flatMap((p) => p.data) ?? [];

  return (
    <div className="mx-auto max-w-2xl">
      <PageHeader
        title="Notifications"
        action={
          items.some((n) => !n.readAt) ? (
            <Button
              variant="secondary"
              size="sm"
              onClick={() => readAll.mutate()}
              loading={readAll.isPending}
            >
              Mark all as read
            </Button>
          ) : null
        }
      />
      <Card className="p-0 sm:p-0">
        {q.isLoading ? (
          <div className="grid gap-3 p-5">
            {[0, 1, 2].map((i) => (
              <Skeleton key={i} className="h-16" />
            ))}
          </div>
        ) : q.isError ? (
          <EmptyState
            title="Couldn't load notifications"
            description={errorMessage(q.error)}
            action={
              <Button variant="secondary" onClick={() => void q.refetch()}>
                Try again
              </Button>
            }
          />
        ) : items.length === 0 ? (
          <EmptyState
            icon={<Bell />}
            title="You're all caught up"
            description="Payment confirmations, deliveries and support replies will appear here."
          />
        ) : (
          <ul className="divide-y divide-border">
            {items.map((n) => {
              const body = (
                <>
                  <span className="flex items-start justify-between gap-3">
                    <span className={cn('font-medium', !n.readAt && 'font-semibold')}>
                      {!n.readAt ? (
                        <span
                          className="mr-2 inline-block size-2 rounded-full bg-primary align-middle"
                          aria-label="Unread"
                        />
                      ) : null}
                      {n.title}
                    </span>
                    <time className="shrink-0 text-xs text-muted-foreground" dateTime={n.createdAt}>
                      {dateTime(n.createdAt)}
                    </time>
                  </span>
                  <span className="mt-1 block text-sm text-muted-foreground">{n.body}</span>
                </>
              );
              return (
                <li key={n.id}>
                  {n.link ? (
                    <Link
                      href={n.link}
                      onClick={() => !n.readAt && read.mutate(n.id)}
                      className="block px-5 py-4 hover:bg-surface-muted"
                    >
                      {body}
                    </Link>
                  ) : (
                    <button
                      type="button"
                      onClick={() => !n.readAt && read.mutate(n.id)}
                      className="block w-full px-5 py-4 text-left hover:bg-surface-muted"
                    >
                      {body}
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </Card>
      {q.hasNextPage ? (
        <div className="mt-4 text-center">
          <Button
            variant="secondary"
            onClick={() => void q.fetchNextPage()}
            loading={q.isFetchingNextPage}
          >
            Load more
          </Button>
        </div>
      ) : null}
    </div>
  );
}
