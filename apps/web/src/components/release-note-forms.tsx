'use client';

import { useRouter } from 'next/navigation';
import { useActionState, useEffect, useRef, useState, useTransition } from 'react';
import { RELEASE_CATEGORIES, RELEASE_CATEGORY_LABELS, RELEASE_PLAN_CODES } from '@nudgely/core';
import type { FormState } from '@/app/actions';
import { CategoryBadge, ReleaseMarkdown } from './release-markdown';
import { Alerts, areaCls, btnPrimary, inputCls, stateKey } from './security-forms';

// Forms for release notes (E9): the console editor and publish box, and the brand-side bits.

type Action = (prev: FormState, form: FormData) => Promise<FormState>;

const btnSecondary =
  'inline-flex min-h-10 items-center rounded-md border border-border-input px-3 text-sm font-medium hover:bg-surface-2 disabled:opacity-60';

const PLAN_LABELS: Record<(typeof RELEASE_PLAN_CODES)[number], string> = {
  trial: 'Free trial',
  starter: 'Starter',
  growth: 'Growth',
  scale: 'Scale',
  enterprise: 'Enterprise',
};

export interface ReleaseNoteDefaults {
  title: string;
  noteDate: string;
  category: string;
  summary: string;
  body: string;
  docsUrl: string;
  audience: string;
  audiencePlans: string[];
  isPublic: boolean;
}

export function ReleaseNoteForm({
  action,
  defaults,
  isNew,
  readOnly = false,
}: {
  action: Action;
  defaults: ReleaseNoteDefaults;
  isNew: boolean;
  readOnly?: boolean;
}) {
  const [state, formAction, pending] = useActionState(action, {});
  const e = state.error ? state.values : undefined;
  const [title, setTitle] = useState(e?.title ?? defaults.title);
  const [summary, setSummary] = useState(e?.summary ?? defaults.summary);
  const [body, setBody] = useState(e?.body ?? defaults.body);
  const [category, setCategory] = useState(e?.category ?? defaults.category);
  const [audience, setAudience] = useState(e?.audience ?? defaults.audience);
  const [preview, setPreview] = useState(false);
  const plans = e ? (e.audiencePlans ?? '').split(',').filter(Boolean) : defaults.audiencePlans;
  const isPublic = e ? e.isPublic === 'on' : defaults.isPublic;

  return (
    <form
      key={stateKey(state)}
      action={formAction}
      className="space-y-4"
      data-testid="release-note-form"
    >
      <Alerts state={state} ok="Saved. Brands see the change if the note is published." />
      <fieldset disabled={readOnly || pending} className="space-y-4">
        <label className="block text-sm font-medium">
          Title
          <input
            name="title"
            required
            minLength={3}
            maxLength={140}
            value={title}
            onChange={(ev) => setTitle(ev.target.value)}
            placeholder="For example: Send videos and stickers from the inbox"
            className={inputCls}
          />
        </label>
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="block text-sm font-medium">
            Category
            <select
              name="category"
              required
              value={category}
              onChange={(ev) => setCategory(ev.target.value)}
              className={inputCls}
            >
              <option value="" disabled>
                Choose…
              </option>
              {RELEASE_CATEGORIES.map((c) => (
                <option key={c} value={c}>
                  {RELEASE_CATEGORY_LABELS[c]}
                </option>
              ))}
            </select>
          </label>
          <label className="block text-sm font-medium">
            Date shown
            <input
              name="noteDate"
              type="date"
              defaultValue={e?.noteDate ?? defaults.noteDate}
              className={inputCls}
            />
          </label>
        </div>
        <label className="block text-sm font-medium">
          Summary{' '}
          <span className="font-normal text-fg-muted">(one or two lines; also the email text)</span>
          <textarea
            name="summary"
            required
            minLength={3}
            maxLength={300}
            rows={2}
            value={summary}
            onChange={(ev) => setSummary(ev.target.value)}
            className={areaCls}
          />
        </label>
        <div>
          <div className="flex items-center justify-between">
            <span className="text-sm font-medium">
              Details <span className="font-normal text-fg-muted">(optional)</span>
            </span>
            <button
              type="button"
              className="text-sm font-medium text-primary"
              onClick={() => setPreview((p) => !p)}
            >
              {preview ? 'Edit' : 'Preview'}
            </button>
          </div>
          {preview ? (
            <div
              className="mt-1 rounded-md border border-border bg-bg p-4"
              data-testid="release-preview"
            >
              <CategoryBadge
                category={(category || 'new') as (typeof RELEASE_CATEGORIES)[number]}
              />
              <p className="mt-2 text-h4 font-semibold">{title || 'Title'}</p>
              <p className="mt-1 text-sm text-fg-muted">{summary}</p>
              <ReleaseMarkdown body={body} className="mt-3" />
            </div>
          ) : null}
          <textarea
            name="body"
            maxLength={20000}
            rows={10}
            value={body}
            onChange={(ev) => setBody(ev.target.value)}
            hidden={preview}
            className={`${areaCls} font-mono`}
          />
          <p className="mt-1 text-xs text-fg-muted">
            Simple formatting: # Heading, - list item, 1. numbered item, **bold**, `code`, [link
            text](https://…). HTML is shown as plain text.
          </p>
        </div>
        <label className="block text-sm font-medium">
          Docs link <span className="font-normal text-fg-muted">(optional)</span>
          <input
            name="docsUrl"
            type="url"
            maxLength={500}
            placeholder="https://docs…"
            defaultValue={e?.docsUrl ?? defaults.docsUrl}
            className={inputCls}
          />
        </label>
        <fieldset className="space-y-2">
          <legend className="text-sm font-medium">Who sees it</legend>
          <label className="flex items-center gap-2 text-sm">
            <input
              type="radio"
              name="audience"
              value="all"
              checked={audience !== 'plans'}
              onChange={() => setAudience('all')}
            />
            All brands
          </label>
          <label className="flex items-center gap-2 text-sm">
            <input
              type="radio"
              name="audience"
              value="plans"
              checked={audience === 'plans'}
              onChange={() => setAudience('plans')}
            />
            Only brands on these plans
          </label>
          {audience === 'plans' ? (
            <div className="ml-6 flex flex-wrap gap-x-4 gap-y-1">
              {RELEASE_PLAN_CODES.map((p) => (
                <label key={p} className="flex items-center gap-1.5 text-sm">
                  <input
                    type="checkbox"
                    name="audiencePlans"
                    value={p}
                    defaultChecked={plans.includes(p)}
                  />
                  {PLAN_LABELS[p]}
                </label>
              ))}
            </div>
          ) : (
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" name="isPublic" defaultChecked={isPublic} />
              Also show on the public changelog page (no sign-in)
            </label>
          )}
        </fieldset>
        {readOnly ? null : (
          <button type="submit" className={btnPrimary}>
            {pending ? 'Saving…' : isNew ? 'Save draft' : 'Save changes'}
          </button>
        )}
      </fieldset>
    </form>
  );
}

export function PublishForm({
  action,
  status,
  defaults,
}: {
  action: Action;
  status: string;
  defaults: { email: boolean; push: boolean; publishAt: string };
}) {
  const [state, formAction, pending] = useActionState(action, {});
  const [when, setWhen] = useState(defaults.publishAt ? 'later' : 'now');
  return (
    <form
      key={stateKey(state)}
      action={formAction}
      className="space-y-3"
      data-testid="publish-form"
    >
      <Alerts state={state} ok="Done." />
      <fieldset className="space-y-1.5">
        <legend className="text-sm font-medium">When</legend>
        <label className="flex items-center gap-2 text-sm">
          <input
            type="radio"
            name="when"
            value="now"
            checked={when === 'now'}
            onChange={() => setWhen('now')}
          />
          Now
        </label>
        <label className="flex items-center gap-2 text-sm">
          <input
            type="radio"
            name="when"
            value="later"
            checked={when === 'later'}
            onChange={() => setWhen('later')}
          />
          At a set time (India time)
        </label>
        {when === 'later' ? (
          <input
            name="publishAt"
            type="datetime-local"
            required
            defaultValue={defaults.publishAt}
            className={inputCls}
          />
        ) : null}
      </fieldset>
      <fieldset className="space-y-1.5">
        <legend className="text-sm font-medium">Tell brands</legend>
        <p className="text-sm text-fg-muted">
          Always: in &ldquo;What&rsquo;s new&rdquo; with an unread dot.
        </p>
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" name="email" defaultChecked={defaults.email} />
          Also email brand owners and admins (one email each; people who turned these off are
          skipped)
        </label>
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" name="push" defaultChecked={defaults.push} />
          Also send a push to owners and admins who turned on notifications
        </label>
      </fieldset>
      <button type="submit" disabled={pending} className={btnPrimary}>
        {pending
          ? 'Working…'
          : status === 'published'
            ? 'Update notice settings'
            : when === 'later'
              ? 'Schedule'
              : 'Publish'}
      </button>
    </form>
  );
}

/** One button that runs an action, with a confirm question. */
export function ConfirmButton({
  action,
  label,
  confirm,
}: {
  action: () => Promise<FormState>;
  label: string;
  confirm: string;
}) {
  const [state, setState] = useState<FormState>({});
  const [pending, start] = useTransition();
  return (
    <div className="space-y-2">
      {state.error ? (
        <p role="alert" className="text-sm text-danger">
          {state.error}
        </p>
      ) : null}
      <button
        type="button"
        disabled={pending}
        className={btnSecondary}
        onClick={() => {
          if (window.confirm(confirm)) start(async () => setState(await action()));
        }}
      >
        {pending ? 'Working…' : label}
      </button>
    </div>
  );
}

/** Marks the notes shown on the What's new page as read, once, after it opens. */
export function MarkSeen({
  ids,
  action,
}: {
  ids: string[];
  action: (ids: string[]) => Promise<void>;
}) {
  const router = useRouter();
  const done = useRef(false);
  useEffect(() => {
    if (done.current || !ids.length) return;
    done.current = true;
    void action(ids).then(() => router.refresh());
  }, [ids, action, router]);
  return null;
}

/** "Got it" on an action-needed banner. */
export function DismissButton({ action }: { action: () => Promise<void> }) {
  const [pending, start] = useTransition();
  return (
    <button
      type="button"
      disabled={pending}
      onClick={() => start(action)}
      className="min-h-9 shrink-0 rounded-md px-3 text-sm font-medium underline-offset-2 hover:underline disabled:opacity-60"
    >
      {pending ? 'Hiding…' : 'Got it'}
    </button>
  );
}

export function EmailToggle({
  on,
  action,
}: {
  on: boolean;
  action: (on: boolean) => Promise<void>;
}) {
  const [pending, start] = useTransition();
  return (
    <label className="flex items-center gap-2 text-sm">
      <input
        type="checkbox"
        checked={on}
        disabled={pending}
        onChange={(ev) => start(() => action(ev.target.checked))}
      />
      Email me about product updates (owners and admins only)
    </label>
  );
}

export function UnsubscribeForm({ action }: { action: () => Promise<FormState> }) {
  const [state, formAction, pending] = useActionState(action, {});
  if (state.ok)
    return (
      <p role="status" className="rounded-md border border-success bg-success-bg p-3">
        Done. You will not get product update emails any more. You can turn them back on in Nudgely,
        on the &ldquo;What&rsquo;s new&rdquo; page.
      </p>
    );
  return (
    <form action={formAction} className="space-y-3">
      <Alerts state={state} />
      <button type="submit" disabled={pending} className={btnPrimary}>
        {pending ? 'Working…' : 'Turn off product update emails'}
      </button>
    </form>
  );
}
