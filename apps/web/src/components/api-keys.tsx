'use client';

import { useState, useTransition } from 'react';
import { Check, Copy, KeyRound } from 'lucide-react';
import { createApiKeyAction, revokeApiKeyAction } from '@/app/api-key-actions';

export interface ApiKeyView {
  id: string;
  name: string;
  prefix: string;
  environment: 'live' | 'test';
  scopes: string[];
  createdAt: string;
  createdBy: string | null;
  expiresAt: string | null;
  revokedAt: string | null;
  lastUsedAt: string | null;
  requests: number;
}
export interface ScopeGroupView {
  label: string;
  help: string;
  scopes: Array<{ scope: string; allowed: boolean }>;
}

const date = (iso: string) =>
  new Date(iso).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
const btn =
  'inline-flex min-h-11 items-center gap-1.5 rounded-md border border-border-input px-3 text-sm font-medium hover:bg-surface-2 disabled:opacity-60';

function CopyButton({ text, label }: { text: string; label: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      className={btn}
      onClick={async () => {
        await navigator.clipboard.writeText(text).catch(() => null);
        setDone(true);
        setTimeout(() => setDone(false), 1500);
      }}
    >
      {done ? (
        <Check aria-hidden className="size-4 text-success" />
      ) : (
        <Copy aria-hidden className="size-4" />
      )}
      {done ? 'Copied' : label}
    </button>
  );
}

export function CreateApiKey({
  slug,
  groups,
  baseUrl,
}: {
  slug: string;
  groups: ScopeGroupView[];
  baseUrl: string;
}) {
  const [name, setName] = useState('');
  const [env, setEnv] = useState<'live' | 'test'>('live');
  const [expiry, setExpiry] = useState('');
  const [picked, setPicked] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [made, setMade] = useState<{ key: string; name: string } | null>(null);
  const [pending, start] = useTransition();
  const toggle = (s: string) =>
    setPicked((p) => (p.includes(s) ? p.filter((x) => x !== s) : [...p, s]));

  if (made)
    return (
      <div
        className="space-y-3 rounded-lg border border-success bg-success-bg/40 p-4"
        data-testid="new-api-key"
      >
        <p className="font-semibold">Your new key “{made.name}”</p>
        <p className="text-sm text-fg-muted">
          Copy it now and keep it somewhere safe, like your server’s environment variables. We only
          keep a fingerprint of it, so it cannot be shown again.
        </p>
        <code
          className="block break-all rounded-md bg-bg p-3 font-mono text-sm"
          data-testid="api-key-value"
        >
          {made.key}
        </code>
        <div className="flex flex-wrap gap-2">
          <CopyButton text={made.key} label="Copy key" />
          <CopyButton
            text={`curl ${baseUrl}/v1/workspace -H "Authorization: Bearer ${made.key}"`}
            label="Copy a test command"
          />
          <button type="button" className={btn} onClick={() => setMade(null)}>
            Done
          </button>
        </div>
      </div>
    );

  return (
    <form
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        start(async () => {
          setError(null);
          const r = await createApiKeyAction(slug, {
            name,
            scopes: picked,
            environment: env,
            expiresInDays: expiry ? Number(expiry) : null,
          });
          if (r.error) setError(r.error);
          else if (r.key) {
            setMade({ key: r.key, name });
            setName('');
            setPicked([]);
          }
        });
      }}
    >
      <div className="grid gap-3 sm:grid-cols-3">
        <div className="sm:col-span-1">
          <label htmlFor="key-name" className="block text-sm font-medium">
            Name
          </label>
          <input
            id="key-name"
            value={name}
            maxLength={80}
            required
            placeholder="e.g. Order system"
            onChange={(e) => setName(e.currentTarget.value)}
            className="mt-1 min-h-11 w-full rounded-md border border-border-input bg-bg px-3 text-sm"
          />
        </div>
        <fieldset>
          <legend className="text-sm font-medium">Mode</legend>
          <div className="mt-1 flex gap-3">
            {(['live', 'test'] as const).map((v) => (
              <label key={v} className="flex min-h-11 items-center gap-2 text-sm">
                <input
                  type="radio"
                  name="env"
                  checked={env === v}
                  onChange={() => setEnv(v)}
                  className="size-4"
                />
                {v === 'live' ? 'Live' : 'Test (nothing is sent)'}
              </label>
            ))}
          </div>
        </fieldset>
        <div>
          <label htmlFor="key-expiry" className="block text-sm font-medium">
            Expires
          </label>
          <select
            id="key-expiry"
            value={expiry}
            onChange={(e) => setExpiry(e.currentTarget.value)}
            className="mt-1 min-h-11 w-full rounded-md border border-border-input bg-bg px-3 text-sm"
          >
            <option value="">Never</option>
            <option value="30">In 30 days</option>
            <option value="90">In 90 days</option>
            <option value="365">In 1 year</option>
          </select>
        </div>
      </div>
      <fieldset>
        <legend className="text-sm font-medium">Permissions</legend>
        <p className="text-xs text-fg-muted">
          Give the key only what it needs. Greyed-out ones are beyond your own role.
        </p>
        <div className="mt-2 flex flex-wrap gap-2">
          <button
            type="button"
            className={btn}
            onClick={() =>
              setPicked(
                groups
                  .flatMap((g) => g.scopes)
                  .filter((s) => s.allowed && s.scope.endsWith(':read'))
                  .map((s) => s.scope),
              )
            }
          >
            Read only
          </button>
          <button
            type="button"
            className={btn}
            onClick={() =>
              setPicked(
                groups
                  .flatMap((g) => g.scopes)
                  .filter((s) => s.allowed)
                  .map((s) => s.scope),
              )
            }
          >
            All I can grant
          </button>
          <button
            type="button"
            className={btn}
            onClick={() => setPicked([])}
            disabled={!picked.length}
          >
            Clear
          </button>
        </div>
        <div className="mt-2 grid gap-2 sm:grid-cols-2">
          {groups.map((g) => (
            <div key={g.label} className="rounded-md border border-border p-3">
              <p className="text-sm font-medium">{g.label}</p>
              <p className="text-xs text-fg-muted">{g.help}</p>
              <div className="mt-1 flex flex-wrap gap-x-4">
                {g.scopes.map((s) => (
                  <label
                    key={s.scope}
                    className={`flex min-h-10 items-center gap-2 text-sm ${s.allowed ? '' : 'opacity-50'}`}
                  >
                    <input
                      type="checkbox"
                      className="size-4"
                      disabled={!s.allowed}
                      checked={picked.includes(s.scope)}
                      onChange={() => toggle(s.scope)}
                      aria-label={s.scope}
                    />
                    <span className="font-mono text-xs">{s.scope}</span>
                  </label>
                ))}
              </div>
            </div>
          ))}
        </div>
      </fieldset>
      {!picked.length ? (
        <p className="text-xs text-fg-muted">Pick at least one permission to create the key.</p>
      ) : null}
      {error ? (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      ) : null}
      <button
        type="submit"
        disabled={pending || !name.trim() || !picked.length}
        className="inline-flex min-h-11 items-center gap-1.5 rounded-md bg-primary px-4 text-sm font-semibold text-primary-fg hover:bg-primary-hover disabled:opacity-60"
      >
        <KeyRound aria-hidden className="size-4" /> {pending ? 'Creating…' : 'Create key'}
      </button>
    </form>
  );
}

export function ApiKeyList({ slug, keys }: { slug: string; keys: ApiKeyView[] }) {
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  if (!keys.length)
    return <p className="px-5 py-4 text-fg-muted">No keys yet. Create one below.</p>;
  return (
    <>
      {error ? (
        <p role="alert" className="px-5 pt-3 text-sm text-danger">
          {error}
        </p>
      ) : null}
      <ul className="divide-y divide-border" data-testid="api-key-list">
        {keys.map((k) => {
          const expired = k.expiresAt && new Date(k.expiresAt) < new Date();
          return (
            <li
              key={k.id}
              className={`flex flex-wrap items-start gap-3 px-5 py-3 ${k.revokedAt ? 'opacity-60' : ''}`}
            >
              <div className="min-w-0 flex-1">
                <p className="font-medium">
                  {k.name}
                  <span
                    className={`ml-2 rounded-full px-2 py-0.5 text-xs font-medium ${k.environment === 'live' ? 'bg-success-bg text-success' : 'bg-warning-bg text-warning'}`}
                  >
                    {k.environment === 'live' ? 'Live' : 'Test'}
                  </span>
                  {k.revokedAt ? (
                    <span className="ml-2 text-xs text-fg-muted">Revoked {date(k.revokedAt)}</span>
                  ) : null}
                  {!k.revokedAt && expired ? (
                    <span className="ml-2 text-xs text-danger">Expired</span>
                  ) : null}
                </p>
                <p className="font-mono text-xs text-fg-muted">{k.prefix}.••••</p>
                <p className="mt-1 text-xs text-fg-muted">{k.scopes.join(' · ')}</p>
                <p className="text-xs text-fg-subtle">
                  Created {date(k.createdAt)}
                  {k.createdBy ? ` by ${k.createdBy}` : ''} ·{' '}
                  {k.lastUsedAt
                    ? `last used ${date(k.lastUsedAt)} · ${k.requests.toLocaleString('en-IN')} requests`
                    : 'never used'}
                  {k.expiresAt && !expired ? ` · expires ${date(k.expiresAt)}` : ''}
                </p>
              </div>
              {!k.revokedAt ? (
                <button
                  type="button"
                  className={btn + ' text-danger'}
                  disabled={pending}
                  onClick={() => {
                    if (!confirm(`Revoke “${k.name}”? Anything using it stops working at once.`))
                      return;
                    start(async () => {
                      setError(null);
                      const r = await revokeApiKeyAction(slug, k.id);
                      if (r.error) setError(r.error);
                    });
                  }}
                >
                  Revoke
                </button>
              ) : null}
            </li>
          );
        })}
      </ul>
    </>
  );
}
