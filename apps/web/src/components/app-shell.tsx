'use client';

import { useQuery } from '@tanstack/react-query';
import { Bell, Home, LifeBuoy, LogOut, Receipt, ShoppingBag, User, Wallet } from 'lucide-react';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { type ReactNode, useEffect } from 'react';
import { Button, Skeleton, cn } from '@servora/ui';
import { api } from '@/lib/api';
import { isPartnerOnly, securityPending, useMe, useSignOut } from '@/lib/auth';
import { Logo } from './logo';
import { ThemeToggle } from './theme-toggle';

const NAV = [
  { href: '/dashboard', label: 'Home', icon: Home },
  { href: '/buy', label: 'Buy', icon: ShoppingBag },
  { href: '/orders', label: 'Orders', icon: Receipt },
  { href: '/wallet', label: 'Wallet', icon: Wallet },
  { href: '/profile', label: 'Profile', icon: User },
] as const;

function active(pathname: string, href: string) {
  return pathname === href || pathname.startsWith(`${href}/`);
}

/** Signed-in layout: redirects to sign-in when there is no session. */
export function AppShell({ children }: { children: ReactNode }) {
  const me = useMe();
  const pathname = usePathname();
  const router = useRouter();
  const signOut = useSignOut();
  const unread = useQuery({
    queryKey: ['notifications', 'unread'],
    queryFn: () => api<{ count: number }>('/notifications/unread-count'),
    enabled: Boolean(me.data),
    refetchInterval: 60_000,
  });

  useEffect(() => {
    // Only redirect on a fresh "signed out" answer, never on a stale cached one.
    if (me.data === null && !me.isFetching) {
      const next = `${window.location.pathname}${window.location.search}`;
      router.replace(`/login?next=${encodeURIComponent(next)}`);
    } else if (me.data && securityPending(me.data)) {
      router.replace('/security');
    } else if (me.data && isPartnerOnly(me.data)) {
      router.replace('/partner');
    }
  }, [me.data, me.isFetching, router]);

  if (!me.data || securityPending(me.data) || isPartnerOnly(me.data)) {
    return (
      <div className="mx-auto grid max-w-3xl gap-4 px-4 py-10" aria-busy="true">
        <span className="sr-only" role="status">
          Loading your account…
        </span>
        <Skeleton className="h-8 w-40" />
        <Skeleton className="h-32" />
        <Skeleton className="h-48" />
      </div>
    );
  }

  const count = unread.data?.count ?? 0;
  return (
    <div className="flex min-h-dvh flex-col pb-20 md:pb-0">
      <header className="sticky top-0 z-30 border-b border-border bg-background/90 backdrop-blur">
        <div className="mx-auto flex h-16 max-w-6xl items-center justify-between gap-4 px-4">
          <Logo href="/dashboard" />
          <nav aria-label="Account" className="hidden items-center gap-1 md:flex">
            {NAV.map((n) => (
              <Link
                key={n.href}
                href={n.href}
                aria-current={active(pathname, n.href) ? 'page' : undefined}
                className={cn(
                  'rounded-control px-3 py-2 text-sm font-medium text-muted-foreground hover:bg-surface-muted hover:text-foreground',
                  active(pathname, n.href) &&
                    'bg-primary-soft text-primary-soft-foreground hover:bg-primary-soft hover:text-primary-soft-foreground',
                )}
              >
                {n.label}
              </Link>
            ))}
            <Link
              href="/requests"
              aria-current={active(pathname, '/requests') ? 'page' : undefined}
              className={cn(
                'rounded-control px-3 py-2 text-sm font-medium text-muted-foreground hover:bg-surface-muted hover:text-foreground',
                active(pathname, '/requests') &&
                  'bg-primary-soft text-primary-soft-foreground hover:bg-primary-soft hover:text-primary-soft-foreground',
              )}
            >
              Requests
            </Link>
            <Link
              href="/support"
              aria-current={active(pathname, '/support') ? 'page' : undefined}
              className="rounded-control px-3 py-2 text-sm font-medium text-muted-foreground hover:bg-surface-muted hover:text-foreground"
            >
              Support
            </Link>
          </nav>
          <div className="flex items-center gap-1">
            <Link
              href="/notifications"
              className="relative grid size-10 place-items-center rounded-control hover:bg-surface-muted"
              aria-label={count > 0 ? `Notifications, ${count} unread` : 'Notifications'}
            >
              <Bell className="size-5" aria-hidden="true" />
              {count > 0 ? (
                <span
                  aria-hidden="true"
                  className="absolute right-1 top-1 grid min-w-4 place-items-center rounded-full bg-danger px-1 text-[0.65rem] font-bold leading-4 text-white dark:text-background"
                >
                  {count > 9 ? '9+' : count}
                </span>
              ) : null}
            </Link>
            <Link
              href="/support"
              className="grid size-10 place-items-center rounded-control hover:bg-surface-muted md:hidden"
              aria-label="Support"
            >
              <LifeBuoy className="size-5" aria-hidden="true" />
            </Link>
            <ThemeToggle />
            <Button
              variant="ghost"
              size="icon"
              onClick={() => void signOut()}
              aria-label="Sign out"
              title="Sign out"
            >
              <LogOut className="size-5" aria-hidden="true" />
            </Button>
          </div>
        </div>
      </header>
      <main id="main" className="mx-auto w-full max-w-6xl flex-1 px-4 py-6 sm:py-8">
        {children}
      </main>
      <nav
        aria-label="Account"
        className="fixed inset-x-0 bottom-0 z-30 border-t border-border bg-surface pb-[env(safe-area-inset-bottom)] md:hidden"
      >
        <ul className="grid grid-cols-5">
          {NAV.map((n) => {
            const on = active(pathname, n.href);
            return (
              <li key={n.href}>
                <Link
                  href={n.href}
                  aria-current={on ? 'page' : undefined}
                  className={cn(
                    'flex flex-col items-center gap-0.5 py-2 text-xs font-medium text-muted-foreground',
                    on && 'text-primary',
                  )}
                >
                  <n.icon className="size-5" aria-hidden="true" />
                  {n.label}
                </Link>
              </li>
            );
          })}
        </ul>
      </nav>
    </div>
  );
}

export function PageHeader({
  title,
  description,
  action,
}: {
  title: string;
  description?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="mb-6 flex flex-wrap items-end justify-between gap-3">
      <div>
        <h1 className="text-2xl font-bold tracking-tight sm:text-3xl">{title}</h1>
        {description ? <p className="mt-1 text-muted-foreground">{description}</p> : null}
      </div>
      {action}
    </div>
  );
}
