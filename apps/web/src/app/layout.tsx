import type { Metadata, Viewport } from 'next';
import { headers } from 'next/headers';
import type { ReactNode } from 'react';
import { Providers } from '@/components/providers';
import './globals.css';

export const metadata: Metadata = {
  title: { default: 'Servora — Airtime, data, bills and more', template: '%s · Servora' },
  description:
    'Buy airtime and data, pay electricity and cable TV bills in seconds — on the web or on WhatsApp.',
  applicationName: 'Servora',
};

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  themeColor: [
    { media: '(prefers-color-scheme: light)', color: '#f5f7f6' },
    { media: '(prefers-color-scheme: dark)', color: '#0b141a' },
  ],
};

// Applies a saved light/dark choice before first paint (no flash). Static string, no user input.
const themeScript = `try{var t=localStorage.getItem('svr-theme');if(t==='light'||t==='dark')document.documentElement.dataset.theme=t}catch(e){}`;

export default async function RootLayout({ children }: { children: ReactNode }) {
  // Per-request nonce from src/proxy.ts (CSP); this also makes every page render dynamically.
  const nonce = (await headers()).get('x-nonce') ?? undefined;
  return (
    <html lang="en-NG" suppressHydrationWarning>
      <head>
        <script nonce={nonce} dangerouslySetInnerHTML={{ __html: themeScript }} />
      </head>
      <body className="min-h-dvh">
        <a
          href="#main"
          className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-50 focus:rounded-control focus:bg-surface focus:px-4 focus:py-2 focus:shadow-lg"
        >
          Skip to content
        </a>
        <Providers>{children}</Providers>
      </body>
    </html>
  );
}
