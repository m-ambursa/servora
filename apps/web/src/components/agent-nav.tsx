import { SubNav } from './commercial-bits';

export const AGENT_NAV = [
  { href: '/agent', label: 'Overview' },
  { href: '/agent/sales', label: 'Sales' },
  { href: '/agent/commissions', label: 'Commissions' },
  { href: '/agent/referrals', label: 'Referrals' },
] as const;

export function AgentNav() {
  return <SubNav items={AGENT_NAV} />;
}
