export const PORTS = { web: 3100, api: 4100, paystack: 4110 };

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
  partner: {
    email: 'agent@e2e.servora.test',
    password: 'E2e-partner-Passw0rd',
    totpSecret: 'KRSXG5CTMVRXEZLUKRSXG5CTMVRXEZLU',
    role: 'PARTNER',
  },
};

/** Customer prices (kobo) for assisted services in e2e. */
export const ASSISTED_PRICES = { priceKobo: 2_500_000, feeKobo: 10_000 };
