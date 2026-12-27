'use client';

import { CircleAlert, SearchX } from 'lucide-react';
import Link from 'next/link';
import { useEffect } from 'react';

/** The reference code Next gives a server error (matches the server log line), if any. */
export function errorDigest(error: unknown): string | null {
  if (error && typeof error === 'object' && 'digest' in error) {
    const d = (error as { digest?: unknown }).digest;
    if (typeof d === 'string' && d) return d.slice(0, 64);
  }
  return null;
}

const button =
  'inline-flex min-h-11 items-center justify-center rounded-md px-4 font-semibold focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:outline-none';

/**
 * What error.tsx files show. Never shows the error's message or stack outside development:
 * only the digest, which support can match to the server log.
 */
export function ErrorView({
  error,
  retry,
  homeHref = '/',
  homeLabel = 'Go home',
  fullPage = false,
}: {
  error: unknown;
  retry?: () => void;
  homeHref?: string;
  homeLabel?: string;
  fullPage?: boolean;
}) {
  const digest = errorDigest(error);
  useEffect(() => {
    console.error(digest ? `Error reference ${digest}` : error);
  }, [error, digest]);
  const devMessage =
    process.env.NODE_ENV === 'development' && error instanceof Error ? error.message : null;
  return (
    <div className={fullPage ? 'grid min-h-dvh place-items-center bg-surface px-4' : 'px-4'}>
      <div
        role="alert"
        className="mx-auto my-16 max-w-md rounded-lg border border-border bg-bg p-8 text-center shadow-sm"
      >
        <CircleAlert aria-hidden className="mx-auto size-10 text-danger" />
        <h1 className="mt-4 text-h3 font-semibold">Something went wrong</h1>
        <p className="mt-2 text-fg-muted">
          This page could not be shown. Try again, and if it keeps happening, contact support.
        </p>
        {digest ? (
          <p className="mt-4 text-sm text-fg-subtle">
            Reference code:{' '}
            <code className="rounded bg-surface-2 px-1.5 py-0.5 font-mono text-fg">{digest}</code>
          </p>
        ) : null}
        {devMessage ? (
          <p className="mt-4 rounded-md bg-danger-bg p-3 text-left font-mono text-xs text-danger">
            {devMessage}
          </p>
        ) : null}
        <div className="mt-6 flex flex-col justify-center gap-2 sm:flex-row">
          {retry ? (
            <button
              type="button"
              onClick={() => retry()}
              className={`${button} bg-primary text-primary-fg hover:bg-primary-hover`}
            >
              Try again
            </button>
          ) : null}
          {/* A plain link: a full page load also clears a broken client state. */}
          <a href={homeHref} className={`${button} border border-border hover:bg-surface-2`}>
            {homeLabel}
          </a>
        </div>
      </div>
    </div>
  );
}

export function NotFoundView({
  homeHref = '/',
  homeLabel = 'Go home',
  fullPage = false,
}: {
  homeHref?: string;
  homeLabel?: string;
  fullPage?: boolean;
}) {
  return (
    <div className={fullPage ? 'grid min-h-dvh place-items-center bg-surface px-4' : 'px-4'}>
      <div className="mx-auto my-16 max-w-md rounded-lg border border-border bg-bg p-8 text-center shadow-sm">
        <SearchX aria-hidden className="mx-auto size-10 text-primary" />
        <h1 className="mt-4 text-h3 font-semibold">Page not found</h1>
        <p className="mt-2 text-fg-muted">
          This page does not exist, or you do not have access to it. Check the address, or go back
          home.
        </p>
        <div className="mt-6 flex justify-center">
          <Link
            href={homeHref}
            className={`${button} bg-primary text-primary-fg hover:bg-primary-hover`}
          >
            {homeLabel}
          </Link>
        </div>
      </div>
    </div>
  );
}
