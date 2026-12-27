'use client';

import './globals.css';
import { ErrorView } from '@/components/error-view';

/** Replaces the root layout when it fails, so it brings its own document and styles. */
export default function GlobalError({ error, retry }: { error: unknown; retry: () => void }) {
  return (
    <html lang="en-IN">
      <body className="min-h-dvh font-sans antialiased">
        <title>Something went wrong · Nudgely</title>
        <ErrorView error={error} retry={retry} fullPage />
      </body>
    </html>
  );
}
