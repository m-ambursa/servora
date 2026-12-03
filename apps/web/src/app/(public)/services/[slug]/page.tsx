import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import {
  SERVICE_REQUEST_SLUGS,
  SERVICE_REQUEST_TYPE_INFO,
  type ServiceRequestType,
} from '@servora/shared';
import { buttonVariants } from '@servora/ui';
import { ServicePrice } from './price';

const GROUPS: Record<string, { title: string; intro: string; types: ServiceRequestType[] }> = {
  cac: {
    title: 'CAC registration',
    intro:
      'Register a business name or a private limited company. You fill in one form and upload your documents; an accredited CAC agent files it for you and we keep you updated.',
    types: ['CAC_BUSINESS_NAME', 'CAC_LIMITED_COMPANY'],
  },
  nin: {
    title: 'NIN assistance',
    intro:
      'Help with NIN enrolment and data corrections. The work itself is done only by NIMC-licensed partners; we prepare your application and follow it up.',
    types: ['NIN_ENROLMENT', 'NIN_MODIFICATION'],
  },
  affidavit: {
    title: 'Affidavits',
    intro:
      'Change of name, loss of documents, age declaration and other affidavits. A legal practitioner reviews the draft and it is sworn before a commissioner for oaths.',
    types: ['AFFIDAVIT'],
  },
};

export function generateStaticParams() {
  return Object.keys(GROUPS).map((slug) => ({ slug }));
}

export async function generateMetadata({
  params,
}: {
  params: Promise<{ slug: string }>;
}): Promise<Metadata> {
  const { slug } = await params;
  const g = GROUPS[slug];
  return g ? { title: g.title, description: g.intro } : { title: 'Service' };
}

export default async function ServicePage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const group = GROUPS[slug];
  if (!group) notFound();
  return (
    <section className="mx-auto max-w-3xl px-4 py-12 sm:py-16">
      <h1 className="text-3xl font-bold tracking-tight">{group.title}</h1>
      <p className="mt-3 text-lg text-muted-foreground">{group.intro}</p>
      <ul className="mt-8 grid gap-6">
        {group.types.map((type) => {
          const info = SERVICE_REQUEST_TYPE_INFO[type];
          return (
            <li key={type} className="rounded-card border border-border bg-surface p-5">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <h2 className="text-xl font-semibold">{info.title}</h2>
                  <p className="mt-1 text-muted-foreground">{info.summary}</p>
                </div>
                <ServicePrice type={type} />
              </div>
              <dl className="mt-4 grid gap-3 text-sm sm:grid-cols-2">
                <div>
                  <dt className="text-muted-foreground">Handled by</dt>
                  <dd className="font-medium">{info.authority}</dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">Typical time</dt>
                  <dd className="font-medium">{info.typicalDuration}</dd>
                </div>
                <div className="sm:col-span-2">
                  <dt className="text-muted-foreground">You will need</dt>
                  <dd>
                    <ul className="mt-1 list-disc pl-5">
                      {info.documents.map((d) => (
                        <li key={d.label}>
                          {d.label}
                          {d.min === 0 ? ' (optional)' : ''}
                        </li>
                      ))}
                    </ul>
                  </dd>
                </div>
              </dl>
              <p className="mt-4 rounded-card bg-surface-muted p-3 text-sm">{info.disclaimer}</p>
              <Link
                href={`/requests/new/${SERVICE_REQUEST_SLUGS[type]}`}
                className={`${buttonVariants()} mt-4`}
              >
                Start a request
              </Link>
            </li>
          );
        })}
      </ul>
      <p className="mt-8 text-sm text-muted-foreground">
        Questions first?{' '}
        <Link href="/support" className="font-medium text-primary hover:underline">
          Talk to our support team
        </Link>
        .
      </p>
    </section>
  );
}
