import type { Metadata, Viewport } from 'next';
import { Inter, JetBrains_Mono } from 'next/font/google';
import { headers } from 'next/headers';
import { connection } from 'next/server';
import { APP_BRIDGE_SRC } from '@/lib/security-headers';
import './globals.css';

const inter = Inter({ subsets: ['latin'], variable: '--font-inter', display: 'swap' });
const mono = JetBrains_Mono({
  subsets: ['latin'],
  variable: '--font-jetbrains-mono',
  display: 'swap',
});

export const metadata: Metadata = {
  title: { default: 'Nudgely', template: '%s · Nudgely' },
  description: 'WhatsApp and email automation for D2C brands.',
  robots: { index: false, follow: false },
  applicationName: 'Nudgely',
  appleWebApp: { capable: true, title: 'Nudgely', statusBarStyle: 'default' },
  icons: {
    icon: [
      { url: '/icons/icon.svg', type: 'image/svg+xml' },
      { url: '/icons/icon-192.png', sizes: '192x192' },
    ],
    apple: [{ url: '/icons/apple-touch-icon.png', sizes: '180x180' }],
  },
  formatDetection: { telephone: false },
};

export const viewport: Viewport = {
  themeColor: [
    { media: '(prefers-color-scheme: light)', color: '#075e54' },
    { media: '(prefers-color-scheme: dark)', color: '#111b21' },
  ],
  width: 'device-width',
  initialScale: 1,
  viewportFit: 'cover',
};

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  // Every page is rendered per request so its scripts carry that request's CSP nonce (proxy.ts).
  await connection();
  // The embedded Shopify app (proxy.ts marks it): Shopify wants App Bridge as the first script in
  // <head>, loaded from its CDN, with the app's client id in a meta tag.
  const h = await headers();
  const embedded = h.get('x-nudgely-embedded') === '1' && Boolean(process.env.SHOPIFY_API_KEY);
  return (
    <html lang="en-IN" className={`${inter.variable} ${mono.variable}`}>
      {embedded ? (
        <head>
          <meta name="shopify-api-key" content={process.env.SHOPIFY_API_KEY} />
          {/* Shopify requires App Bridge as a plain blocking script (no async/defer). */}
          {/* eslint-disable-next-line @next/next/no-sync-scripts */}
          <script src={APP_BRIDGE_SRC} nonce={h.get('x-nonce') ?? undefined} />
        </head>
      ) : null}
      <body className="min-h-dvh font-sans antialiased">{children}</body>
    </html>
  );
}
