export declare const PORTS: { web: number; api: number; paystack: number };
export declare const ADMIN_PORTS: { web: number; api: number; paystack: number };
export interface E2eCustomer {
  phone: string;
  password: string;
  firstName: string;
  pin?: string;
  walletKobo?: string;
}
export declare const CUSTOMERS: {
  card: E2eCustomer;
  wallet: E2eCustomer;
  a11y: E2eCustomer;
  business: E2eCustomer;
  agent: E2eCustomer;
  owner: E2eCustomer;
  member: E2eCustomer;
};
export interface E2eStaff {
  email: string;
  password: string;
  totpSecret: string;
  role: string;
}
export declare const STAFF: {
  manager: E2eStaff;
  partner: E2eStaff;
  admin: E2eStaff;
  bizAdmin: E2eStaff;
  auditor: E2eStaff;
};
export declare const ASSISTED_PRICES: { priceKobo: number; feeKobo: number };
