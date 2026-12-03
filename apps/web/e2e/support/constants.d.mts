export declare const PORTS: { web: number; api: number; paystack: number };
export interface E2eCustomer {
  phone: string;
  password: string;
  firstName: string;
  pin?: string;
  walletKobo?: string;
}
export declare const CUSTOMERS: { card: E2eCustomer; wallet: E2eCustomer; a11y: E2eCustomer };
