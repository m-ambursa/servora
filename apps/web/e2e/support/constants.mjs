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
