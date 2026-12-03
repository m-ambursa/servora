'use client';

import { useQuery } from '@tanstack/react-query';
import { LogOut } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { type ReactNode, useEffect } from 'react';
import { Button, Skeleton } from '@servora/ui';
import { Logo } from '@/components/logo';
import { ThemeToggle } from '@/components/theme-toggle';
import { api } from '@/lib/api';
import { securityPending, useMe, useSignOut } from '@/lib/auth';

const TYPE_TEXT: Record<string, string> = {
  CAC_AGENT: 'Accredited CAC agent',
  NIMC_PARTNER: 'NIMC-licensed partner',
  LEGAL_PRACTITIONER: 'Legal practitioner',
};

/** Partner portal: separate from the customer app; requires the PARTNER role and MFA. */
export default function PartnerLayout({ children }: { children: ReactNode }) {
  const me = useMe();
  const router = useRouter();
  const signOut = useSignOut();
  const isPartner = Boolean(me.data?.roles.includes('PARTNER'));
  const ready = Boolean(me.data && isPartner && !securityPending(me.data));
  const partner = useQuery({
    queryKey: ['partner-me'],
    queryFn: () => api<{ name: string; type: string }>('/partner/me'),
    enabled: ready,
    staleTime: 5 * 60_000,
  });

  useEffect(() => {
    if (me.data === null && !me.isFetching) {
      const next = `${window.location.pathname}${window.location.search}`;
      router.replace(`/login?next=${encodeURIComponent(next)}`);
    } else if (me.data && securityPending(me.data)) router.replace('/security');
    else if (me.data && !isPartner) router.replace('/dashboard');
  }, [me.data, me.isFetching, isPartner, router]);

  if (!ready)
    return (
      <div className="mx-auto grid max-w-3xl gap-4 px-4 py-10" aria-busy="true">
        <span className="sr-only" role="status">
          Loading partner portal…
        </span>
        <Skeleton className="h-8 w-40" />
        <Skeleton className="h-48" />
      </div>
    );

  return (
    <div className="flex min-h-dvh flex-col">
      <header className="sticky top-0 z-30 border-b border-border bg-background/90 backdrop-blur">
        <div className="mx-auto flex h-16 max-w-5xl items-center justify-between gap-4 px-4">
          <div className="flex min-w-0 items-center gap-3">
            <Logo href="/partner" />
            <span className="hidden truncate text-sm text-muted-foreground sm:block">
              Partner portal
              {partner.data
                ? ` · ${partner.data.name} (${TYPE_TEXT[partner.data.type] ?? partner.data.type})`
                : ''}
            </span>
          </div>
          <div className="flex items-center gap-1">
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
      <main id="main" className="mx-auto w-full max-w-5xl flex-1 px-4 py-6 sm:py-8">
        {children}
      </main>
    </div>
  );
}
