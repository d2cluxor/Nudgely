'use client';

import { useActionState, useMemo, useState } from 'react';
import { ExternalLink, Reply } from 'lucide-react';
import {
  RCS_IMAGE_HEIGHTS,
  RCS_LIMITS,
  sampleRcsCard,
  type RcsCard,
  type RcsImageHeight,
} from '@nudgely/core/rcs';
import { SMS_TOKENS } from '@nudgely/core/sms';
import type { FormState } from '@/app/actions';

type Action = (prev: FormState, form: FormData) => Promise<FormState>;
const inputCls =
  'mt-1 block min-h-11 w-full rounded-md border border-border-input bg-bg px-3 shadow-xs disabled:opacity-60';

function Feedback({ state, okText }: { state: FormState; okText?: string }) {
  if (state.error)
    return (
      <p role="alert" className="rounded-md bg-danger-bg p-3 text-sm text-danger">
        {state.error}
      </p>
    );
  return state.ok && okText ? (
    <p role="status" className="text-sm text-success">
      {okText}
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

/** Agent id, display name, the service-account key file and the webhook client token. */
export function RcsAgentForm({ action }: { action: Action }) {
  const [state, formAction, pending] = useActionState(action, {});
  return (
    <form action={formAction} className="space-y-3">
      <div className="grid gap-3 sm:grid-cols-2">
        <div>
          <label htmlFor="rcs-agent" className="block text-sm font-medium">
            Agent id
          </label>
          <input
            id="rcs-agent"
            name="agentId"
            required
            placeholder="rose_co_agent@rbm.goog"
            className={inputCls}
          />
          <p className="mt-1 text-xs text-fg-muted">From your RCS partner or the RBM console.</p>
        </div>
        <div>
          <label htmlFor="rcs-name" className="block text-sm font-medium">
            Name customers see
          </label>
          <input
            id="rcs-name"
            name="name"
            maxLength={80}
            placeholder="Rose & Co"
            className={inputCls}
          />
        </div>
        <div className="sm:col-span-2">
          <label htmlFor="rcs-key" className="block text-sm font-medium">
            Service-account key file (JSON)
          </label>
          <textarea
            id="rcs-key"
            name="keyFile"
            required
            rows={4}
            spellCheck={false}
            placeholder='{"type": "service_account", "client_email": "…", "private_key": "…"}'
            className={`${inputCls} py-2 font-mono text-xs`}
          />
          <p className="mt-1 text-xs text-fg-muted">
            Stored encrypted. We get a Google token with it before saving.
          </p>
        </div>
        <div>
          <label htmlFor="rcs-token" className="block text-sm font-medium">
            Webhook client token
          </label>
          <input
            id="rcs-token"
            name="clientToken"
            type="password"
            autoComplete="off"
            required
            minLength={8}
            className={inputCls}
          />
          <p className="mt-1 text-xs text-fg-muted">
            The token set on the agent&apos;s webhook. We check every event with it.
          </p>
        </div>
      </div>
      <Feedback state={state} />
      <Submit pending={pending} testId="rcs-connect">
        Connect agent
      </Submit>
    </form>
  );
}

const HEIGHT_PX: Record<RcsImageHeight, string> = { SHORT: 'h-20', MEDIUM: 'h-28', TALL: 'h-44' };

/** How the card looks in the customer's messages app (sample values filled in). */
export function RcsCardPreview({ card, agentName }: { card: RcsCard; agentName: string }) {
  return (
    <div className="max-w-xs" data-testid="rcs-preview">
      <p className="mb-1 flex items-center gap-1 text-xs font-medium text-fg-muted">
        <span className="grid size-5 place-items-center rounded-full bg-primary text-[10px] font-bold text-primary-fg">
          {agentName.slice(0, 1).toUpperCase()}
        </span>
        {agentName} · verified business
      </p>
      <div className="overflow-hidden rounded-2xl border border-border bg-bg shadow-sm">
        {card.imageUrl ? (
          // Preview only: the brand's own picture link.
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={card.imageUrl}
            alt=""
            className={`w-full bg-surface-2 object-cover ${HEIGHT_PX[card.imageHeight ?? 'MEDIUM']}`}
          />
        ) : null}
        <div className="space-y-1 p-3">
          <p className="font-semibold leading-snug">{card.title || 'Card title'}</p>
          {card.description ? (
            <p className="whitespace-pre-wrap text-sm text-fg-muted">{card.description}</p>
          ) : null}
        </div>
        {card.buttons.length ? (
          <div className="divide-y divide-border border-t border-border">
            {card.buttons.map((b, i) => (
              <p
                key={i}
                className="flex min-h-10 items-center justify-center gap-1.5 text-sm font-medium text-primary"
              >
                {b.kind === 'url' ? (
                  <ExternalLink aria-hidden className="size-3.5" />
                ) : (
                  <Reply aria-hidden className="size-3.5" />
                )}
                {b.text}
              </p>
            ))}
          </div>
        ) : null}
      </div>
    </div>
  );
}

type ButtonRow = { kind: 'url' | 'reply'; text: string; url: string };
const LINK_TOKENS = Object.entries(SMS_TOKENS).filter(([, t]) => t.dlt === '{#url#}');

export function RcsCardForm({
  action,
  initial,
  waitSeconds,
  brand,
  agentName,
}: {
  action: Action;
  initial: RcsCard | null;
  waitSeconds: number;
  brand: string;
  agentName: string;
}) {
  const [state, formAction, pending] = useActionState(action, {});
  const [title, setTitle] = useState(initial?.title ?? '');
  const [description, setDescription] = useState(initial?.description ?? '');
  const [imageUrl, setImageUrl] = useState(initial?.imageUrl ?? '');
  const [imageHeight, setImageHeight] = useState<RcsImageHeight>(initial?.imageHeight ?? 'MEDIUM');
  const [waitMinutes, setWaitMinutes] = useState(String(Math.round(waitSeconds / 60)));
  const [rows, setRows] = useState<ButtonRow[]>(() =>
    [0, 1, 2, 3].map((i) => {
      const b = initial?.buttons[i];
      return {
        kind: b?.kind ?? 'url',
        text: b?.text ?? '',
        url: b && b.kind === 'url' ? b.url : '',
      };
    }),
  );
  const preview = useMemo(
    () =>
      sampleRcsCard(
        {
          title,
          description,
          ...(/^https:\/\//.test(imageUrl) ? { imageUrl, imageHeight } : {}),
          buttons: rows
            .filter((r) => r.text.trim())
            .map((r) =>
              r.kind === 'url'
                ? { kind: 'url' as const, text: r.text, url: r.url || 'https://example.com' }
                : { kind: 'reply' as const, text: r.text },
            ),
        },
        brand,
      ),
    [title, description, imageUrl, imageHeight, rows, brand],
  );
  const setRow = (i: number, patch: Partial<ButtonRow>) =>
    setRows((rs) => rs.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  return (
    <form action={formAction} className="grid gap-4 lg:grid-cols-[1fr_auto]">
      <div className="space-y-3">
        <div>
          <label htmlFor="rcs-title" className="block text-sm font-medium">
            Title
          </label>
          <input
            id="rcs-title"
            name="title"
            required
            maxLength={RCS_LIMITS.title}
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="Your order {{order_name}} is on its way"
            className={inputCls}
          />
        </div>
        <div>
          <label htmlFor="rcs-desc" className="block text-sm font-medium">
            Text
          </label>
          <textarea
            id="rcs-desc"
            name="description"
            rows={3}
            maxLength={RCS_LIMITS.description}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="Hi {{first_name}}, it reaches you in 2–3 days."
            className={`${inputCls} py-2`}
          />
          <p className="mt-1 text-xs text-fg-muted">
            Same fields as the SMS: {'{{first_name}}'}, {'{{order_name}}'}, {'{{brand_name}}'}…
          </p>
        </div>
        <div className="grid gap-3 sm:grid-cols-[1fr_auto]">
          <div>
            <label htmlFor="rcs-img" className="block text-sm font-medium">
              Picture link (optional)
            </label>
            <input
              id="rcs-img"
              name="imageUrl"
              type="url"
              value={imageUrl}
              onChange={(e) => setImageUrl(e.target.value)}
              placeholder="https://cdn.yourstore.com/banner.jpg"
              className={inputCls}
            />
          </div>
          <div>
            <label htmlFor="rcs-h" className="block text-sm font-medium">
              Picture size
            </label>
            <select
              id="rcs-h"
              name="imageHeight"
              value={imageHeight}
              onChange={(e) => setImageHeight(e.target.value as RcsImageHeight)}
              className={inputCls}
            >
              {RCS_IMAGE_HEIGHTS.map((h) => (
                <option key={h} value={h}>
                  {h === 'SHORT' ? 'Short' : h === 'MEDIUM' ? 'Medium' : 'Tall'}
                </option>
              ))}
            </select>
          </div>
        </div>
        <fieldset>
          <legend className="text-sm font-medium">Buttons (up to 4)</legend>
          <div className="mt-1 space-y-2">
            {rows.map((r, i) => (
              <div key={i} className="grid gap-2 sm:grid-cols-[8rem_1fr_1fr]">
                <select
                  name={`button${i}Kind`}
                  aria-label={`Button ${i + 1} type`}
                  value={r.kind}
                  onChange={(e) => setRow(i, { kind: e.target.value as ButtonRow['kind'] })}
                  className={inputCls}
                >
                  <option value="url">Open link</option>
                  <option value="reply">Reply</option>
                </select>
                <input
                  name={`button${i}Text`}
                  aria-label={`Button ${i + 1} text`}
                  maxLength={RCS_LIMITS.buttonText}
                  value={r.text}
                  onChange={(e) => setRow(i, { text: e.target.value })}
                  placeholder={i === 0 ? 'Track order' : 'Button text'}
                  className={inputCls}
                />
                {r.kind === 'url' ? (
                  <input
                    name={`button${i}Url`}
                    aria-label={`Button ${i + 1} link`}
                    list="rcs-link-fields"
                    value={r.url}
                    onChange={(e) => setRow(i, { url: e.target.value })}
                    placeholder="{{tracking_url}} or https://…"
                    className={inputCls}
                  />
                ) : (
                  <p className="self-center text-xs text-fg-muted">
                    Taps are counted as clicks on the card.
                  </p>
                )}
              </div>
            ))}
          </div>
          <datalist id="rcs-link-fields">
            {LINK_TOKENS.map(([k, t]) => (
              <option key={k} value={`{{${k}}}`}>
                {t.label}
              </option>
            ))}
          </datalist>
        </fieldset>
        <div className="max-w-xs">
          <label htmlFor="rcs-wait" className="block text-sm font-medium">
            Wait for the card, then send the SMS (minutes)
          </label>
          <input
            id="rcs-wait"
            name="waitMinutes"
            type="number"
            min={RCS_LIMITS.waitSeconds.min / 60}
            max={RCS_LIMITS.waitSeconds.max / 60}
            value={waitMinutes}
            onChange={(e) => setWaitMinutes(e.target.value)}
            className={inputCls}
          />
        </div>
        <Feedback
          state={state}
          okText="Card saved. Phones with RCS get the card; others get the SMS."
        />
        <Submit pending={pending} testId="rcs-card-save">
          {initial ? 'Save card' : 'Add RCS card'}
        </Submit>
      </div>
      <div>
        <p className="mb-2 text-sm font-semibold">How the card looks</p>
        <RcsCardPreview card={preview} agentName={agentName} />
      </div>
    </form>
  );
}

export function RcsTestForm({ action }: { action: Action }) {
  const [state, formAction, pending] = useActionState(action, {});
  return (
    <form action={formAction} className="flex flex-wrap items-end gap-2">
      <div className="min-w-48 flex-1">
        <label className="block text-sm font-medium">
          Send a test card to
          <input
            name="phone"
            inputMode="tel"
            required
            placeholder="98765 43210"
            className={inputCls}
          />
        </label>
      </div>
      <Submit pending={pending} testId="rcs-test-send">
        Send test card
      </Submit>
      <div className="basis-full">
        <Feedback state={state} okText="Queued. No SMS follows a test card." />
      </div>
    </form>
  );
}
