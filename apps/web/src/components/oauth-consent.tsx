'use client';

import { useState, useTransition } from 'react';
import { ShieldAlert, ShieldCheck } from 'lucide-react';
import { approveOAuthAction, denyOAuthAction } from '@/app/oauth-actions';
import { authClient } from '@/lib/auth-client';

export interface ConsentWorkspace {
  id: string;
  name: string;
  role: string;
  /** API scopes this member can give in this workspace. */
  granted: string[];
  /** Requested scopes their role cannot give here. */
  cannot: string[];
}

const btn =
  'inline-flex min-h-11 flex-1 items-center justify-center rounded-md px-4 text-sm font-semibold disabled:opacity-60';

export function OAuthConsent({
  ticket,
  email,
  app,
  requested,
  staysConnected,
  ignored,
  workspaces,
}: {
  ticket: string;
  email: string;
  app: {
    name: string;
    logoUrl: string | null;
    host: string | null;
    /** The host is proven (the app's id is a URL on it), not only claimed. */
    verifiedHost: boolean;
    redirectHost: string;
    loopback: boolean;
  };
  requested: Array<{ scope: string; label: string }>;
  staysConnected: boolean;
  ignored: string[];
  workspaces: ConsentWorkspace[];
}) {
  const [wsId, setWsId] = useState(workspaces.length === 1 ? workspaces[0]!.id : '');
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const ws = workspaces.find((w) => w.id === wsId) ?? null;
  const go = (fn: () => Promise<{ url?: string; error?: string }>) =>
    start(async () => {
      setError(null);
      const r = await fn();
      if (r.url) window.location.assign(r.url);
      else setError(r.error ?? 'Something went wrong. Try again.');
    });

  return (
    <div data-testid="oauth-consent">
      <div className="flex items-center gap-3">
        {app.logoUrl ? (
          // eslint-disable-next-line @next/next/no-img-element -- any https host the app names
          <img
            src={app.logoUrl}
            alt=""
            width={40}
            height={40}
            referrerPolicy="no-referrer"
            className="size-10 rounded-md border border-border object-contain"
          />
        ) : (
          <span
            aria-hidden
            className="grid size-10 place-items-center rounded-md bg-primary/10 font-semibold text-primary"
          >
            {[...app.name][0]?.toUpperCase() ?? '?'}
          </span>
        )}
        <div className="min-w-0">
          <h1 className="text-h3 font-semibold leading-tight">Connect {app.name} to Nudgely</h1>
          {app.host ? (
            <p className="text-xs text-fg-muted">
              {app.verifiedHost ? 'From ' : 'Says it is from '}
              <strong className="text-fg">{app.host}</strong>
            </p>
          ) : null}
        </div>
      </div>

      <p className="mt-4 text-sm text-fg-muted">
        After you allow it, you’ll go back to{' '}
        <strong className="text-fg">{app.redirectHost}</strong>. Only continue if you started this
        from {app.name}.
      </p>
      {app.loopback ? (
        <p
          role="note"
          className="mt-3 flex gap-2 rounded-md bg-warning-bg p-3 text-sm text-warning"
          data-testid="oauth-loopback-warning"
        >
          <ShieldAlert aria-hidden className="mt-0.5 size-4 shrink-0" />
          This app runs on a computer (it sends you back to {app.redirectHost}). Any program on that
          computer could pretend to be it, so only allow it if you just started it yourself.
        </p>
      ) : null}

      <fieldset className="mt-5">
        <legend className="text-sm font-medium">Workspace</legend>
        <div className="mt-1 space-y-2">
          {workspaces.map((w) => (
            <label
              key={w.id}
              className={`flex min-h-11 cursor-pointer items-center gap-3 rounded-md border px-3 ${w.id === wsId ? 'border-primary bg-primary/5' : 'border-border-input hover:bg-surface-2'}`}
            >
              <input
                type="radio"
                name="workspace"
                className="size-4"
                checked={w.id === wsId}
                onChange={() => setWsId(w.id)}
              />
              <span className="flex-1 font-medium">{w.name}</span>
              <span className="text-xs capitalize text-fg-muted">{w.role}</span>
            </label>
          ))}
        </div>
      </fieldset>

      <section className="mt-5" aria-labelledby="oauth-perms">
        <h2 id="oauth-perms" className="text-sm font-medium">
          {app.name} will be able to
        </h2>
        <ul className="mt-2 space-y-1.5 text-sm" data-testid="oauth-scopes">
          {requested.map((s) => {
            const blocked = ws ? ws.cannot.includes(s.scope) : false;
            return (
              <li
                key={s.scope}
                className={`flex gap-2 ${blocked ? 'text-fg-subtle line-through' : ''}`}
                title={s.scope}
              >
                <ShieldCheck
                  aria-hidden
                  className={`mt-0.5 size-4 shrink-0 ${blocked ? 'opacity-40' : 'text-success'}`}
                />
                <span>
                  {s.label}
                  {blocked ? <span className="sr-only"> (your role cannot give this)</span> : null}
                </span>
              </li>
            );
          })}
        </ul>
        {ws && ws.cannot.length ? (
          <p className="mt-2 text-xs text-fg-muted" data-testid="oauth-capped">
            Crossed-out items are beyond your role ({ws.role}) in {ws.name}, so {app.name} won’t get
            them. An owner or admin can connect it with everything.
          </p>
        ) : null}
        {ignored.length ? (
          <p className="mt-2 text-xs text-fg-muted">
            It also asked for things Nudgely doesn’t offer to apps ({ignored.join(', ')}); those are
            left out.
          </p>
        ) : null}
        <p className="mt-3 text-xs text-fg-muted">
          It can never send messages or campaigns by itself: a campaign it drafts waits for an owner
          or admin to approve it in Nudgely.{' '}
          {staysConnected
            ? 'It stays connected until you disconnect it in Settings → Developer → Connected apps.'
            : 'You can disconnect it any time in Settings → Developer → Connected apps.'}
        </p>
      </section>

      {error ? (
        <p role="alert" className="mt-4 text-sm text-danger">
          {error}
        </p>
      ) : null}
      <div className="mt-5 flex gap-2">
        <button
          type="button"
          className={`${btn} border border-border-input hover:bg-surface-2`}
          disabled={pending}
          onClick={() => go(() => denyOAuthAction(ticket))}
          data-testid="oauth-deny"
        >
          Cancel
        </button>
        <button
          type="button"
          className={`${btn} bg-primary text-primary-fg hover:bg-primary-hover`}
          disabled={pending || !ws || !ws.granted.length}
          onClick={() => ws && go(() => approveOAuthAction(ticket, ws.id))}
          data-testid="oauth-approve"
        >
          {pending ? 'One moment…' : 'Allow'}
        </button>
      </div>
      {ws && !ws.granted.length ? (
        <p className="mt-2 text-xs text-danger">
          Your role in {ws.name} can’t give any of these. Ask an owner or admin to connect it.
        </p>
      ) : !ws ? (
        <p className="mt-2 text-xs text-fg-muted">Pick a workspace to continue.</p>
      ) : null}
      <p className="mt-4 border-t border-border pt-3 text-xs text-fg-subtle">
        Signed in as {email}. Not you?{' '}
        <button
          type="button"
          className="underline underline-offset-2 hover:text-fg"
          onClick={async () => {
            await authClient.signOut();
            // The page asks for a sign-in again and comes back here with the same request.
            window.location.reload();
          }}
        >
          Use another account
        </button>
      </p>
    </div>
  );
}
