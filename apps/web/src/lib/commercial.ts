import { useQuery } from '@tanstack/react-query';
import type { OrganizationRole } from '@servora/shared';
import { api } from './api';
import type { OrderStatus } from './types';

export type AgentStatus = 'PENDING' | 'APPROVED' | 'SUSPENDED' | 'REJECTED';

export type AgentMe =
  | { status: 'NONE' }
  | {
      id: string;
      status: AgentStatus;
      statusReason: string | null;
      businessName: string;
      tier: string;
      referralCode: string | null;
      referralLink: string | null;
      referredBy: string | null;
      approvedAt: string | null;
      appliedAt: string;
      walletBalanceKobo: string;
    };

export interface AgentDashboard {
  range: { from: string; to: string };
  tier: string;
  status: AgentStatus;
  walletBalanceKobo: string;
  sales: {
    deliveredCount: number;
    deliveredValueKobo: string;
    inProgressCount: number;
    byService: Array<{ service: string; count: number; valueKobo: string }>;
  };
  commissions: {
    earnedInRangeKobo: string;
    pendingKobo: string;
    creditedKobo: string;
    reversedKobo: string;
  };
  referrals: { customers: number; agents: number };
}

export interface AgentSale {
  id: string;
  orderNumber: string;
  createdAt: string;
  service: string;
  product: string;
  beneficiary: string;
  status: OrderStatus;
  totalKobo: string;
  commission: { amountKobo: string; status: CommissionStatus } | null;
}

export interface AgentSales {
  range: { from: string; to: string };
  deliveredValueKobo: string;
  data: AgentSale[];
  page: number;
  pageSize: number;
  total: number;
}

export type CommissionStatus = 'PENDING' | 'CREDITED' | 'REVERSED';

export interface Commission {
  id: string;
  orderId: string;
  orderNumber: string | null;
  kind: 'SALE' | 'REFERRAL';
  baseKobo: string;
  amountKobo: string;
  status: CommissionStatus;
  availableAt: string;
  creditedAt: string | null;
  reversedAt: string | null;
  reversalReason: string | null;
  createdAt: string;
}

export interface Referrals {
  referralCode: string;
  referralLink: string;
  earnedKobo: string;
  customers: Array<{ name: string; joinedAt: string }>;
  agents: Array<{ businessName: string; status: AgentStatus; joinedAt: string }>;
}

export interface ReservedAccount {
  id: string;
  accountName: string;
  status: string;
  accounts: Array<{
    bankName: string;
    bankCode: string;
    accountNumber: string;
    accountName: string;
  }>;
}

export interface OrgRights {
  buy: boolean;
  fund: boolean;
  manageMembers: boolean;
  statements: boolean;
}

export type OrganizationStatus = 'PENDING_VERIFICATION' | 'ACTIVE' | 'SUSPENDED' | 'REJECTED';

export interface OrganizationSummary {
  id: string;
  name: string;
  rcNumber: string | null;
  status: OrganizationStatus;
  statusReason: string | null;
  billingEmail: string | null;
  role: OrganizationRole;
  createdAt: string;
}

export interface OrganizationDetail extends OrganizationSummary {
  rights: OrgRights;
  wallet: { balanceKobo: string | null; status: string };
  myLimit: { monthlySpendLimitKobo: string | null; spentThisMonthKobo: string } | null;
}

export interface OrgMember {
  userId: string;
  name: string;
  phone: string | null;
  email: string | null;
  role: OrganizationRole;
  monthlySpendLimitKobo: string | null;
  spentThisMonthKobo: string;
  addedAt: string;
}

export interface Statement {
  organization: string;
  from: string;
  to: string;
  openingBalanceKobo: string;
  totalInKobo: string;
  totalOutKobo: string;
  closingBalanceKobo: string;
  truncated: boolean;
  entries: Array<{
    id: string;
    at: string;
    description: string;
    orderNumber: string | null;
    member: string | null;
    direction: 'IN' | 'OUT';
    amountKobo: string;
    balanceAfterKobo: string;
  }>;
}

export const ORG_STATUS_TEXT: Record<OrganizationStatus, string> = {
  PENDING_VERIFICATION: 'Awaiting verification',
  ACTIVE: 'Active',
  SUSPENDED: 'Suspended',
  REJECTED: 'Not approved',
};

export const ROLE_TEXT: Record<OrganizationRole, string> = {
  OWNER: 'Owner',
  ADMIN: 'Admin',
  BUYER: 'Buyer',
  VIEWER: 'Viewer',
};

export const COMMISSION_TONE: Record<CommissionStatus, 'warning' | 'success' | 'neutral'> = {
  PENDING: 'warning',
  CREDITED: 'success',
  REVERSED: 'neutral',
};

export function useAgentMe() {
  return useQuery({ queryKey: ['agent', 'me'], queryFn: () => api<AgentMe>('/agents/me') });
}

export function useOrganizations() {
  return useQuery({
    queryKey: ['organizations'],
    queryFn: () => api<OrganizationSummary[]>('/organizations'),
  });
}

/** Lagos calendar date `days` ago (YYYY-MM-DD), for report date pickers. */
export function lagosDate(daysAgo = 0): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Lagos' }).format(
    new Date(Date.now() - daysAgo * 86_400_000),
  );
}
