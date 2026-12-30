'use client';

import Link from 'next/link';
import { useState, useTransition } from 'react';
import { revokeOAuthGrantAction } from '@/app/oauth-actions';

export interface ConnectedAppView {
  id: string;
  name: string;
  logoUrl: string | null;
  host: string | null;
  approvedBy: string | null;
  mine: boolean;
  /** Plain-words permissions. */
  permissions: Array<{ scope: string; label: string }>;
  createdAt: string;
  lastUsedAt: string | null;
}

const date = (iso: string) =>
  new Date(iso).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
const btn =
  'inline-flex min-h-11 items-center gap-1.5 rounded-md border border-border-input px-3 text-sm font-medium hover:bg-surface-2 disabled:opacity-60';

export function ConnectedApps({
  slug,
  apps,
  seesAll,
}: {
  slug: string;
  apps: ConnectedAppView[];
  seesAll: boolean;
}) {
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  if (!apps.length)
    return (
      <p className="px-5 py-4 text-fg-muted" data-testid="connected-apps-empty">
        {seesAll ? 'No AI assistants or apps are connected.' : 'You have not connected any apps.'}{' '}
        Add Nudgely as a connector in Claude or ChatGPT (see{' '}
        <Link href="/developers#mcp" className="text-primary underline underline-offset-2">
          how
        </Link>
        ) and sign in to connect one.
      </p>
    );
  return (
    <>
      {error ? (
        <p role="alert" className="px-5 pt-3 text-sm text-danger">
          {error}
        </p>
      ) : null}
      <ul className="divide-y divide-border" data-testid="connected-apps">
        {apps.map((a) => (
          <li key={a.id} className="flex flex-wrap items-start gap-3 px-5 py-3">
            {a.logoUrl ? (
              // eslint-disable-next-line @next/next/no-img-element -- any https host the app names
              <img
                src={a.logoUrl}
                alt=""
                width={32}
                height={32}
                referrerPolicy="no-referrer"
                className="size-8 rounded-md border border-border object-contain"
              />
            ) : (
              <span
                aria-hidden
                className="grid size-8 place-items-center rounded-md bg-primary/10 text-sm font-semibold text-primary"
              >
                {[...a.name][0]?.toUpperCase() ?? '?'}
              </span>
            )}
            <div className="min-w-0 flex-1">
              <p className="font-medium">
                {a.name}
                {a.host ? <span className="ml-2 text-xs text-fg-muted">{a.host}</span> : null}
              </p>
              <ul className="mt-1 text-xs text-fg-muted">
                {a.permissions.map((p) => (
                  <li key={p.scope} title={p.scope}>
                    {p.label}
                  </li>
                ))}
              </ul>
              <p className="mt-1 text-xs text-fg-subtle">
                Connected {date(a.createdAt)}
                {a.approvedBy ? ` by ${a.mine ? 'you' : a.approvedBy}` : ''} ·{' '}
                {a.lastUsedAt ? `last used ${date(a.lastUsedAt)}` : 'not used yet'}
              </p>
            </div>
            <button
              type="button"
              className={btn + ' text-danger'}
              disabled={pending}
              onClick={() => {
                if (
                  !confirm(
                    `Disconnect “${a.name}”? It stops working at once and has to sign in again to reconnect.`,
                  )
                )
                  return;
                start(async () => {
                  setError(null);
                  const r = await revokeOAuthGrantAction(slug, a.id);
                  if (r.error) setError(r.error);
                });
              }}
            >
              Disconnect
            </button>
          </li>
        ))}
      </ul>
    </>
  );
}
