'use client';

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'next/navigation';
import { useCallback } from 'react';
import { ApiError, api, setCsrfToken } from './api';
import type { Me } from './types';

/** The signed-in user, or null when signed out. */
export function useMe() {
  return useQuery({
    queryKey: ['me'],
    queryFn: async () => {
      try {
        return await api<Me>('/auth/me');
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) return null;
        throw err;
      }
    },
    staleTime: 60_000,
  });
}

export function useSignOut() {
  const qc = useQueryClient();
  const router = useRouter();
  return useCallback(async () => {
    try {
      await api('/auth/logout', { method: 'POST' });
    } catch {
      /* already signed out */
    }
    setCsrfToken(null);
    qc.clear();
    router.replace('/login');
  }, [qc, router]);
}

/** Only allow same-site relative redirects after sign-in. */
export function safeNext(next: string | null): string {
  if (!next || !next.startsWith('/') || next.startsWith('//') || next.startsWith('/\\'))
    return '/dashboard';
  return next;
}

/** Sign-in finished but a required security step (new password, authenticator) is still open. */
export function securityPending(me: Me): boolean {
  return Boolean(me.pending?.passwordChange || me.pending?.mfaSetup || me.pending?.mfaVerification);
}

/** Partner portal accounts have no customer features. */
export function isPartnerOnly(me: Me): boolean {
  return me.roles.includes('PARTNER') && !me.roles.includes('CUSTOMER');
}

/** Where to go after sign-in when no specific page was requested. */
export function homeFor(me: Me): string {
  if (securityPending(me)) return '/security';
  return isPartnerOnly(me) ? '/partner' : '/dashboard';
}
