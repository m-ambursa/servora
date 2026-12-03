import type { Metadata } from 'next';

export const metadata: Metadata = { title: 'Privacy notice' };

export default function PrivacyPage() {
  return (
    <article className="mx-auto max-w-3xl px-4 py-12 [&_h2]:mt-8 [&_h2]:text-xl [&_h2]:font-semibold [&_p]:mt-3 [&_p]:text-muted-foreground">
      <h1 className="text-3xl font-bold tracking-tight">Privacy notice</h1>
      <p>
        Servora processes personal data in line with the Nigeria Data Protection Act 2023. The final
        notice is provided by the operator before launch.
      </p>
      <h2>What we collect</h2>
      <p>
        Your name, phone number, optional email, the numbers you buy for (phone, meter, smartcard)
        and the records needed to deliver orders, handle refunds and meet legal obligations.
      </p>
      <h2>How it is protected</h2>
      <p>
        Sensitive values such as electricity tokens are encrypted at rest. Messages we send on
        WhatsApp and SMS avoid personal details beyond what you need to recognise your order.
      </p>
      <h2>Your choices</h2>
      <p>
        You can change how we notify you (WhatsApp, SMS, email) from your profile at any time and
        contact support to access or correct your data.
      </p>
    </article>
  );
}
