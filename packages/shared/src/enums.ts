export const ORDER_STATUSES = [
  'PENDING_PAYMENT',
  'PAID',
  'PROCESSING',
  'SUCCESS',
  'FAILED',
  'REFUND_PENDING',
  'REFUNDED',
  'REQUIRES_REVIEW',
  'CANCELLED',
] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

export const ROLE_CODES = [
  'CUSTOMER',
  'AGENT',
  'SUPER_ADMIN',
  'OPERATIONS_ADMIN',
  'FINANCE_ADMIN',
  'SUPPORT',
  'SERVICE_MANAGER',
  'PARTNER',
] as const;
export type RoleCode = (typeof ROLE_CODES)[number];

/** Staff roles require TOTP two-factor authentication. */
export const STAFF_ROLES: readonly RoleCode[] = [
  'SUPER_ADMIN',
  'OPERATIONS_ADMIN',
  'FINANCE_ADMIN',
  'SUPPORT',
  'SERVICE_MANAGER',
];

export function isStaffRole(role: string): boolean {
  return (STAFF_ROLES as readonly string[]).includes(role);
}

/**
 * Roles that must use TOTP two-factor authentication: staff, and partners (they see customers'
 * identity documents and NIN details).
 */
export const MFA_REQUIRED_ROLES: readonly RoleCode[] = [...STAFF_ROLES, 'PARTNER'];

export function requiresMfa(role: string): boolean {
  return (MFA_REQUIRED_ROLES as readonly string[]).includes(role);
}

/** Permission catalogue: `resource:action`. Checked on the backend by PermissionsGuard. */
export const PERMISSIONS = {
  USERS_READ: 'users:read',
  STAFF_MANAGE: 'staff:manage',
  ROLES_MANAGE: 'roles:manage',
  CUSTOMERS_READ: 'customers:read',
  CUSTOMERS_MANAGE: 'customers:manage',
  AGENTS_READ: 'agents:read',
  AGENTS_APPROVE: 'agents:approve',
  AGENTS_MANAGE: 'agents:manage',
  SERVICES_READ: 'services:read',
  SERVICES_MANAGE: 'services:manage',
  PRICING_MANAGE: 'pricing:manage',
  PRICING_PUBLISH: 'pricing:publish',
  PROVIDERS_READ: 'providers:read',
  PROVIDERS_MANAGE: 'providers:manage',
  ORDERS_READ: 'orders:read',
  ORDERS_MANAGE: 'orders:manage',
  PAYMENTS_READ: 'payments:read',
  PAYMENTS_MANAGE: 'payments:manage',
  REFUNDS_READ: 'refunds:read',
  REFUNDS_REQUEST: 'refunds:request',
  REFUNDS_APPROVE: 'refunds:approve',
  WALLETS_READ: 'wallets:read',
  WALLETS_ADJUST: 'wallets:adjust',
  WALLETS_APPROVE_ADJUSTMENT: 'wallets:approve_adjustment',
  LEDGER_READ: 'ledger:read',
  RECONCILIATION_READ: 'reconciliation:read',
  RECONCILIATION_MANAGE: 'reconciliation:manage',
  COMMISSIONS_READ: 'commissions:read',
  COMMISSIONS_MANAGE: 'commissions:manage',
  SERVICE_REQUESTS_READ: 'service_requests:read',
  SERVICE_REQUESTS_MANAGE: 'service_requests:manage',
  PARTNERS_MANAGE: 'partners:manage',
  DOCUMENTS_READ_SENSITIVE: 'documents:read_sensitive',
  /** Accredited partner portal (assignments offered to the partner linked to this user). */
  PARTNER_PORTAL: 'partner_portal:access',
  SUPPORT_READ: 'support:read',
  SUPPORT_RESPOND: 'support:respond',
  SUPPORT_ESCALATE: 'support:escalate',
  REPORTS_READ: 'reports:read',
  REPORTS_EXPORT: 'reports:export',
  AUDIT_READ: 'audit:read',
  SETTINGS_READ: 'settings:read',
  SETTINGS_MANAGE: 'settings:manage',
  JOBS_READ: 'jobs:read',
  JOBS_MANAGE: 'jobs:manage',
} as const;
export type PermissionCode = (typeof PERMISSIONS)[keyof typeof PERMISSIONS];
export const ALL_PERMISSIONS: readonly PermissionCode[] = Object.values(PERMISSIONS);

const P = PERMISSIONS;

/** Default role → permission matrix. Seeded into the database; editable later by SUPER_ADMIN. */
export const DEFAULT_ROLE_PERMISSIONS: Record<RoleCode, readonly PermissionCode[]> = {
  CUSTOMER: [],
  AGENT: [],
  PARTNER: [P.PARTNER_PORTAL],
  // The partner portal is for partner accounts only; staff act through the admin API.
  SUPER_ADMIN: ALL_PERMISSIONS.filter((p) => p !== P.PARTNER_PORTAL),
  OPERATIONS_ADMIN: [
    P.CUSTOMERS_READ,
    P.AGENTS_READ,
    P.SERVICES_READ,
    P.PROVIDERS_READ,
    P.ORDERS_READ,
    P.ORDERS_MANAGE,
    P.PAYMENTS_READ,
    P.REFUNDS_READ,
    P.REFUNDS_REQUEST,
    P.SERVICE_REQUESTS_READ,
    P.SUPPORT_READ,
    P.REPORTS_READ,
    P.JOBS_READ,
    P.JOBS_MANAGE,
  ],
  FINANCE_ADMIN: [
    P.CUSTOMERS_READ,
    P.AGENTS_READ,
    P.ORDERS_READ,
    P.PAYMENTS_READ,
    P.PAYMENTS_MANAGE,
    P.REFUNDS_READ,
    P.REFUNDS_REQUEST,
    P.REFUNDS_APPROVE,
    P.WALLETS_READ,
    P.WALLETS_ADJUST,
    P.WALLETS_APPROVE_ADJUSTMENT,
    P.LEDGER_READ,
    P.RECONCILIATION_READ,
    P.RECONCILIATION_MANAGE,
    P.COMMISSIONS_READ,
    P.COMMISSIONS_MANAGE,
    P.REPORTS_READ,
    P.REPORTS_EXPORT,
  ],
  SUPPORT: [
    P.CUSTOMERS_READ,
    P.AGENTS_READ,
    P.ORDERS_READ,
    P.PAYMENTS_READ,
    P.REFUNDS_READ,
    P.REFUNDS_REQUEST,
    P.WALLETS_READ,
    P.SERVICE_REQUESTS_READ,
    P.SUPPORT_READ,
    P.SUPPORT_RESPOND,
    P.SUPPORT_ESCALATE,
  ],
  SERVICE_MANAGER: [
    P.CUSTOMERS_READ,
    P.ORDERS_READ,
    P.SERVICE_REQUESTS_READ,
    P.SERVICE_REQUESTS_MANAGE,
    P.PARTNERS_MANAGE,
    P.DOCUMENTS_READ_SENSITIVE,
    P.SUPPORT_READ,
    P.SUPPORT_RESPOND,
  ],
};
