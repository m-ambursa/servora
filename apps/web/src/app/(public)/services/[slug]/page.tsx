import { Clock } from 'lucide-react';
import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { buttonVariants } from '@servora/ui';

const SERVICES: Record<string, { title: string; text: string }> = {
  cac: {
    title: 'CAC registration',
    text: 'Register a business name or company with the Corporate Affairs Commission through our accredited partners.',
  },
  nin: {
    title: 'NIN services',
    text: 'NIN slip printing, verification and modification requests, handled by licensed partners.',
  },
  affidavit: {
    title: 'Affidavit services',
    text: 'Court affidavits for change of name, loss of documents and more — prepared and delivered.',
  },
};

export function generateStaticParams() {
  return Object.keys(SERVICES).map((slug) => ({ slug }));
}

export async function generateMetadata({
  params,
}: {
  params: Promise<{ slug: string }>;
}): Promise<Metadata> {
  const { slug } = await params;
  return { title: SERVICES[slug]?.title ?? 'Service' };
}

export default async function ComingSoonPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const service = SERVICES[slug];
  if (!service) notFound();
  return (
    <section className="mx-auto max-w-xl px-4 py-16 text-center">
      <span className="mx-auto grid size-14 place-items-center rounded-full bg-primary-soft text-primary-soft-foreground">
        <Clock className="size-7" aria-hidden="true" />
      </span>
      <h1 className="mt-6 text-3xl font-bold tracking-tight">{service.title}</h1>
      <p className="mt-3 text-muted-foreground">{service.text}</p>
      <p className="mt-6 rounded-card bg-surface-muted p-4 text-sm">
        Online requests are opening soon. Until then, our support team can guide you through the
        process.
      </p>
      <div className="mt-8 flex flex-col justify-center gap-3 sm:flex-row">
        <Link href="/support" className={buttonVariants()}>
          Talk to support
        </Link>
        <Link href="/" className={buttonVariants({ variant: 'secondary' })}>
          Back to home
        </Link>
      </div>
    </section>
  );
}
