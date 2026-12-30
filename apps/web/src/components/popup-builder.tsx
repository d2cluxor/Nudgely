'use client';

import { useActionState, useMemo, useState } from 'react';
import {
  POPUP_LIMITS,
  POPUP_VARIANT_KEYS,
  QUIZ_LIMITS,
  contrast,
  validatePopup,
  validateQuiz,
  type PopupDefinition,
  type PopupVariant,
  type QuizDefinition,
  type QuizQuestion,
} from '@nudgely/core';
import type { BuilderState } from '@/app/popup-actions';
import { CopyField } from '@/components/channel-forms';

type Action = (prev: BuilderState, form: FormData) => Promise<BuilderState>;

const input = 'mt-1 block min-h-10 w-full rounded-md border border-border-input bg-bg px-3 text-sm';
const area = 'mt-1 block w-full rounded-md border border-border-input bg-bg px-3 py-2 text-sm';
const label = 'block text-sm font-medium';
const btn =
  'min-h-10 rounded-md bg-primary px-4 text-sm font-medium text-primary-fg disabled:opacity-60';
const btn2 = 'min-h-10 rounded-md border border-border px-4 text-sm';
const card = 'space-y-3 rounded-lg border border-border bg-surface p-4';

function Notice({ state, saved = 'Saved.' }: { state: BuilderState; saved?: string }) {
  if (state.error)
    return (
      <div role="alert" className="text-sm text-danger">
        <p>{state.error}</p>
        {state.problems?.length ? (
          <ul className="list-disc pl-5">
            {state.problems.map((p) => (
              <li key={p}>{p}</li>
            ))}
          </ul>
        ) : null}
      </div>
    );
  if (state.ok)
    return (
      <p role="status" className="text-sm text-success">
        {saved}
      </p>
    );
  return null;
}

function Problems({ problems }: { problems: string[] }) {
  if (!problems.length) return <p className="text-sm text-success">Ready to go live.</p>;
  return (
    <div className="rounded-md border border-warning bg-warning-bg p-3 text-sm" role="status">
      <p className="font-medium">Fix these before going live:</p>
      <ul className="mt-1 list-disc pl-5">
        {problems.map((p) => (
          <li key={p}>{p}</li>
        ))}
      </ul>
    </div>
  );
}

/* ---------------------------------------------------------------- site settings */

export function PopupSiteForm({
  action,
  initial,
  snippet,
  numbers,
  templates,
  canEdit,
}: {
  action: Action;
  initial: {
    enabled: boolean;
    channelAccountId: string | null;
    doiTemplateId: string | null;
    token: string;
  };
  snippet: string | null;
  numbers: Array<{ id: string; name: string; phone: string | null }>;
  templates: Array<{ id: string; name: string; category: string }>;
  canEdit: boolean;
}) {
  const [state, formAction, pending] = useActionState(action, {});
  return (
    <form action={formAction} className={card}>
      <label className="flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          name="enabled"
          defaultChecked={initial.enabled}
          disabled={!canEdit}
        />
        Show live pop-ups on my website
      </label>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className={label}>
          WhatsApp number for confirmations
          <select
            name="channelAccountId"
            defaultValue={initial.channelAccountId ?? ''}
            className={input}
            disabled={!canEdit}
          >
            <option value="">The first connected number</option>
            {numbers.map((n) => (
              <option key={n.id} value={n.id}>
                {n.name} {n.phone ? `(${n.phone})` : ''}
              </option>
            ))}
          </select>
        </label>
        <label className={label}>
          Double opt-in (optional)
          <select
            name="doiTemplateId"
            defaultValue={initial.doiTemplateId ?? ''}
            className={input}
            disabled={!canEdit}
          >
            <option value="">Off: subscribe as soon as the box is ticked</option>
            {templates.map((t) => (
              <option key={t.id} value={t.id}>
                Ask to confirm with “{t.name}”
              </option>
            ))}
          </select>
          <span className="mt-1 block text-xs font-normal text-fg-muted">
            An approved template with a quick-reply button such as “Yes, subscribe”. WhatsApp offers
            start only after they tap it.
          </span>
        </label>
      </div>
      {snippet ? (
        <div className="space-y-2">
          <CopyField label="Pop-up key (for the Shopify app embed)" value={initial.token} />
          <CopyField label="Or paste this into your theme, just before </body>" value={snippet} />
          <p className="text-xs text-fg-muted">
            Shopify: Online Store → Themes → Customize → App embeds → turn on “Nudgely pop-ups” and
            paste the key. If your site sets a Content-Security-Policy, allow this address in
            script-src and connect-src.
          </p>
        </div>
      ) : (
        <p className="text-sm text-warning">Set INGRESS_PUBLIC_URL to get the website snippet.</p>
      )}
      {canEdit ? (
        <div className="flex items-center gap-3">
          <button className={btn} disabled={pending}>
            Save
          </button>
          <Notice state={state} />
        </div>
      ) : null}
    </form>
  );
}

/* ---------------------------------------------------------------- live preview */

function PopupPreview({
  def,
  variant,
  brand,
  mobile,
}: {
  def: PopupDefinition;
  variant: PopupVariant;
  brand: string;
  mobile: boolean;
}) {
  const d = variant.design;
  const c = variant.content;
  const n = def.prizes.length;
  const slices =
    def.kind === 'spin' && n >= 2
      ? def.prizes.map((p, i) => {
          const a0 = (i / n) * 2 * Math.PI - Math.PI / 2;
          const a1 = ((i + 1) / n) * 2 * Math.PI - Math.PI / 2;
          const large = a1 - a0 > Math.PI ? 1 : 0;
          return (
            <path
              key={i}
              d={`M0 0 L${Math.cos(a0) * 90} ${Math.sin(a0) * 90} A90 90 0 ${large} 1 ${Math.cos(a1) * 90} ${Math.sin(a1) * 90} Z`}
              fill={i % 2 ? d.background : d.accent}
              stroke={d.accent}
            >
              <title>{p.label}</title>
            </path>
          );
        })
      : null;
  const place = mobile
    ? d.mobileLayout === 'sheet'
      ? 'items-end justify-center'
      : d.mobileLayout === 'full'
        ? 'items-stretch justify-stretch'
        : 'items-center justify-center'
    : d.position === 'center'
      ? 'items-center justify-center'
      : d.position === 'bottom_left'
        ? 'items-end justify-start p-3'
        : 'items-end justify-end p-3';
  if (def.kind === 'back_in_stock')
    return (
      <div className="rounded-lg border border-border p-4 text-sm" aria-label="Preview">
        <p className="text-fg-muted">On a sold-out product page, under Add to cart:</p>
        <button
          type="button"
          className="mt-2 min-h-11 w-full rounded-full font-semibold"
          style={{ background: d.accent, color: '#fff' }}
        >
          {c.buttonLabel || 'Notify me'}
        </button>
        <p className="mt-2 text-xs text-fg-muted">
          Tapping it opens the form below with the same design.
        </p>
      </div>
    );
  return (
    <div
      aria-label={`Preview on a ${mobile ? 'phone' : 'computer'}`}
      className={`relative flex overflow-hidden rounded-xl border border-border bg-black/40 ${place} ${mobile ? 'h-[520px] w-[280px]' : 'h-[420px] w-full'}`}
    >
      <div
        className={`relative space-y-2 p-5 text-sm shadow-lg ${mobile && d.mobileLayout === 'sheet' ? 'w-full rounded-t-2xl' : mobile && d.mobileLayout === 'full' ? 'w-full' : 'w-[88%] max-w-sm rounded-2xl'}`}
        style={{ background: d.background, color: d.text }}
      >
        <span className="absolute top-2 right-3 text-lg" aria-hidden>
          ×
        </span>
        {d.imageUrl ? (
          <div className="h-16 rounded-md bg-black/10 text-center text-xs leading-[4rem]">
            image
          </div>
        ) : null}
        {slices ? (
          <svg viewBox="-100 -100 200 200" className="mx-auto h-32 w-32" aria-hidden>
            {slices}
          </svg>
        ) : null}
        <p className="text-lg font-bold">{c.title}</p>
        <p className="opacity-90">{c.body}</p>
        <div className="rounded-md border px-3 py-2 opacity-70" style={{ borderColor: d.text }}>
          WhatsApp number
        </div>
        {c.emailField !== 'off' ? (
          <div className="rounded-md border px-3 py-2 opacity-70" style={{ borderColor: d.text }}>
            {c.emailField === 'required' ? 'Email' : 'Email (optional)'}
          </div>
        ) : null}
        <p className="text-xs">☐ {c.consentWhatsApp}</p>
        {c.emailField !== 'off' ? <p className="text-xs">☐ {c.consentEmail}</p> : null}
        <div
          className="rounded-full py-2.5 text-center font-semibold"
          style={{ background: d.accent, color: '#fff' }}
        >
          {c.buttonLabel}
        </div>
        <p className="text-center text-[10px] opacity-60">{brand}</p>
      </div>
    </div>
  );
}

/* ---------------------------------------------------------------- pop-up builder */

const lines = (s: string) =>
  s
    .split(/[\n,]/)
    .map((x) => x.trim())
    .filter(Boolean)
    .slice(0, POPUP_LIMITS.urlRules);

export function PopupBuilder({
  name: initialName,
  definition,
  quizId: initialQuiz,
  priority,
  brand,
  pools,
  quizzes,
  saveAction,
  statusAction,
  status,
  canEdit,
}: {
  name: string;
  definition: PopupDefinition;
  quizId: string | null;
  priority: number;
  brand: string;
  pools: Array<{ id: string; name: string; description: string }>;
  quizzes: Array<{ id: string; name: string }>;
  saveAction: Action;
  statusAction: Action;
  status: string;
  canEdit: boolean;
}) {
  const [def, setDef] = useState<PopupDefinition>(definition);
  const [name, setName] = useState(initialName);
  const [quizId, setQuizId] = useState(initialQuiz ?? '');
  const [vi, setVi] = useState(0);
  const [mobile, setMobile] = useState(false);
  const [state, formAction, pending] = useActionState(saveAction, {});
  const [sState, statusFormAction, sPending] = useActionState(statusAction, {});
  const problems = useMemo(() => validatePopup(def), [def]);
  const v = def.variants[Math.min(vi, def.variants.length - 1)]!;

  const set = (patch: Partial<PopupDefinition>) => setDef((d) => ({ ...d, ...patch }));
  const setVariant = (patch: {
    content?: Partial<PopupVariant['content']>;
    design?: Partial<PopupVariant['design']>;
    weight?: number;
  }) =>
    setDef((d) => ({
      ...d,
      variants: d.variants.map((x, i) =>
        i === vi
          ? {
              ...x,
              weight: patch.weight ?? x.weight,
              content: { ...x.content, ...patch.content },
              design: { ...x.design, ...patch.design },
            }
          : x,
      ),
    }));
  const addVariant = () =>
    setDef((d) => {
      const key = POPUP_VARIANT_KEYS.find((k) => !d.variants.some((x) => x.key === k));
      if (!key) return d;
      setVi(d.variants.length);
      return { ...d, variants: [...d.variants, { ...structuredClone(d.variants[0]!), key }] };
    });
  const removeVariant = () =>
    setDef((d) => {
      if (d.variants.length < 2 || vi === 0) return d;
      setVi(0);
      return { ...d, variants: d.variants.filter((_, i) => i !== vi) };
    });

  const ratio = contrast(v.design.text, v.design.background);
  const ro = !canEdit;

  return (
    <div className="grid gap-6 lg:grid-cols-[1fr_auto]">
      <form action={formAction} className="space-y-5">
        <input type="hidden" name="definition" value={JSON.stringify(def)} />
        <input type="hidden" name="priority" value={priority} />
        <input type="hidden" name="quizId" value={quizId} />
        <div className={card}>
          <label className={label}>
            Name (only you see it)
            <input
              name="name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              maxLength={POPUP_LIMITS.name}
              className={input}
              readOnly={ro}
            />
          </label>
          {def.kind !== 'back_in_stock' ? (
            <div className="grid gap-3 sm:grid-cols-3">
              <label className={label}>
                When it opens
                <select
                  value={def.trigger.on}
                  onChange={(e) =>
                    set({
                      trigger: {
                        ...def.trigger,
                        on: e.target.value as PopupDefinition['trigger']['on'],
                      },
                    })
                  }
                  className={input}
                  disabled={ro}
                >
                  <option value="load">Right away</option>
                  <option value="delay">After some seconds</option>
                  <option value="scroll">After scrolling</option>
                  <option value="exit">When they are about to leave</option>
                </select>
              </label>
              {def.trigger.on === 'delay' ? (
                <label className={label}>
                  Seconds
                  <input
                    type="number"
                    min={1}
                    max={POPUP_LIMITS.delayMax}
                    value={def.trigger.seconds}
                    onChange={(e) =>
                      set({ trigger: { ...def.trigger, seconds: Number(e.target.value) } })
                    }
                    className={input}
                    readOnly={ro}
                  />
                </label>
              ) : null}
              {def.trigger.on === 'scroll' ? (
                <label className={label}>
                  % of the page
                  <input
                    type="number"
                    min={5}
                    max={100}
                    value={def.trigger.scrollPercent}
                    onChange={(e) =>
                      set({ trigger: { ...def.trigger, scrollPercent: Number(e.target.value) } })
                    }
                    className={input}
                    readOnly={ro}
                  />
                </label>
              ) : null}
            </div>
          ) : (
            <p className="text-sm text-fg-muted">
              Shows a “Notify me” button on sold-out product pages (needs the Shopify app embed).
              Sign-ups get the existing back-in-stock message when the product returns.
            </p>
          )}
        </div>

        <fieldset className={card} disabled={ro}>
          <legend className="px-1 text-sm font-semibold">Who sees it</legend>
          <div className="grid gap-3 sm:grid-cols-2">
            <label className={label}>
              Only on pages whose address contains
              <textarea
                rows={2}
                defaultValue={def.targeting.urlContains.join('\n')}
                onBlur={(e) =>
                  set({ targeting: { ...def.targeting, urlContains: lines(e.target.value) } })
                }
                className={area}
                placeholder="/products/  (empty = every page)"
              />
            </label>
            <label className={label}>
              Never on pages containing
              <textarea
                rows={2}
                defaultValue={def.targeting.urlExcludes.join('\n')}
                onBlur={(e) =>
                  set({ targeting: { ...def.targeting, urlExcludes: lines(e.target.value) } })
                }
                className={area}
                placeholder="/checkout"
              />
            </label>
            <label className={label}>
              Device
              <select
                value={def.targeting.device}
                onChange={(e) =>
                  set({ targeting: { ...def.targeting, device: e.target.value as 'all' } })
                }
                className={input}
              >
                <option value="all">Phones and computers</option>
                <option value="mobile">Phones only</option>
                <option value="desktop">Computers only</option>
              </select>
            </label>
            <label className={label}>
              Visitors
              <select
                value={def.targeting.visitors}
                onChange={(e) =>
                  set({ targeting: { ...def.targeting, visitors: e.target.value as 'all' } })
                }
                className={input}
              >
                <option value="all">Everyone</option>
                <option value="new">First visit only</option>
                <option value="returning">Returning visitors only</option>
              </select>
            </label>
            <label className={label}>
              Show again after (days, 0 = next visit)
              <input
                type="number"
                min={0}
                max={POPUP_LIMITS.frequencyDaysMax}
                value={def.targeting.frequencyDays}
                onChange={(e) =>
                  set({ targeting: { ...def.targeting, frequencyDays: Number(e.target.value) } })
                }
                className={input}
              />
            </label>
            <label className="flex items-center gap-2 self-end text-sm">
              <input
                type="checkbox"
                checked={def.targeting.hideForSubscribers}
                onChange={(e) =>
                  set({ targeting: { ...def.targeting, hideForSubscribers: e.target.checked } })
                }
              />
              Hide from people who already subscribed
            </label>
            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={def.international}
                onChange={(e) => set({ international: e.target.checked })}
              />
              Accept numbers from outside India
            </label>
            <label className={label}>
              Tag sign-ups as
              <input
                value={def.tag ?? ''}
                onChange={(e) => set({ tag: e.target.value.trim().toLowerCase() || null })}
                className={input}
                placeholder="popup"
              />
            </label>
          </div>
        </fieldset>

        <fieldset className={card} disabled={ro}>
          <legend className="px-1 text-sm font-semibold">A/B test</legend>
          <div className="flex flex-wrap items-center gap-2" role="tablist" aria-label="Versions">
            {def.variants.map((x, i) => (
              <button
                key={x.key}
                type="button"
                role="tab"
                aria-selected={i === vi}
                onClick={() => setVi(i)}
                className={`min-h-9 rounded-md border px-3 text-sm ${i === vi ? 'border-primary bg-primary text-primary-fg' : 'border-border'}`}
              >
                Version {x.key}
              </button>
            ))}
            {def.variants.length < POPUP_LIMITS.variants ? (
              <button type="button" onClick={addVariant} className={btn2}>
                + Add version
              </button>
            ) : null}
            {vi > 0 ? (
              <button
                type="button"
                onClick={removeVariant}
                className="text-sm text-danger hover:underline"
              >
                Remove version {v.key}
              </button>
            ) : null}
          </div>
          {def.variants.length > 1 ? (
            <label className={label}>
              Share of visitors for version {v.key}
              <input
                type="number"
                min={1}
                max={100}
                value={v.weight}
                onChange={(e) => setVariant({ weight: Number(e.target.value) })}
                className={input}
              />
            </label>
          ) : null}
          <label className={label}>
            Show nothing to this % of visitors (to measure the pop-up’s real effect)
            <input
              type="number"
              min={0}
              max={POPUP_LIMITS.holdoutMax}
              value={def.holdoutPercent}
              onChange={(e) => set({ holdoutPercent: Number(e.target.value) })}
              className={input}
            />
          </label>
          <p className="text-xs text-fg-muted">Each visitor always sees the same version.</p>
        </fieldset>

        <fieldset className={card} disabled={ro}>
          <legend className="px-1 text-sm font-semibold">Words (version {v.key})</legend>
          <label className={label}>
            Title
            <input
              value={v.content.title}
              maxLength={POPUP_LIMITS.title}
              onChange={(e) => setVariant({ content: { title: e.target.value } })}
              className={input}
            />
          </label>
          <label className={label}>
            Text
            <textarea
              rows={2}
              value={v.content.body}
              maxLength={POPUP_LIMITS.body}
              onChange={(e) => setVariant({ content: { body: e.target.value } })}
              className={area}
            />
          </label>
          <div className="grid gap-3 sm:grid-cols-2">
            <label className={label}>
              Button
              <input
                value={v.content.buttonLabel}
                maxLength={POPUP_LIMITS.button}
                onChange={(e) => setVariant({ content: { buttonLabel: e.target.value } })}
                className={input}
              />
            </label>
            <label className={label}>
              Email field
              <select
                value={v.content.emailField}
                onChange={(e) => setVariant({ content: { emailField: e.target.value as 'off' } })}
                className={input}
              >
                <option value="off">Off</option>
                <option value="optional">Optional</option>
                <option value="required">Required</option>
              </select>
            </label>
          </div>
          <label className={label}>
            WhatsApp consent text (saved with each sign-up)
            <textarea
              rows={2}
              value={v.content.consentWhatsApp}
              maxLength={POPUP_LIMITS.consent}
              onChange={(e) => setVariant({ content: { consentWhatsApp: e.target.value } })}
              className={area}
            />
          </label>
          {v.content.emailField !== 'off' ? (
            <label className={label}>
              Email consent text
              <textarea
                rows={2}
                value={v.content.consentEmail}
                maxLength={POPUP_LIMITS.consent}
                onChange={(e) => setVariant({ content: { consentEmail: e.target.value } })}
                className={area}
              />
            </label>
          ) : null}
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={v.content.requireWhatsAppConsent}
              onChange={(e) =>
                setVariant({ content: { requireWhatsAppConsent: e.target.checked } })
              }
            />
            The WhatsApp box must be ticked to sign up
          </label>
          <div className="grid gap-3 sm:grid-cols-2">
            <label className={label}>
              After signing up: title
              <input
                value={v.content.successTitle}
                onChange={(e) => setVariant({ content: { successTitle: e.target.value } })}
                className={input}
              />
            </label>
            <label className={label}>
              After signing up: text
              <input
                value={v.content.successBody}
                onChange={(e) => setVariant({ content: { successBody: e.target.value } })}
                className={input}
              />
            </label>
          </div>
        </fieldset>

        <fieldset className={card} disabled={ro}>
          <legend className="px-1 text-sm font-semibold">Look (version {v.key})</legend>
          <div className="grid gap-3 sm:grid-cols-3">
            {(['background', 'text', 'accent'] as const).map((k) => (
              <label key={k} className={label}>
                {k === 'background' ? 'Background' : k === 'text' ? 'Text' : 'Button'}
                <input
                  type="color"
                  value={v.design[k]}
                  onChange={(e) => setVariant({ design: { [k]: e.target.value } })}
                  className="mt-1 h-10 w-full"
                />
              </label>
            ))}
          </div>
          <p className={`text-xs ${ratio < 4.5 ? 'text-danger' : 'text-fg-muted'}`}>
            Text contrast {ratio.toFixed(1)}:1 {ratio < 4.5 ? '(needs 4.5:1 to be readable)' : ''}
          </p>
          <div className="grid gap-3 sm:grid-cols-3">
            <label className={label}>
              On computers
              <select
                value={v.design.position}
                onChange={(e) => setVariant({ design: { position: e.target.value as 'center' } })}
                className={input}
              >
                <option value="center">Centre</option>
                <option value="bottom_left">Bottom left</option>
                <option value="bottom_right">Bottom right</option>
              </select>
            </label>
            <label className={label}>
              On phones
              <select
                value={v.design.mobileLayout}
                onChange={(e) =>
                  setVariant({ design: { mobileLayout: e.target.value as 'sheet' } })
                }
                className={input}
              >
                <option value="sheet">Sheet from the bottom</option>
                <option value="center">Centred card</option>
                <option value="full">Full screen</option>
              </select>
            </label>
            <label className={label}>
              Image address (https)
              <input
                value={v.design.imageUrl ?? ''}
                maxLength={POPUP_LIMITS.imageUrl}
                onChange={(e) =>
                  setVariant({ design: { imageUrl: e.target.value.trim() || null } })
                }
                className={input}
              />
            </label>
          </div>
        </fieldset>

        {def.kind === 'spin' ? (
          <fieldset className={card} disabled={ro}>
            <legend className="px-1 text-sm font-semibold">Wheel prizes</legend>
            <p className="text-xs text-fg-muted">
              The prize is picked on our server with these odds, once per visitor and phone number.
              Visitors never see the codes or odds before they win.
            </p>
            {def.prizes.map((p, i) => {
              const total = def.prizes.reduce((t, x) => t + Math.max(x.weight, 0), 0) || 1;
              const upd = (patch: Partial<typeof p>) =>
                set({ prizes: def.prizes.map((x, j) => (j === i ? { ...x, ...patch } : x)) });
              return (
                <div key={i} className="grid items-end gap-2 sm:grid-cols-[1fr_6rem_1fr_auto]">
                  <label className={label}>
                    Slice label
                    <input
                      value={p.label}
                      maxLength={POPUP_LIMITS.prizeLabel}
                      onChange={(e) => upd({ label: e.target.value })}
                      className={input}
                    />
                  </label>
                  <label className={label}>
                    Odds ({Math.round((Math.max(p.weight, 0) / total) * 100)}%)
                    <input
                      type="number"
                      min={0}
                      value={p.weight}
                      onChange={(e) => upd({ weight: Number(e.target.value) })}
                      className={input}
                    />
                  </label>
                  <label className={label}>
                    Code
                    <select
                      value={p.codePool ? `pool:${p.codePool}` : p.code ? 'static' : 'none'}
                      onChange={(e) => {
                        const val = e.target.value;
                        if (val === 'none') upd({ code: null, codePool: null });
                        else if (val === 'static')
                          upd({ code: p.code ?? 'CODE10', codePool: null });
                        else upd({ code: null, codePool: val.slice(5) });
                      }}
                      className={input}
                    >
                      <option value="none">No prize (try again)</option>
                      <option value="static">One code for everyone</option>
                      {pools.map((pl) => (
                        <option key={pl.id} value={`pool:${pl.id}`}>
                          Unique code: {pl.name}
                        </option>
                      ))}
                    </select>
                    {p.code !== null && !p.codePool ? (
                      <input
                        aria-label="Discount code"
                        value={p.code}
                        maxLength={POPUP_LIMITS.code}
                        onChange={(e) => upd({ code: e.target.value.trim() })}
                        className={input}
                      />
                    ) : null}
                  </label>
                  <button
                    type="button"
                    className="min-h-10 text-sm text-danger hover:underline"
                    onClick={() => set({ prizes: def.prizes.filter((_, j) => j !== i) })}
                  >
                    Remove
                  </button>
                </div>
              );
            })}
            {def.prizes.length < POPUP_LIMITS.prizes ? (
              <button
                type="button"
                className={btn2}
                onClick={() =>
                  set({
                    prizes: [
                      ...def.prizes,
                      { label: 'New prize', weight: 10, code: null, codePool: null },
                    ],
                  })
                }
              >
                + Add slice
              </button>
            ) : null}
          </fieldset>
        ) : null}

        {quizzes.length ? (
          <div className={card}>
            <label className={label}>
              After signing up, offer a product quiz on WhatsApp
              <select
                value={quizId}
                onChange={(e) => setQuizId(e.target.value)}
                className={input}
                disabled={ro}
              >
                <option value="">No quiz</option>
                {quizzes.map((q) => (
                  <option key={q.id} value={q.id}>
                    {q.name}
                  </option>
                ))}
              </select>
            </label>
          </div>
        ) : null}

        <Problems problems={problems} />
        {canEdit ? (
          <div className="flex items-center gap-3">
            <button className={btn} disabled={pending}>
              Save
            </button>
            <Notice state={state} saved={state.problems?.length ? 'Saved as a draft.' : 'Saved.'} />
          </div>
        ) : null}
      </form>

      <aside className="space-y-3 lg:sticky lg:top-4 lg:w-[360px] lg:self-start">
        <div className="flex items-center gap-2" role="group" aria-label="Preview size">
          <button
            type="button"
            className={`${btn2} ${!mobile ? 'bg-surface-2' : ''}`}
            aria-pressed={!mobile}
            onClick={() => setMobile(false)}
          >
            Computer
          </button>
          <button
            type="button"
            className={`${btn2} ${mobile ? 'bg-surface-2' : ''}`}
            aria-pressed={mobile}
            onClick={() => setMobile(true)}
          >
            Phone
          </button>
        </div>
        <PopupPreview def={def} variant={v} brand={brand} mobile={mobile} />
        {canEdit ? (
          <form action={statusFormAction} className="flex flex-wrap items-center gap-2">
            {status !== 'live' ? (
              <button
                name="status"
                value="live"
                className={btn}
                disabled={sPending || problems.length > 0}
              >
                Go live
              </button>
            ) : (
              <button name="status" value="paused" className={btn2} disabled={sPending}>
                Pause
              </button>
            )}
            {status !== 'archived' ? (
              <button
                name="status"
                value="archived"
                className="min-h-10 text-sm text-danger hover:underline"
                disabled={sPending}
              >
                Archive
              </button>
            ) : null}
            <Notice state={sState} saved="Updated." />
          </form>
        ) : null}
        <p className="text-xs text-fg-muted">
          Save your changes before going live. Live pop-ups update on the website within a minute.
        </p>
      </aside>
    </div>
  );
}

/* ---------------------------------------------------------------- quiz builder */

const pointsText = (p: Record<string, number>) =>
  Object.entries(p)
    .map(([k, n]) => `${k}=${n}`)
    .join(', ');
function parsePoints(s: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const part of s.split(',')) {
    const [k, n] = part.split('=').map((x) => x.trim());
    if (k) out[k.toLowerCase()] = Number(n ?? 1) || 1;
  }
  return out;
}

export function QuizBuilder({
  name: initialName,
  definition,
  startKeyword,
  messageBody,
  saveAction,
  canEdit,
}: {
  name: string;
  definition: QuizDefinition;
  startKeyword: string | null;
  messageBody: string;
  saveAction: Action;
  canEdit: boolean;
}) {
  const [def, setDef] = useState(definition);
  const [state, formAction, pending] = useActionState(saveAction, {});
  const problems = useMemo(() => validateQuiz(def), [def]);
  const setQ = (i: number, patch: Partial<QuizQuestion>) =>
    setDef((d) => ({
      ...d,
      questions: d.questions.map((q, j) => (j === i ? { ...q, ...patch } : q)),
    }));
  const ro = !canEdit;
  return (
    <form action={formAction} className="space-y-5">
      <input type="hidden" name="definition" value={JSON.stringify(def)} />
      <fieldset className={card} disabled={ro}>
        <div className="grid gap-3 sm:grid-cols-2">
          <label className={label}>
            Name
            <input name="name" defaultValue={initialName} className={input} />
          </label>
          <label className={label}>
            Start keyword (customers send it on WhatsApp)
            <input
              name="startKeyword"
              defaultValue={startKeyword ?? ''}
              className={input}
              placeholder="skin"
            />
          </label>
        </div>
        <label className={label}>
          Message that opens the quiz
          <textarea name="messageBody" rows={2} defaultValue={messageBody} className={area} />
        </label>
        <label className={label}>
          Intro on the first screen
          <textarea
            rows={2}
            value={def.intro}
            maxLength={QUIZ_LIMITS.intro}
            onChange={(e) => setDef({ ...def, intro: e.target.value })}
            className={area}
          />
        </label>
      </fieldset>

      {def.questions.map((q, i) => (
        <fieldset key={q.id} className={card} disabled={ro}>
          <legend className="px-1 text-sm font-semibold">Question {i + 1}</legend>
          <div className="grid gap-3 sm:grid-cols-[1fr_12rem]">
            <label className={label}>
              Question
              <input
                value={q.text}
                maxLength={QUIZ_LIMITS.question}
                onChange={(e) => setQ(i, { text: e.target.value })}
                className={input}
              />
            </label>
            <label className={label}>
              Answers
              <select
                value={q.kind}
                onChange={(e) => setQ(i, { kind: e.target.value as 'single' })}
                className={input}
              >
                <option value="single">Pick one</option>
                <option value="multi">Pick any</option>
              </select>
            </label>
          </div>
          <p className="text-xs text-fg-muted">
            Points: which products each answer leans to, like{' '}
            <code>tag:oily-skin=3, type:serum=1</code>. The result with the most points wins.
          </p>
          {q.options.map((o, k) => (
            <div key={k} className="grid gap-2 sm:grid-cols-[1fr_1fr_auto]">
              <input
                aria-label={`Answer ${k + 1}`}
                value={o.label}
                maxLength={QUIZ_LIMITS.optionLabel}
                onChange={(e) =>
                  setQ(i, {
                    options: q.options.map((x, j) =>
                      j === k ? { ...x, label: e.target.value } : x,
                    ),
                  })
                }
                className={input}
              />
              <input
                aria-label={`Points for answer ${k + 1}`}
                defaultValue={pointsText(o.points)}
                onBlur={(e) =>
                  setQ(i, {
                    options: q.options.map((x, j) =>
                      j === k ? { ...x, points: parsePoints(e.target.value) } : x,
                    ),
                  })
                }
                className={input}
              />
              <button
                type="button"
                className="text-sm text-danger hover:underline"
                onClick={() => setQ(i, { options: q.options.filter((_, j) => j !== k) })}
              >
                Remove
              </button>
            </div>
          ))}
          <div className="flex gap-3">
            {q.options.length < QUIZ_LIMITS.options ? (
              <button
                type="button"
                className={btn2}
                onClick={() =>
                  setQ(i, { options: [...q.options, { label: 'New answer', points: {} }] })
                }
              >
                + Answer
              </button>
            ) : null}
            <button
              type="button"
              className="text-sm text-danger hover:underline"
              onClick={() => setDef({ ...def, questions: def.questions.filter((_, j) => j !== i) })}
            >
              Remove question
            </button>
          </div>
        </fieldset>
      ))}
      {canEdit && def.questions.length < QUIZ_LIMITS.questions ? (
        <button
          type="button"
          className={btn2}
          onClick={() =>
            setDef({
              ...def,
              questions: [
                ...def.questions,
                {
                  id: `q${Date.now().toString(36).slice(-4)}`,
                  text: 'New question',
                  kind: 'single',
                  options: [
                    { label: 'Yes', points: {} },
                    { label: 'No', points: {} },
                  ],
                  saveAs: null,
                },
              ],
            })
          }
        >
          + Question
        </button>
      ) : null}

      <fieldset className={card} disabled={ro}>
        <legend className="px-1 text-sm font-semibold">Results</legend>
        {def.results.map((r, i) => {
          const upd = (patch: Partial<typeof r>) =>
            setDef({
              ...def,
              results: def.results.map((x, j) => (j === i ? { ...x, ...patch } : x)),
            });
          return (
            <div key={i} className="grid gap-2 sm:grid-cols-[10rem_1fr_1fr_8rem_auto]">
              <input
                aria-label="Products (tag:… or type:…)"
                value={r.target}
                onChange={(e) => upd({ target: e.target.value })}
                className={input}
              />
              <input
                aria-label="Result title"
                value={r.title}
                onChange={(e) => upd({ title: e.target.value })}
                className={input}
              />
              <input
                aria-label="Result text"
                value={r.text}
                onChange={(e) => upd({ text: e.target.value })}
                className={input}
              />
              <input
                aria-label="Tag to add"
                value={r.tag ?? ''}
                onChange={(e) => upd({ tag: e.target.value.trim() || null })}
                className={input}
                placeholder="tag"
              />
              <button
                type="button"
                className="text-sm text-danger hover:underline"
                onClick={() => setDef({ ...def, results: def.results.filter((_, j) => j !== i) })}
              >
                Remove
              </button>
            </div>
          );
        })}
        <button
          type="button"
          className={btn2}
          onClick={() =>
            setDef({
              ...def,
              results: [
                ...def.results,
                { target: 'tag:new', title: 'New result', text: '', tag: null },
              ],
            })
          }
        >
          + Result
        </button>
        <div className="grid gap-3 sm:grid-cols-2">
          <label className={label}>
            Products to recommend
            <input
              type="number"
              min={1}
              max={QUIZ_LIMITS.products}
              value={def.productCount}
              onChange={(e) => setDef({ ...def, productCount: Number(e.target.value) })}
              className={input}
            />
          </label>
          <label className="flex items-center gap-2 self-end text-sm">
            <input
              type="checkbox"
              checked={def.askOptIn}
              onChange={(e) => setDef({ ...def, askOptIn: e.target.checked })}
            />
            Ask for WhatsApp offers opt-in at the end
          </label>
        </div>
        {def.askOptIn ? (
          <label className={label}>
            Opt-in text
            <input
              value={def.optInText}
              maxLength={QUIZ_LIMITS.optIn}
              onChange={(e) => setDef({ ...def, optInText: e.target.value })}
              className={input}
            />
          </label>
        ) : null}
      </fieldset>

      <Problems problems={problems} />
      {canEdit ? (
        <div className="flex items-center gap-3">
          <button className={btn} disabled={pending}>
            Save
          </button>
          <Notice state={state} />
        </div>
      ) : null}
    </form>
  );
}

export function QuizStatusForm({ action, status }: { action: Action; status: string }) {
  const [state, formAction, pending] = useActionState(action, {});
  return (
    <form action={formAction} className="flex flex-wrap items-center gap-2">
      {status !== 'live' ? (
        <button name="status" value="live" className={btn} disabled={pending}>
          Go live (start keyword on)
        </button>
      ) : (
        <button name="status" value="draft" className={btn2} disabled={pending}>
          Turn off
        </button>
      )}
      {status !== 'archived' ? (
        <button
          name="status"
          value="archived"
          className="min-h-10 text-sm text-danger hover:underline"
          disabled={pending}
        >
          Archive
        </button>
      ) : null}
      <Notice state={state} saved="Updated." />
    </form>
  );
}
