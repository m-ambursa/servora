'use client';

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'next/navigation';
import { useCallback } from 'react';
import { ApiError, api, setCsrfToken } from './api';

export interface Me {
  id: string;
  phone: string | null;
  email: string | null;
  firstName: string | null;
  lastName: string | null;
  roles: string[];
  isStaff: boolean;
  permissions?: string[];
  mfaEnabled?: boolean;
  pending?: { passwordChange: boolean; mfaSetup: boolean; mfaVerification: boolean };
}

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

/** True when the signed-in staff member has every listed permission. */
export function useCan() {
  const { data } = useMe();
  return useCallback(
    (...perms: string[]) => {
      const mine = data?.permissions ?? [];
      return perms.every((p) => mine.includes(p));
    },
    [data],
  );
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

export function securityPending(me: Me): boolean {
  return Boolean(me.pending?.passwordChange || me.pending?.mfaSetup || me.pending?.mfaVerification);
}

/** Only allow same-site relative redirects after sign-in. */
export function safeNext(next: string | null): string {
  if (!next || !next.startsWith('/') || next.startsWith('//') || next.startsWith('/\\')) return '/';
  return next;
}
