import { FileText, IdCard, Landmark, Phone, Tv, Wifi, Zap } from 'lucide-react';
import Link from 'next/link';
import { PageHeader } from '@/components/app-shell';

const ITEMS = [
  { href: '/buy/airtime', title: 'Airtime', text: 'All networks', icon: Phone },
  { href: '/buy/data', title: 'Data', text: 'Bundles for every network', icon: Wifi },
  { href: '/buy/electricity', title: 'Electricity', text: 'Prepaid and postpaid', icon: Zap },
  { href: '/buy/cable', title: 'Cable TV', text: 'DStv, GOtv, StarTimes', icon: Tv },
  {
    href: '/services/cac',
    title: 'CAC registration',
    text: 'Business names and companies',
    icon: Landmark,
  },
  {
    href: '/services/nin',
    title: 'NIN assistance',
    text: 'Enrolment and data correction',
    icon: IdCard,
  },
  { href: '/services/affidavit', title: 'Affidavits', text: 'Drafted and sworn', icon: FileText },
];

export default function BuyPage() {
  return (
    <>
      <PageHeader title="Buy" description="Choose a service." />
      <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {ITEMS.map((s) => (
          <li key={s.href}>
            <Link
              href={s.href}
              className="flex items-center gap-3 rounded-card border border-border bg-surface p-4 hover:border-primary"
            >
              <span className="grid size-11 place-items-center rounded-control bg-primary-soft text-primary-soft-foreground">
                <s.icon className="size-5" aria-hidden="true" />
              </span>
              <span>
                <span className="block font-semibold">{s.title}</span>
                <span className="text-sm text-muted-foreground">{s.text}</span>
              </span>
            </Link>
          </li>
        ))}
      </ul>
    </>
  );
}
