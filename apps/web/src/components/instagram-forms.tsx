'use client';

import Link from 'next/link';
import { useActionState, useState, useTransition } from 'react';
import type { FormState } from '@/app/actions';

type Action = (prev: FormState, form: FormData) => Promise<FormState>;

const inputCls =
  'mt-1 block min-h-11 w-full rounded-md border border-border-input bg-bg px-3 shadow-xs';
const btn =
  'inline-flex min-h-11 items-center justify-center rounded-md px-4 font-medium disabled:opacity-60';
const primary = `${btn} bg-primary text-primary-fg hover:bg-primary-hover`;
const secondary = `${btn} border border-border hover:bg-surface`;

function Alert({ state, ok }: { state: FormState; ok?: string }) {
  if (state.error)
    return (
      <p role="alert" className="rounded-md border border-danger bg-danger-bg p-3 text-sm">
        {state.error}
      </p>
    );
  if (state.ok && ok)
    return (
      <p role="status" className="rounded-md border border-success bg-success-bg p-3 text-sm">
        {ok}
      </p>
    );
  return null;
}

export function ConnectInstagramForm({ action }: { action: Action }) {
  const [state, formAction, pending] = useActionState(action, {});
  return (
    <form action={formAction} className="space-y-3" autoComplete="off" data-testid="ig-connect">
      <Alert state={state} ok="Instagram is connected. New DMs and comments will show up here." />
      <label className="block text-sm font-medium">
        Instagram access token
        <input
          name="token"
          required
          spellCheck={false}
          placeholder="IGAA…"
          className={`${inputCls} font-mono text-sm`}
        />
      </label>
      <p className="text-sm text-fg-subtle">
        From your Meta app: Instagram → API setup with Instagram login → Generate token, for your
        business or creator account. We check it with Instagram, keep it encrypted and never show it
        again.
      </p>
      <button type="submit" disabled={pending} className={primary}>
        {pending ? 'Checking…' : 'Connect Instagram'}
      </button>
    </form>
  );
}

export function AddTestAccountButton({ action }: { action: () => Promise<FormState> }) {
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  return (
    <div>
      <button
        type="button"
        disabled={pending}
        className={secondary}
        onClick={() => start(async () => setError((await action()).error ?? null))}
      >
        {pending ? 'Adding…' : 'Add a test account'}
      </button>
      {error ? (
        <p role="alert" className="mt-2 text-sm text-danger">
          {error}
        </p>
      ) : null}
    </div>
  );
}

export function SmallAction({
  action,
  label,
  confirm,
  danger,
}: {
  action: () => Promise<void>;
  label: string;
  confirm?: string;
  danger?: boolean;
}) {
  const [pending, start] = useTransition();
  return (
    <button
      type="button"
      disabled={pending}
      onClick={() => {
        if (confirm && !window.confirm(confirm)) return;
        start(() => action());
      }}
      className={`min-h-9 rounded-md border px-3 text-sm disabled:opacity-60 ${danger ? 'border-danger/40 text-danger hover:bg-danger-bg' : 'border-border hover:bg-surface'}`}
    >
      {pending ? '…' : label}
    </button>
  );
}

export interface RuleInitial {
  name: string;
  active: boolean;
  match: 'keyword' | 'any';
  keywords: string[];
  mediaIds: string[];
  dmText: string;
  buttonTitle: string | null;
  buttonUrl: string | null;
  publicReplies: string[];
}

const EMPTY: RuleInitial = {
  name: '',
  active: true,
  match: 'keyword',
  keywords: [],
  mediaIds: [],
  dmText: 'Hi {{username}}! Here is the link you asked for 👇',
  buttonTitle: null,
  buttonUrl: null,
  publicReplies: [],
};

/** Create or edit a comment-to-DM rule. */
export function CommentRuleForm({
  action,
  initial,
  canEdit,
}: {
  action: Action;
  initial?: RuleInitial;
  canEdit: boolean;
}) {
  const [state, formAction, pending] = useActionState(action, {});
  const r = initial ?? EMPTY;
  const [match, setMatch] = useState(r.match);
  const [dm, setDm] = useState(r.dmText);
  const preview = dm.replace(/\{\{\s*username\s*\}\}/gi, '@aanya.k');
  return (
    <form
      action={formAction}
      className="grid gap-4 lg:grid-cols-[1fr_18rem]"
      data-testid="rule-form"
    >
      <fieldset disabled={!canEdit} className="space-y-4">
        <Alert
          state={state}
          ok={initial ? 'Saved.' : 'Rule added. It works on new comments from now on.'}
        />
        <label className="block text-sm font-medium">
          Name
          <input
            name="name"
            required
            maxLength={80}
            defaultValue={r.name}
            placeholder="Price question"
            className={inputCls}
          />
        </label>
        <fieldset>
          <legend className="text-sm font-medium">When someone comments</legend>
          <div className="mt-1 flex flex-wrap gap-4 text-sm">
            <label className="inline-flex min-h-11 items-center gap-2">
              <input
                type="radio"
                name="match"
                value="keyword"
                checked={match === 'keyword'}
                onChange={() => setMatch('keyword')}
              />{' '}
              one of these words
            </label>
            <label className="inline-flex min-h-11 items-center gap-2">
              <input
                type="radio"
                name="match"
                value="any"
                checked={match === 'any'}
                onChange={() => setMatch('any')}
              />{' '}
              anything (every comment)
            </label>
          </div>
        </fieldset>
        {match === 'keyword' ? (
          <label className="block text-sm font-medium">
            Keywords
            <input
              name="keywords"
              defaultValue={r.keywords.join(', ')}
              placeholder="price, link, kitna, 💰"
              className={inputCls}
            />
            <span className="mt-1 block font-normal text-fg-subtle">
              Separate with commas. Any case; whole words, so “link” does not match “linked”.
            </span>
          </label>
        ) : null}
        <label className="block text-sm font-medium">
          Only on these posts or reels (optional)
          <input
            name="media_ids"
            defaultValue={r.mediaIds.join(', ')}
            placeholder="All posts"
            className={`${inputCls} font-mono text-sm`}
          />
          <span className="mt-1 block font-normal text-fg-subtle">
            Post ids, separated by commas. Leave empty for every post and reel.
          </span>
        </label>
        <label className="block text-sm font-medium">
          DM they get
          <textarea
            name="dm_text"
            required
            maxLength={1000}
            rows={4}
            value={dm}
            onChange={(e) => setDm(e.target.value)}
            className={`${inputCls} py-2`}
          />
          <span className="mt-1 block font-normal text-fg-subtle">
            {'{{username}}'} becomes their @name. Instagram allows one DM per comment, within 7
            days.
          </span>
        </label>
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="block text-sm font-medium">
            Button text (optional)
            <input
              name="button_title"
              maxLength={20}
              defaultValue={r.buttonTitle ?? ''}
              placeholder="Shop now"
              className={inputCls}
            />
          </label>
          <label className="block text-sm font-medium">
            Button link
            <input
              name="button_url"
              type="url"
              defaultValue={r.buttonUrl ?? ''}
              placeholder="https://yourstore.in/products/…"
              className={inputCls}
            />
          </label>
        </div>
        <label className="block text-sm font-medium">
          Public reply under the comment (optional)
          <textarea
            name="public_replies"
            rows={3}
            defaultValue={r.publicReplies.join('\n')}
            placeholder={'Sent you a DM {{username}} 💌\nCheck your DMs!'}
            className={`${inputCls} py-2`}
          />
          <span className="mt-1 block font-normal text-fg-subtle">
            One per line; we take turns so replies do not all look the same.
          </span>
        </label>
        <label className="inline-flex min-h-11 items-center gap-2 text-sm">
          <input type="checkbox" name="active" defaultChecked={r.active} /> On
        </label>
        {canEdit ? (
          <div>
            <button type="submit" disabled={pending} className={primary}>
              {pending ? 'Saving…' : initial ? 'Save rule' : 'Add rule'}
            </button>
          </div>
        ) : null}
      </fieldset>
      <div
        aria-label="DM preview"
        className="self-start rounded-2xl border border-border bg-surface p-3"
      >
        <p className="mb-2 text-xs font-medium text-fg-subtle">Preview in their DMs</p>
        <div className="rounded-2xl rounded-bl-sm bg-bg p-3 text-sm whitespace-pre-wrap shadow-xs">
          {preview || '…'}
        </div>
      </div>
    </form>
  );
}

export function SimulateForm({ action, slug }: { action: Action; slug: string }) {
  const [state, formAction, pending] = useActionState(action, {});
  const [kind, setKind] = useState<'comment' | 'dm'>('comment');
  return (
    <form action={formAction} className="space-y-3" data-testid="ig-simulate">
      {state.error ? (
        <p role="alert" className="rounded-md border border-danger bg-danger-bg p-3 text-sm">
          {state.error}
        </p>
      ) : null}
      {state.ok ? (
        <p
          role="status"
          className="rounded-md border border-success bg-success-bg p-3 text-sm"
          data-testid="ig-simulated"
        >
          {state.values?.result}{' '}
          {state.values?.contact ? (
            <Link
              className="text-primary underline"
              href={`/w/${slug}/inbox?c=${state.values.contact}`}
            >
              Open the chat
            </Link>
          ) : null}
        </p>
      ) : null}
      <div className="flex flex-wrap gap-4 text-sm">
        <label className="inline-flex min-h-11 items-center gap-2">
          <input
            type="radio"
            name="kind"
            value="comment"
            checked={kind === 'comment'}
            onChange={() => setKind('comment')}
          />{' '}
          A comment on a post
        </label>
        <label className="inline-flex min-h-11 items-center gap-2">
          <input
            type="radio"
            name="kind"
            value="dm"
            checked={kind === 'dm'}
            onChange={() => setKind('dm')}
          />{' '}
          A DM
        </label>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="block text-sm font-medium">
          Their username
          <input name="username" placeholder="aanya.k" className={inputCls} />
        </label>
        {kind === 'comment' ? (
          <label className="block text-sm font-medium">
            Post id (optional)
            <input
              name="media_id"
              placeholder="18000000000000001"
              className={`${inputCls} font-mono text-sm`}
            />
          </label>
        ) : null}
      </div>
      <label className="block text-sm font-medium">
        What they write
        <input
          name="text"
          required
          maxLength={1000}
          placeholder={kind === 'comment' ? 'Price?' : 'Hi, is this in stock?'}
          className={inputCls}
        />
      </label>
      <button type="submit" disabled={pending} className={secondary}>
        {pending ? 'Sending…' : kind === 'comment' ? 'Post the comment' : 'Send the DM'}
      </button>
    </form>
  );
}
