import type { RoleCode } from '@servora/shared';

export const ROLE_DEFINITIONS: Record<
  RoleCode,
  { name: string; description: string; isStaff: boolean }
> = {
  CUSTOMER: { name: 'Customer', description: 'Buys services for themselves', isStaff: false },
  AGENT: {
    name: 'Agent / Reseller',
    description: 'Buys services for customers at agent pricing',
    isStaff: false,
  },
  SUPER_ADMIN: { name: 'Super Admin', description: 'Full platform access', isStaff: true },
  OPERATIONS_ADMIN: {
    name: 'Operations Admin',
    description: 'Transactions, providers and exceptions',
    isStaff: true,
  },
  FINANCE_ADMIN: {
    name: 'Finance Admin',
    description: 'Payments, reconciliation, refunds and ledger',
    isStaff: true,
  },
  SUPPORT: {
    name: 'Customer Support',
    description: 'Customer enquiries and complaints',
    isStaff: true,
  },
  SERVICE_MANAGER: {
    name: 'Service Manager',
    description: 'CAC, NIN assistance and affidavit requests',
    isStaff: true,
  },
  PARTNER: {
    name: 'Accredited partner',
    description: 'CAC agent, NIMC partner or legal practitioner working assigned requests',
    isStaff: false,
  },
};

type AccountType = 'ASSET' | 'LIABILITY' | 'REVENUE' | 'EXPENSE' | 'EQUITY';

/** Chart of accounts — docs/architecture/transactions.md §4.3. Provider float accounts are added per provider. */
export const SYSTEM_LEDGER_ACCOUNTS: Array<{
  code: string;
  name: string;
  type: AccountType;
  allowNegative?: boolean;
}> = [
  {
    code: 'ASSET:PSP_CLEARING:PAYSTACK',
    name: 'Paystack clearing',
    type: 'ASSET',
    allowNegative: true,
  },
  {
    code: 'ASSET:PSP_CLEARING:MONNIFY',
    name: 'Monnify clearing',
    type: 'ASSET',
    allowNegative: true,
  },
  {
    code: 'ASSET:BANK:OPERATING',
    name: 'Operating bank account',
    type: 'ASSET',
    allowNegative: true,
  },
  { code: 'LIABILITY:ORDER_ESCROW', name: 'Customer funds held for orders', type: 'LIABILITY' },
  { code: 'LIABILITY:REFUNDS_PAYABLE', name: 'Refunds payable', type: 'LIABILITY' },
  { code: 'LIABILITY:PARTNER_PAYABLE', name: 'Partner fees payable', type: 'LIABILITY' },
  { code: 'REVENUE:SERVICE_MARGIN', name: 'Service margin', type: 'REVENUE', allowNegative: true },
  { code: 'REVENUE:SERVICE_FEES', name: 'Service fees', type: 'REVENUE' },
  { code: 'EXPENSE:AGENT_COMMISSION', name: 'Agent commissions', type: 'EXPENSE' },
  { code: 'EXPENSE:PSP_FEES', name: 'Payment gateway fees', type: 'EXPENSE' },
  { code: 'EXPENSE:PARTNER_FEES', name: 'Partner fees', type: 'EXPENSE' },
  // Counterpart for approved manual wallet credits/debits (goodwill, corrections).
  {
    code: 'EXPENSE:WALLET_ADJUSTMENTS',
    name: 'Wallet adjustments',
    type: 'EXPENSE',
    allowNegative: true,
  },
  { code: 'EQUITY:OWNER_CAPITAL', name: 'Owner capital', type: 'EQUITY', allowNegative: true },
];

export const SERVICE_CATALOGUE = [
  {
    category: { code: 'TELECOM', name: 'Airtime & Data', sortOrder: 1 },
    services: [
      { code: 'AIRTIME', name: 'Airtime', kind: 'INSTANT' as const },
      { code: 'DATA', name: 'Mobile Data', kind: 'INSTANT' as const },
    ],
  },
  {
    category: { code: 'BILLS', name: 'Bills', sortOrder: 2 },
    services: [
      { code: 'ELECTRICITY', name: 'Electricity', kind: 'INSTANT' as const },
      { code: 'CABLE_TV', name: 'Cable TV', kind: 'INSTANT' as const },
    ],
  },
  {
    category: { code: 'BUSINESS', name: 'Business & Legal', sortOrder: 3 },
    services: [
      {
        code: 'CAC_BUSINESS_NAME',
        name: 'CAC Business Name Registration',
        kind: 'ASSISTED' as const,
      },
      {
        code: 'CAC_LIMITED_COMPANY',
        name: 'CAC Limited Company Registration',
        kind: 'ASSISTED' as const,
      },
      { code: 'AFFIDAVIT', name: 'Affidavit Services', kind: 'ASSISTED' as const },
    ],
  },
  {
    category: { code: 'IDENTITY', name: 'Identity', sortOrder: 4 },
    services: [
      {
        code: 'NIN_ASSISTANCE',
        name: 'NIN Enrolment & Modification Assistance',
        kind: 'ASSISTED' as const,
      },
    ],
  },
];

/**
 * Assisted-service options. Seeded without prices: the services stay unavailable until staff set
 * a price (government fees change, so none are hard-coded). `faceValueKobo` 0 = no provider face
 * value; the selling price comes from service_pricing.
 */
export const ASSISTED_PRODUCTS: Array<{
  serviceCode: string;
  code: string;
  name: string;
  attributes: Record<string, string>;
}> = [
  {
    serviceCode: 'CAC_BUSINESS_NAME',
    code: 'CAC-BN',
    name: 'Business name registration',
    attributes: { requestType: 'CAC_BUSINESS_NAME' },
  },
  {
    serviceCode: 'CAC_LIMITED_COMPANY',
    code: 'CAC-LTD',
    name: 'Private limited company (LTD)',
    attributes: { requestType: 'CAC_LIMITED_COMPANY' },
  },
  {
    serviceCode: 'NIN_ASSISTANCE',
    code: 'NIN-ENROLMENT',
    name: 'NIN enrolment assistance',
    attributes: { requestType: 'NIN_ENROLMENT' },
  },
  {
    serviceCode: 'NIN_ASSISTANCE',
    code: 'NIN-MODIFICATION',
    name: 'NIN data modification assistance',
    attributes: { requestType: 'NIN_MODIFICATION' },
  },
  ...(
    [
      ['CHANGE_OF_NAME', 'Change of name'],
      ['LOSS_OF_DOCUMENT', 'Loss of document'],
      ['AGE_DECLARATION', 'Declaration of age'],
      ['GENERAL', 'General sworn declaration'],
    ] as const
  ).map(([type, name]) => ({
    serviceCode: 'AFFIDAVIT',
    code: `AFFIDAVIT-${type.replace(/_/g, '-')}`,
    name: `Affidavit: ${name.toLowerCase()}`,
    attributes: { requestType: 'AFFIDAVIT', affidavitType: type },
  })),
];

/** Secure defaults (see IMPLEMENTATION_PLAN.md §1). */
export const DEFAULT_SETTINGS: Array<{ key: string; value: unknown; description: string }> = [
  {
    key: 'wallets.customer.enabled',
    value: false,
    description: 'Customer stored-value wallets (off until regulatory confirmation)',
  },
  { key: 'wallets.agent.enabled', value: true, description: 'Prepaid wallets for approved agents' },
  {
    key: 'wallets.organization.enabled',
    value: true,
    description: 'Prepaid wallets for verified business (corporate) accounts',
  },
  {
    key: 'commissions.hold_hours',
    value: 24,
    description: 'Commissions are credited to agent wallets this many hours after the sale',
  },
  {
    key: 'referrals.window_days',
    value: 365,
    description: 'Referral commission is earned on purchases within this many days of sign-up',
  },
  {
    key: 'orders.payment_expiry_minutes',
    value: 30,
    description: 'Unpaid orders are cancelled after this many minutes',
  },
  {
    key: 'refunds.auto_approve_max_kobo',
    value: '500000',
    description: 'Refunds above this (kobo) need finance approval',
  },
  {
    key: 'refunds.default_destination',
    value: 'ORIGINAL_METHOD',
    description: 'WALLET when customer wallets are enabled',
  },
  {
    key: 'approvals.wallet_adjustment_threshold_kobo',
    value: '0',
    description: 'Manual wallet adjustments above this need a second approver',
  },
  {
    key: 'agents.default_pricing_model',
    value: 'DISCOUNT_AT_SALE',
    description: 'DISCOUNT_AT_SALE or POST_SALE_COMMISSION',
  },
  {
    key: 'privacy.consent_version',
    value: '2026-12',
    description: 'Current privacy notice / terms version',
  },
];
