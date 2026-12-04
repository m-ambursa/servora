export interface AdminUser {
  id: string;
  phone: string | null;
  email: string | null;
  firstName: string | null;
  lastName: string | null;
  status: string;
  roles: string[];
  phoneVerified: boolean;
  mfaEnabled: boolean;
  lockedUntil: string | null;
  lastLoginAt: string | null;
  createdAt: string;
}

export interface AdminWallet {
  id: string;
  userId: string | null;
  organizationId: string | null;
  ledgerAccountId: string;
  type: string;
  status: string;
  balanceKobo: string;
  createdAt: string;
}

export const fullName = (u: { firstName: string | null; lastName: string | null }) =>
  [u.firstName, u.lastName].filter(Boolean).join(' ') || '—';
