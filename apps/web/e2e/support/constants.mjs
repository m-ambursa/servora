export const PORTS = { web: 3100, api: 4100, paystack: 4110 };

/** The admin app's suite runs its own stack (E2E_STACK=admin) so both suites can run at once. */
export const ADMIN_PORTS = { web: 3200, api: 4200, paystack: 4210 };

/**
 * Phone tails 0000-0003 trigger the mock provider's scripted failures, so avoid them here.
 * Known accounts created by prepare.mjs. Test-only credentials for a throwaway database. */
export const CUSTOMERS = {
  card: { phone: '+2348031111101', password: 'E2e-card-Passw0rd', firstName: 'Ada' },
  wallet: {
    phone: '+2348031111102',
    password: 'E2e-wallet-Passw0rd',
    firstName: 'Bola',
    pin: '2580',
    walletKobo: '5000000',
  },
  a11y: { phone: '+2348031111103', password: 'E2e-a11y-Passw0rd', firstName: 'Chika' },
};

/** Customer for the business-services journey. */
CUSTOMERS.business = {
  phone: '+2348031111104',
  password: 'E2e-business-Passw0rd',
  firstName: 'Dayo',
};

/** Phase 6: an agent applicant and a business owner with a buyer (PINs set, no balances). */
CUSTOMERS.agent = {
  phone: '+2348031111105',
  password: 'E2e-agent-Passw0rd',
  firstName: 'Emeka',
  pin: '2580',
};
CUSTOMERS.owner = {
  phone: '+2348031111106',
  password: 'E2e-owner-Passw0rd',
  firstName: 'Funke',
  pin: '2580',
};
CUSTOMERS.member = {
  phone: '+2348031111107',
  password: 'E2e-member-Passw0rd',
  firstName: 'Gbenga',
  pin: '2580',
};

/**
 * Staff and partner accounts with authenticator (TOTP) secrets, so tests can sign in through MFA.
 * Test-only values for a throwaway database.
 */
export const STAFF = {
  manager: {
    email: 'manager@e2e.servora.test',
    password: 'E2e-manager-Passw0rd',
    totpSecret: 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP',
    role: 'SERVICE_MANAGER',
  },
  admin: {
    email: 'admin@e2e.servora.test',
    password: 'E2e-admin-Passw0rd',
    totpSecret: 'MFRGGZDFMZTWQ2LKMFRGGZDFMZTWQ2LK',
    role: 'SUPER_ADMIN',
  },
  // A second admin, so the two commercial tests never reuse a TOTP code (replay is refused).
  bizAdmin: {
    email: 'bizadmin@e2e.servora.test',
    password: 'E2e-admin-Passw0rd',
    totpSecret: 'ONSWG4TFOQYTEMZUONSWG4TFOQYTEMZU',
    role: 'SUPER_ADMIN',
  },
  // Admin app suite: browses every console page for the accessibility audit.
  auditor: {
    email: 'auditor@e2e.servora.test',
    password: 'E2e-auditor-Passw0rd',
    totpSecret: 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ',
    role: 'SUPER_ADMIN',
  },
  partner: {
    email: 'agent@e2e.servora.test',
    password: 'E2e-partner-Passw0rd',
    totpSecret: 'KRSXG5CTMVRXEZLUKRSXG5CTMVRXEZLU',
    role: 'PARTNER',
  },
};

/** Customer prices (kobo) for assisted services in e2e. */
export const ASSISTED_PRICES = { priceKobo: 2_500_000, feeKobo: 10_000 };
