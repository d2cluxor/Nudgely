'use client';

import { useActionState, useMemo, useState } from 'react';
import { ArrowDown, ArrowUp, Monitor, Smartphone, Trash2 } from 'lucide-react';
import {
  EMAIL_BLOCK_TYPES,
  EMAIL_LIMITS,
  EMAIL_VARIABLES,
  renderEmail,
  validateEmailTemplate,
  type EmailBlock,
  type EmailBlockType,
  type EmailPurpose,
} from '@nudgely/core/email';
import type { FormState } from '@/app/actions';

type Action = (prev: FormState, form: FormData) => Promise<FormState>;
const inputCls =
  'mt-1 block min-h-11 w-full rounded-md border border-border-input bg-bg px-3 shadow-xs disabled:opacity-60';

function ErrorText({ state }: { state: FormState }) {
  return state.error ? (
    <p role="alert" className="rounded-md bg-danger-bg p-3 text-sm text-danger">
      {state.error}
    </p>
  ) : null;
}

function Submit({
  pending,
  children,
  testId,
}: {
  pending: boolean;
  children: React.ReactNode;
  testId?: string;
}) {
  return (
    <button
      type="submit"
      disabled={pending}
      data-testid={testId}
      className="min-h-11 rounded-md bg-primary px-4 font-semibold text-primary-fg hover:bg-primary-hover disabled:opacity-60"
    >
      {pending ? 'Please wait…' : children}
    </button>
  );
}

function Input({
  id,
  label,
  hint,
  ...rest
}: { id: string; label: string; hint?: string } & React.InputHTMLAttributes<HTMLInputElement>) {
  return (
    <div>
      <label htmlFor={id} className="block text-sm font-medium">
        {label}
      </label>
      <input
        id={id}
        name={id}
        className={inputCls}
        aria-describedby={hint ? `${id}-hint` : undefined}
        {...rest}
      />
      {hint ? (
        <p id={`${id}-hint`} className="mt-1 text-xs text-fg-muted">
          {hint}
        </p>
      ) : null}
    </div>
  );
}

/** Add a sending domain: domain, the sender's name and address. */
export function EmailDomainForm({ action, configured }: { action: Action; configured: boolean }) {
  const [state, formAction, pending] = useActionState(action, {});
  const v = state.values;
  const [domain, setDomain] = useState(v?.domain ?? '');
  const clean =
    domain
      .trim()
      .toLowerCase()
      .replace(/^https?:\/\//, '')
      .replace(/\/.*$/, '') || 'mail.yourbrand.in';
  return (
    <form action={formAction} className="space-y-3" aria-label="Add a sending domain">
      <Input
        id="domain"
        label="Domain you send from"
        required
        placeholder="mail.yourbrand.in"
        value={domain}
        onChange={(e) => setDomain(e.target.value)}
        hint="A subdomain like mail.yourbrand.in keeps your main domain’s reputation safe. Gmail or Yahoo addresses cannot be used."
        disabled={!configured}
      />
      <div className="grid gap-3 sm:grid-cols-2">
        <Input
          id="fromName"
          label="Sender name"
          required
          maxLength={60}
          placeholder="Chai Co"
          defaultValue={v?.fromName}
          disabled={!configured}
        />
        <div>
          <label htmlFor="fromLocal" className="block text-sm font-medium">
            Sender address
          </label>
          <div className="mt-1 flex items-center gap-1">
            <input
              id="fromLocal"
              name="fromLocal"
              required
              defaultValue={v?.fromLocal ?? 'hello'}
              disabled={!configured}
              className={`${inputCls} mt-0 w-32`}
            />
            <span className="truncate text-sm text-fg-muted">@{clean}</span>
          </div>
        </div>
      </div>
      <Input
        id="replyTo"
        label="Replies go to (optional)"
        type="email"
        placeholder="care@yourbrand.in"
        defaultValue={v?.replyTo}
        disabled={!configured}
        hint="Where customer replies land. Leave empty to receive them at the sender address."
      />
      <ErrorText state={state} />
      <Submit pending={pending} testId="add-email-domain">
        Add domain
      </Submit>
    </form>
  );
}

export function EmailSenderForm({
  action,
  initial,
  domain,
}: {
  action: Action;
  initial: { fromName: string; fromLocal: string; replyTo: string };
  domain: string;
}) {
  const [state, formAction, pending] = useActionState(action, {});
  const v = state.values;
  return (
    <form
      action={formAction}
      className="grid gap-3 sm:grid-cols-[1fr_1fr_1fr_auto] sm:items-end"
      aria-label="Sender details"
    >
      <Input
        id="fromName"
        label="Sender name"
        required
        maxLength={60}
        defaultValue={v?.fromName ?? initial.fromName}
      />
      <div>
        <label htmlFor="fromLocal" className="block text-sm font-medium">
          Sender address
        </label>
        <div className="mt-1 flex items-center gap-1">
          <input
            id="fromLocal"
            name="fromLocal"
            required
            defaultValue={v?.fromLocal ?? initial.fromLocal}
            className={`${inputCls} mt-0 w-28`}
          />
          <span className="truncate text-sm text-fg-muted">@{domain}</span>
        </div>
      </div>
      <Input
        id="replyTo"
        label="Replies go to"
        type="email"
        defaultValue={v?.replyTo ?? initial.replyTo}
      />
      <Submit pending={pending}>Save</Submit>
      <div className="sm:col-span-4">
        <ErrorText state={state} />
        {state.ok ? <p className="text-sm text-success">Saved.</p> : null}
      </div>
    </form>
  );
}

export function EmailFooterForm({
  action,
  initial,
}: {
  action: Action;
  initial: { address: string; privacyUrl: string };
}) {
  const [state, formAction, pending] = useActionState(action, {});
  const v = state.values;
  return (
    <form action={formAction} className="space-y-3" aria-label="Email footer">
      <div>
        <label htmlFor="address" className="block text-sm font-medium">
          Business address
        </label>
        <textarea
          id="address"
          name="address"
          rows={2}
          maxLength={300}
          defaultValue={v?.address ?? initial.address}
          placeholder="Chai Co Pvt Ltd, 12 MG Road, Bengaluru 560001"
          aria-describedby="address-hint"
          className={`${inputCls} py-2`}
        />
        <p id="address-hint" className="mt-1 text-xs text-fg-muted">
          Shown at the bottom of every email. Gmail and Yahoo expect it from bulk senders, and
          India’s e-commerce rules ask sellers to show it.
        </p>
      </div>
      <Input
        id="privacyUrl"
        label="Privacy notice link (optional)"
        type="url"
        placeholder="https://yourbrand.in/policies/privacy-policy"
        defaultValue={v?.privacyUrl ?? initial.privacyUrl}
      />
      <ErrorText state={state} />
      {state.ok ? <p className="text-sm text-success">Saved.</p> : null}
      <Submit pending={pending} testId="save-email-footer">
        Save footer
      </Submit>
    </form>
  );
}

const BLOCK_LABELS: Record<EmailBlockType, string> = {
  heading: 'Heading',
  text: 'Text',
  button: 'Button',
  image: 'Image',
  divider: 'Line',
  spacer: 'Space',
  products: 'Products',
};

function newBlock(type: EmailBlockType): EmailBlock {
  switch (type) {
    case 'heading':
      return { type, text: 'A short, clear headline' };
    case 'text':
      return { type, text: 'Hi {{first_name}}, ' };
    case 'button':
      return { type, text: 'Shop now', url: '{{shop_url}}' };
    case 'image':
      return { type, src: 'https://', alt: '' };
    case 'products':
      return { type, title: 'Picked for you', count: 3, button: 'Shop now' };
    default:
      return { type } as EmailBlock;
  }
}

export interface EmailEditorInitial {
  name: string;
  purpose: EmailPurpose;
  subject: string;
  preheader: string;
  blocks: EmailBlock[];
}

/** Block editor with a live preview (desktop and phone width) of exactly what will be sent. */
export function EmailEditor({
  action,
  initial,
  brand,
  footerAddress,
  canWrite,
}: {
  action: Action;
  initial: EmailEditorInitial;
  brand: { name: string; shopUrl: string | null; welcomeCode: string | null };
  footerAddress: string | null;
  canWrite: boolean;
}) {
  const [state, formAction, pending] = useActionState(action, {});
  const [name, setName] = useState(initial.name);
  const [purpose, setPurpose] = useState<EmailPurpose>(initial.purpose);
  const [subject, setSubject] = useState(initial.subject);
  const [preheader, setPreheader] = useState(initial.preheader);
  const [blocks, setBlocks] = useState<EmailBlock[]>(initial.blocks);
  const [width, setWidth] = useState<'desktop' | 'phone'>('desktop');

  const draft = { name, purpose, subject, preheader, blocks };
  const problems = validateEmailTemplate(draft);
  const preview = useMemo(
    () =>
      renderEmail(
        { purpose, subject, preheader, blocks },
        {
          first_name: 'Asha',
          shop_name: brand.name,
          shop_url: brand.shopUrl ?? 'https://example.com',
          welcome_code: brand.welcomeCode ?? 'WELCOME10',
          order_name: '#1042',
          order_total: '₹1,299',
          checkout_url: brand.shopUrl ?? 'https://example.com',
        },
        {
          brand: brand.name,
          address: footerAddress,
          unsubscribeUrl: purpose === 'marketing' ? '#unsubscribe' : null,
          privacyUrl: null,
        },
      ),
    [purpose, subject, preheader, blocks, brand, footerAddress],
  );

  const update = (i: number, patch: Partial<EmailBlock>) =>
    setBlocks((bs) => bs.map((b, j) => (j === i ? ({ ...b, ...patch } as EmailBlock) : b)));
  const move = (i: number, d: -1 | 1) =>
    setBlocks((bs) => {
      const j = i + d;
      if (j < 0 || j >= bs.length) return bs;
      const next = [...bs];
      [next[i], next[j]] = [next[j]!, next[i]!];
      return next;
    });

  return (
    <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
      <form action={formAction} className="space-y-4" aria-label="Email content">
        <input type="hidden" name="blocks" value={JSON.stringify(blocks)} />
        <div className="grid gap-3 sm:grid-cols-[2fr_1fr]">
          <Input
            id="name"
            label="Name (only you see this)"
            required
            maxLength={EMAIL_LIMITS.name}
            value={name}
            onChange={(e) => setName(e.target.value)}
            disabled={!canWrite}
          />
          <div>
            <label htmlFor="purpose" className="block text-sm font-medium">
              Kind
            </label>
            <select
              id="purpose"
              name="purpose"
              value={purpose}
              onChange={(e) =>
                setPurpose(e.target.value === 'transactional' ? 'transactional' : 'marketing')
              }
              disabled={!canWrite}
              className={inputCls}
            >
              <option value="marketing">Marketing (offers, news)</option>
              <option value="transactional">Order update</option>
            </select>
          </div>
        </div>
        <Input
          id="subject"
          label="Subject"
          required
          maxLength={EMAIL_LIMITS.subject}
          value={subject}
          onChange={(e) => setSubject(e.target.value)}
          disabled={!canWrite}
        />
        <Input
          id="preheader"
          label="Preview text"
          maxLength={EMAIL_LIMITS.preheader}
          value={preheader}
          onChange={(e) => setPreheader(e.target.value)}
          disabled={!canWrite}
          hint="The grey line inboxes show after the subject."
        />

        <fieldset className="space-y-3">
          <legend className="text-sm font-medium">Content</legend>
          {blocks.map((b, i) => (
            <div
              key={i}
              className="rounded-md border border-border bg-bg p-3"
              data-testid="email-block"
            >
              <div className="mb-2 flex items-center gap-1">
                <span className="text-xs font-semibold uppercase tracking-wide text-fg-muted">
                  {BLOCK_LABELS[b.type]}
                </span>
                <span className="flex-1" />
                {canWrite ? (
                  <>
                    <button
                      type="button"
                      aria-label="Move up"
                      onClick={() => move(i, -1)}
                      className="grid size-8 place-items-center rounded hover:bg-surface-2"
                    >
                      <ArrowUp aria-hidden className="size-4" />
                    </button>
                    <button
                      type="button"
                      aria-label="Move down"
                      onClick={() => move(i, 1)}
                      className="grid size-8 place-items-center rounded hover:bg-surface-2"
                    >
                      <ArrowDown aria-hidden className="size-4" />
                    </button>
                    <button
                      type="button"
                      aria-label="Remove"
                      onClick={() => setBlocks((bs) => bs.filter((_, j) => j !== i))}
                      className="grid size-8 place-items-center rounded text-danger hover:bg-danger-bg"
                    >
                      <Trash2 aria-hidden className="size-4" />
                    </button>
                  </>
                ) : null}
              </div>
              {b.type === 'heading' ? (
                <input
                  aria-label="Heading text"
                  value={b.text}
                  onChange={(e) => update(i, { text: e.target.value })}
                  disabled={!canWrite}
                  className={`${inputCls} mt-0 font-semibold`}
                />
              ) : b.type === 'text' ? (
                <textarea
                  aria-label="Text"
                  rows={4}
                  value={b.text}
                  onChange={(e) => update(i, { text: e.target.value })}
                  disabled={!canWrite}
                  className={`${inputCls} mt-0 py-2`}
                />
              ) : b.type === 'button' ? (
                <div className="grid gap-2 sm:grid-cols-2">
                  <input
                    aria-label="Button label"
                    value={b.text}
                    onChange={(e) => update(i, { text: e.target.value })}
                    disabled={!canWrite}
                    className={`${inputCls} mt-0`}
                  />
                  <input
                    aria-label="Button link"
                    value={b.url}
                    onChange={(e) => update(i, { url: e.target.value })}
                    disabled={!canWrite}
                    className={`${inputCls} mt-0`}
                  />
                </div>
              ) : b.type === 'image' ? (
                <div className="grid gap-2 sm:grid-cols-3">
                  <input
                    aria-label="Image address (https)"
                    placeholder="https://…/banner.jpg"
                    value={b.src}
                    onChange={(e) => update(i, { src: e.target.value })}
                    disabled={!canWrite}
                    className={`${inputCls} mt-0`}
                  />
                  <input
                    aria-label="Image description"
                    placeholder="Describe the image"
                    value={b.alt}
                    onChange={(e) => update(i, { alt: e.target.value })}
                    disabled={!canWrite}
                    className={`${inputCls} mt-0`}
                  />
                  <input
                    aria-label="Image link (optional)"
                    placeholder="Link (optional)"
                    value={b.href ?? ''}
                    onChange={(e) => update(i, { href: e.target.value || undefined })}
                    disabled={!canWrite}
                    className={`${inputCls} mt-0`}
                  />
                </div>
              ) : b.type === 'products' ? (
                <div className="grid gap-2 sm:grid-cols-3">
                  <input
                    aria-label="Products title"
                    placeholder="Picked for you"
                    value={b.title}
                    onChange={(e) => update(i, { title: e.target.value })}
                    disabled={!canWrite}
                    className={`${inputCls} mt-0`}
                  />
                  <select
                    aria-label="How many products"
                    value={b.count}
                    onChange={(e) => update(i, { count: Number(e.target.value) })}
                    disabled={!canWrite}
                    className={`${inputCls} mt-0`}
                  >
                    {[1, 2, 3, 4, 5, 6].map((n) => (
                      <option key={n} value={n}>
                        {n} {n === 1 ? 'product' : 'products'}
                      </option>
                    ))}
                  </select>
                  <input
                    aria-label="Link text on each product"
                    placeholder="Shop now"
                    value={b.button}
                    onChange={(e) => update(i, { button: e.target.value })}
                    disabled={!canWrite}
                    className={`${inputCls} mt-0`}
                  />
                  <p className="text-xs text-muted sm:col-span-3">
                    Each person sees products picked for them: often bought with what they bought,
                    what they looked at, or bestsellers. Out-of-stock and already bought products
                    are left out.
                  </p>
                </div>
              ) : null}
            </div>
          ))}
          {canWrite && blocks.length < EMAIL_LIMITS.blocks ? (
            <div className="flex flex-wrap gap-2" role="group" aria-label="Add a block">
              {EMAIL_BLOCK_TYPES.map((t) => (
                <button
                  key={t}
                  type="button"
                  onClick={() => setBlocks((bs) => [...bs, newBlock(t)])}
                  className="min-h-9 rounded-md border border-border px-3 text-sm hover:bg-surface-2"
                >
                  + {BLOCK_LABELS[t]}
                </button>
              ))}
            </div>
          ) : null}
        </fieldset>

        <details className="rounded-md bg-surface-2 p-3 text-sm">
          <summary className="cursor-pointer font-medium">Personal details you can add</summary>
          <ul className="mt-2 space-y-1">
            {Object.entries(EMAIL_VARIABLES).map(([k, label]) => (
              <li key={k}>
                <code className="rounded bg-bg px-1">{`{{${k}}}`}</code>{' '}
                <span className="text-fg-muted">{label}</span>
              </li>
            ))}
          </ul>
        </details>

        {problems.length ? (
          <ul className="space-y-1 rounded-md bg-warning-bg p-3 text-sm text-warning">
            {problems.map((p) => (
              <li key={p}>{p}</li>
            ))}
          </ul>
        ) : null}
        <ErrorText state={state} />
        {state.ok ? <p className="text-sm text-success">Saved.</p> : null}
        {canWrite ? (
          <Submit pending={pending} testId="save-email">
            Save email
          </Submit>
        ) : null}
      </form>

      <section aria-label="Preview" className="lg:sticky lg:top-4 lg:self-start">
        <div className="mb-2 flex items-center gap-2">
          <h2 className="font-semibold">Preview</h2>
          <span className="flex-1" />
          {(
            [
              ['desktop', Monitor, 'Desktop'],
              ['phone', Smartphone, 'Phone'],
            ] as const
          ).map(([w, Icon, label]) => (
            <button
              key={w}
              type="button"
              aria-pressed={width === w}
              onClick={() => setWidth(w)}
              className="inline-flex min-h-9 items-center gap-1 rounded-md px-2 text-sm aria-pressed:bg-surface-2 aria-pressed:font-semibold"
            >
              <Icon aria-hidden className="size-4" /> {label}
            </button>
          ))}
        </div>
        <div className="rounded-lg border border-border bg-surface-2 p-3">
          <div className="mb-2 rounded-md bg-bg p-3 text-sm">
            <p className="font-semibold" data-testid="email-preview-subject">
              {preview.subject || 'No subject'}
            </p>
            <p className="truncate text-fg-muted">{preview.preheader}</p>
          </div>
          <iframe
            title="Email preview"
            sandbox=""
            srcDoc={preview.html}
            className="mx-auto block h-[36rem] rounded-md border border-border bg-white transition-[width]"
            style={{ width: width === 'phone' ? 375 : '100%' }}
          />
        </div>
        <p className="mt-2 text-xs text-fg-muted">
          Sample details shown (Asha, order #1042). Links are swapped for tracked short links when
          sent.
        </p>
      </section>
    </div>
  );
}

export function TestEmailForm({ action, defaultTo }: { action: Action; defaultTo: string }) {
  const [state, formAction, pending] = useActionState(action, {});
  return (
    <form action={formAction} className="flex flex-wrap items-end gap-2" aria-label="Send a test">
      <div className="min-w-56 flex-1">
        <label htmlFor="to" className="block text-sm font-medium">
          Send a test to
        </label>
        <input
          id="to"
          name="to"
          type="email"
          required
          defaultValue={state.values?.to ?? defaultTo}
          className={inputCls}
        />
      </div>
      <button
        type="submit"
        disabled={pending}
        data-testid="send-test-email"
        className="min-h-11 rounded-md border border-border px-4 font-medium hover:bg-surface-2 disabled:opacity-60"
      >
        {pending ? 'Sending…' : 'Send test'}
      </button>
      <div className="basis-full">
        <ErrorText state={state} />
        {state.ok && state.values?.note ? (
          <p className="text-sm text-success" data-testid="test-email-result">
            {state.values.note}
          </p>
        ) : null}
      </div>
    </form>
  );
}
