'use client';

import Link from 'next/link';
import { buttonVariants } from '@servora/ui';
import { useMe } from '@/lib/auth';
import { Logo } from './logo';
import { ThemeToggle } from './theme-toggle';

export function SiteHeader() {
  const me = useMe();
  return (
    <header className="sticky top-0 z-30 border-b border-border bg-background/90 backdrop-blur">
      <div className="mx-auto flex h-16 max-w-6xl items-center justify-between gap-4 px-4">
        <Logo />
        <nav aria-label="Main" className="flex items-center gap-1 sm:gap-2">
          <ThemeToggle />
          {me.data ? (
            <Link href="/dashboard" className={buttonVariants({ size: 'sm' })}>
              My account
            </Link>
          ) : (
            <>
              <Link href="/login" className={buttonVariants({ variant: 'ghost', size: 'sm' })}>
                Sign in
              </Link>
              <Link href="/register" className={buttonVariants({ size: 'sm' })}>
                Get started
              </Link>
            </>
          )}
        </nav>
      </div>
    </header>
  );
}

export function SiteFooter() {
  return (
    <footer className="border-t border-border">
      <div className="mx-auto flex max-w-6xl flex-col gap-3 px-4 py-8 text-sm text-muted-foreground sm:flex-row sm:items-center sm:justify-between">
        <p>© {new Date().getFullYear()} Servora. Digital services for Nigeria.</p>
        <nav aria-label="Legal" className="flex gap-4">
          <Link className="hover:text-foreground hover:underline" href="/terms">
            Terms
          </Link>
          <Link className="hover:text-foreground hover:underline" href="/privacy">
            Privacy
          </Link>
          <Link className="hover:text-foreground hover:underline" href="/support">
            Support
          </Link>
        </nav>
      </div>
    </footer>
  );
}
