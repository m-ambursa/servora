import { PERMISSIONS as P } from '@servora/shared';

export interface NavItem {
  href: string;
  label: string;
  /** Shown when the user has any of these (none = every staff member). */
  any?: string[];
}

export const NAV: Array<{ group: string; items: NavItem[] }> = [
  {
    group: 'Today',
    items: [
      { href: '/', label: 'Overview', any: [P.REPORTS_READ] },
      { href: '/approvals', label: 'Approvals' },
    ],
  },
  {
    group: 'Sales',
    items: [
      { href: '/orders', label: 'Orders', any: [P.ORDERS_READ] },
      { href: '/payments', label: 'Payments', any: [P.PAYMENTS_READ] },
      { href: '/refunds', label: 'Refunds', any: [P.REFUNDS_READ] },
      { href: '/service-requests', label: 'Business services', any: [P.SERVICE_REQUESTS_READ] },
      { href: '/support', label: 'Support inbox', any: [P.SUPPORT_READ] },
    ],
  },
  {
    group: 'People',
    items: [
      { href: '/customers', label: 'Customers', any: [P.USERS_READ] },
      { href: '/agents', label: 'Agents', any: [P.AGENTS_READ] },
      { href: '/businesses', label: 'Business accounts', any: [P.CUSTOMERS_READ] },
      { href: '/partners', label: 'Partners', any: [P.SERVICE_REQUESTS_READ] },
      { href: '/staff', label: 'Staff and roles', any: [P.USERS_READ] },
    ],
  },
  {
    group: 'Money',
    items: [
      { href: '/commissions', label: 'Commissions', any: [P.COMMISSIONS_READ] },
      { href: '/wallets', label: 'Wallets', any: [P.WALLETS_READ] },
      { href: '/ledger', label: 'Ledger', any: [P.LEDGER_READ] },
      { href: '/reconciliation', label: 'Reconciliation', any: [P.RECONCILIATION_READ] },
      { href: '/reports', label: 'Reports', any: [P.REPORTS_READ] },
    ],
  },
  {
    group: 'Setup',
    items: [
      { href: '/catalogue', label: 'Catalogue and pricing', any: [P.SERVICES_READ] },
      { href: '/providers', label: 'Providers', any: [P.PROVIDERS_READ] },
      { href: '/settings', label: 'Settings', any: [P.SETTINGS_READ] },
      { href: '/jobs', label: 'Background jobs', any: [P.JOBS_READ] },
      { href: '/audit', label: 'Audit log', any: [P.AUDIT_READ] },
    ],
  },
];

export function visibleNav(permissions: readonly string[]) {
  return NAV.map((g) => ({
    group: g.group,
    items: g.items.filter((i) => !i.any || i.any.some((p) => permissions.includes(p))),
  })).filter((g) => g.items.length > 0);
}
