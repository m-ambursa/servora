'use client';

import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { type ReactNode, useEffect, useState } from 'react';
import { Alert, Button, Spinner } from '@servora/ui';
import { securityPending, useMe, useSignOut } from '@/lib/auth';
import { visibleNav } from '@/lib/nav';
import { Logo } from './logo';
import { ThemeToggle } from './theme-toggle';

function isActive(pathname: string, href: string) {
  return href === '/' ? pathname === '/' : pathname === href || pathname.startsWith(`${href}/`);
}

/**
 * Signed-in back office frame. Only staff with completed security steps get past it; everyone
 * else is sent to sign in or to finish setting up two-step verification. The API enforces every
 * permission again; hiding links here is only for clarity.
 */
export function Shell({ children }: { children: ReactNode }) {
  const { data: me, isLoading, error } = useMe();
  const router = useRouter();
  const pathname = usePathname();
  const signOut = useSignOut();
  const [menuOpen, setMenuOpen] = useState(false);

  useEffect(() => {
    if (isLoading) return;
    if (me === null) router.replace(`/login?next=${encodeURIComponent(pathname)}`);
    else if (me && me.isStaff && securityPending(me)) router.replace('/security');
  }, [me, isLoading, pathname, router]);

  useEffect(() => setMenuOpen(false), [pathname]);

  if (error)
    return (
      <main className="mx-auto max-w-md p-6">
        <Alert tone="danger">We could not load your account. Refresh the page to try again.</Alert>
      </main>
    );
  if (isLoading || !me || securityPending(me))
    return (
      <div className="grid min-h-dvh place-items-center">
        <Spinner label="Loading" />
      </div>
    );
  if (!me.isStaff)
    return (
      <main className="mx-auto grid max-w-md gap-4 p-6">
        <Alert tone="danger">This site is for Servora staff only.</Alert>
        <Button onClick={() => void signOut()}>Sign out</Button>
      </main>
    );

  const nav = visibleNav(me.permissions ?? []);
  const name = [me.firstName, me.lastName].filter(Boolean).join(' ') || me.email;

  const links = (
    <nav aria-label="Main" className="grid gap-5">
      {nav.map((g) => (
        <div key={g.group} className="grid gap-1">
          <p className="px-3 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            {g.group}
          </p>
          <ul className="grid gap-0.5">
            {g.items.map((i) => {
              const active = isActive(pathname, i.href);
              return (
                <li key={i.href}>
                  <Link
                    href={i.href}
                    aria-current={active ? 'page' : undefined}
                    className={`block rounded-control px-3 py-2 text-sm font-medium ${active ? 'bg-primary-soft text-primary-soft-foreground' : 'hover:bg-surface-muted'}`}
                  >
                    {i.label}
                  </Link>
                </li>
              );
            })}
          </ul>
        </div>
      ))}
    </nav>
  );

  return (
    <div className="min-h-dvh lg:grid lg:grid-cols-[15rem_1fr]">
      <aside className="hidden border-r border-border bg-surface p-4 lg:block">
        <div className="sticky top-4 grid max-h-[calc(100dvh-2rem)] gap-6 overflow-y-auto">
          <Logo />
          {links}
        </div>
      </aside>
      <div className="min-w-0">
        <header className="sticky top-0 z-30 flex items-center justify-between gap-3 border-b border-border bg-surface/95 px-4 py-2 backdrop-blur">
          <div className="flex items-center gap-2 lg:hidden">
            <Button
              variant="ghost"
              size="sm"
              aria-expanded={menuOpen}
              aria-controls="mobile-nav"
              onClick={() => setMenuOpen((o) => !o)}
            >
              Menu
            </Button>
            <Logo />
          </div>
          <span className="hidden text-sm text-muted-foreground lg:block">
            Signed in as <span className="font-medium text-foreground">{name}</span> ·{' '}
            {me.roles.filter((r) => r !== 'CUSTOMER').join(', ')}
          </span>
          <div className="flex items-center gap-1">
            <ThemeToggle />
            <Button variant="secondary" size="sm" onClick={() => void signOut()}>
              Sign out
            </Button>
          </div>
        </header>
        {menuOpen ? (
          <div id="mobile-nav" className="border-b border-border bg-surface p-4 lg:hidden">
            {links}
          </div>
        ) : null}
        <main id="main" className="mx-auto w-full max-w-7xl px-4 py-6 sm:px-6">
          {children}
        </main>
      </div>
    </div>
  );
}
