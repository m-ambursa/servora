import {
  ArrowRight,
  BadgeCheck,
  FileText,
  IdCard,
  Landmark,
  MessageCircle,
  Phone,
  ShieldCheck,
  Tv,
  Wifi,
  Zap,
} from 'lucide-react';
import Link from 'next/link';
import { buttonVariants } from '@servora/ui';

const WHATSAPP_NUMBER = process.env.NEXT_PUBLIC_WHATSAPP_NUMBER ?? '';

const SERVICES = [
  { href: '/buy/airtime', title: 'Airtime', text: 'MTN, Airtel, Glo and 9mobile', icon: Phone },
  { href: '/buy/data', title: 'Data', text: 'Daily, weekly and monthly plans', icon: Wifi },
  {
    href: '/buy/electricity',
    title: 'Electricity',
    text: 'Prepaid tokens and postpaid bills',
    icon: Zap,
  },
  { href: '/buy/cable', title: 'Cable TV', text: 'DStv, GOtv and StarTimes', icon: Tv },
  {
    href: '/services/cac',
    title: 'CAC registration',
    text: 'Business names and companies',
    icon: Landmark,
    soon: true,
  },
  {
    href: '/services/nin',
    title: 'NIN services',
    text: 'Slips, verification and updates',
    icon: IdCard,
    soon: true,
  },
  {
    href: '/services/affidavit',
    title: 'Affidavits',
    text: 'Court affidavits, delivered',
    icon: FileText,
    soon: true,
  },
];

export default function HomePage() {
  const wa = WHATSAPP_NUMBER ? `https://wa.me/${WHATSAPP_NUMBER}?text=Hi` : null;
  return (
    <>
      <section className="mx-auto grid max-w-6xl gap-10 px-4 py-12 sm:py-20 lg:grid-cols-[1.1fr_0.9fr] lg:items-center">
        <div>
          <p className="mb-4 inline-flex items-center gap-2 rounded-full bg-primary-soft px-3 py-1 text-sm font-medium text-primary-soft-foreground">
            <BadgeCheck className="size-4" aria-hidden="true" /> Verified payments, instant delivery
          </p>
          <h1 className="text-4xl font-extrabold tracking-tight text-balance sm:text-5xl">
            Airtime, data and bills — done in seconds.
          </h1>
          <p className="mt-4 max-w-xl text-lg text-muted-foreground">
            Top up any network, pay your electricity and cable TV, and track every naira. Use the
            web or chat with us on WhatsApp.
          </p>
          <div className="mt-8 flex flex-col gap-3 sm:flex-row">
            <Link href="/register" className={buttonVariants({ size: 'lg' })}>
              Create free account <ArrowRight className="size-4" aria-hidden="true" />
            </Link>
            {wa ? (
              <a
                href={wa}
                className={buttonVariants({ size: 'lg', variant: 'secondary' })}
                rel="noopener noreferrer"
                target="_blank"
              >
                <MessageCircle className="size-5 text-primary" aria-hidden="true" /> Chat on
                WhatsApp
              </a>
            ) : (
              <Link href="/login" className={buttonVariants({ size: 'lg', variant: 'secondary' })}>
                Sign in
              </Link>
            )}
          </div>
        </div>
        <div aria-hidden="true" className="relative mx-auto w-full max-w-sm">
          <div className="absolute -inset-6 -z-10 rounded-[2rem] bg-accent/15 blur-2xl" />
          <div className="rounded-[1.75rem] border border-border bg-surface p-4 shadow-xl">
            <div className="mb-3 flex items-center gap-2 border-b border-border pb-3">
              <span className="grid size-9 place-items-center rounded-full bg-accent font-bold text-[#0b141a]">
                S
              </span>
              <div>
                <p className="text-sm font-semibold">Servora</p>
                <p className="text-xs text-muted-foreground">Business account</p>
              </div>
            </div>
            <div className="grid gap-2 text-sm">
              <p className="max-w-[85%] justify-self-end rounded-2xl rounded-tr-sm bg-primary-soft px-3 py-2 text-primary-soft-foreground">
                Hi
              </p>
              <p className="max-w-[85%] rounded-2xl rounded-tl-sm bg-surface-muted px-3 py-2">
                Welcome to Servora. How can we help you today?
                <br />
                1. Buy Airtime · 2. Buy Data · 3. Pay Electricity…
              </p>
              <p className="max-w-[85%] justify-self-end rounded-2xl rounded-tr-sm bg-primary-soft px-3 py-2 text-primary-soft-foreground">
                3
              </p>
              <p className="max-w-[85%] rounded-2xl rounded-tl-sm bg-surface-muted px-3 py-2">
                Payment received. Your token: 1234-5678-9012-3456-7890 ⚡
              </p>
            </div>
          </div>
        </div>
      </section>

      <section aria-labelledby="services-heading" className="mx-auto max-w-6xl px-4 pb-16">
        <h2 id="services-heading" className="text-2xl font-bold tracking-tight">
          What you can do
        </h2>
        <ul className="mt-6 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {SERVICES.map((s) => (
            <li key={s.href}>
              <Link
                href={s.href}
                className="group flex h-full items-start gap-3 rounded-card border border-border bg-surface p-4 transition-colors hover:border-primary"
              >
                <span className="grid size-10 shrink-0 place-items-center rounded-control bg-primary-soft text-primary-soft-foreground">
                  <s.icon className="size-5" aria-hidden="true" />
                </span>
                <span>
                  <span className="flex items-center gap-2 font-semibold">
                    {s.title}
                    {s.soon ? (
                      <span className="rounded-full bg-surface-muted px-2 py-0.5 text-[0.7rem] font-medium text-muted-foreground">
                        Soon
                      </span>
                    ) : null}
                  </span>
                  <span className="mt-0.5 block text-sm text-muted-foreground">{s.text}</span>
                </span>
              </Link>
            </li>
          ))}
        </ul>
      </section>

      <section aria-labelledby="how-heading" className="border-y border-border bg-surface">
        <div className="mx-auto grid max-w-6xl gap-8 px-4 py-14 md:grid-cols-3">
          <h2 id="how-heading" className="sr-only">
            Why Servora
          </h2>
          {[
            {
              icon: ShieldCheck,
              title: 'Payments verified',
              text: 'We confirm every payment with the gateway before delivering. Never charged twice.',
            },
            {
              icon: Zap,
              title: 'Fast delivery',
              text: 'Most top-ups arrive within seconds. Electricity tokens are shown and sent to you.',
            },
            {
              icon: MessageCircle,
              title: 'Real support',
              text: 'Every order has a reference. Talk to a person on WhatsApp or open a ticket.',
            },
          ].map((f) => (
            <div key={f.title}>
              <f.icon className="size-6 text-primary" aria-hidden="true" />
              <h3 className="mt-3 font-semibold">{f.title}</h3>
              <p className="mt-1 text-sm text-muted-foreground">{f.text}</p>
            </div>
          ))}
        </div>
      </section>
    </>
  );
}
