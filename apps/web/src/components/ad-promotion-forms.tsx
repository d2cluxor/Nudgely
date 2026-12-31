'use client';

import { useActionState, useMemo, useRef, useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { Loader2, X } from 'lucide-react';
import {
  AD_AUDIENCE_NOTICE,
  AD_AUDIENCE_SYNC_NOTICE,
  AD_LIMITS,
  AD_PLACEMENT_LABEL,
  maxPromotionSpend,
  type GeoPick,
} from '@nudgely/core';
import type { GeoOption } from '@nudgely/core/ports';
import type { FormState } from '@/app/actions';
import { loadSdk } from './embedded-signup';

type Action = (prev: FormState, form: FormData) => Promise<FormState>;

const inputCls =
  'mt-1 block min-h-11 w-full rounded-md border border-border-input bg-bg px-3 shadow-xs disabled:opacity-60';
const primaryBtn =
  'min-h-11 rounded-md bg-primary px-4 font-semibold text-primary-fg hover:bg-primary-hover disabled:opacity-60';
const secondaryBtn =
  'min-h-11 rounded-md border border-border px-4 font-medium hover:bg-surface-2 disabled:opacity-60';
const rupees = (n: number) => `₹${n.toLocaleString('en-IN')}`;

function ErrorText({ state }: { state: FormState }) {
  return state.error ? (
    <p role="alert" className="rounded-md bg-danger-bg p-3 text-sm text-danger">
      {state.error}
    </p>
  ) : null;
}

function Saved({ state, text = 'Saved.' }: { state: FormState; text?: string }) {
  return state.ok ? (
    <p role="status" className="text-sm text-success">
      {text}
    </p>
  ) : null;
}

// ---------------------------------------------------------------------------
// Connecting the ad account
// ---------------------------------------------------------------------------

/** "Connect with Facebook" for ads: Facebook Login for Business with the ads permissions. */
export function AdsLoginButton({
  config,
  complete,
}: {
  config: { appId: string; configId: string; graphVersion: string; sdkUrl: string };
  complete: (code: string) => Promise<FormState>;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saving, start] = useTransition();
  async function go() {
    setError(null);
    setBusy(true);
    let fb: Awaited<ReturnType<typeof loadSdk>>;
    try {
      fb = await loadSdk(config);
    } catch {
      setBusy(false);
      setError(
        'Could not load Facebook’s sign-in. Check that an ad blocker is not blocking facebook.net, then try again.',
      );
      return;
    }
    fb.login(
      (r) => {
        const code = r.authResponse?.code;
        if (!code) {
          setBusy(false);
          setError('The Facebook window closed before you finished. Nothing was saved.');
          return;
        }
        start(async () => {
          const res = await complete(code);
          setBusy(false);
          if (res.error) setError(res.error);
          else router.refresh();
        });
      },
      { config_id: config.configId, response_type: 'code', override_default_response_type: true },
    );
  }
  return (
    <div className="space-y-2">
      <button type="button" onClick={go} disabled={busy || saving} className={primaryBtn}>
        {busy || saving ? (
          <Loader2 aria-hidden className="mr-2 inline size-4 animate-spin" />
        ) : null}
        Connect with Facebook
      </button>
      {error ? (
        <p role="alert" className="rounded-md bg-danger-bg p-3 text-sm text-danger">
          {error}
        </p>
      ) : null}
    </div>
  );
}

export function UseWhatsAppConnectionForm({
  action,
  numbers,
}: {
  action: Action;
  numbers: Array<{ id: string; name: string }>;
}) {
  const [state, formAction, pending] = useActionState(action, {});
  return (
    <form action={formAction} className="space-y-3">
      <div>
        <label htmlFor="ads-wa" className="block text-sm font-medium">
          WhatsApp number connected with Facebook
        </label>
        <select id="ads-wa" name="channelAccountId" className={inputCls} required>
          {numbers.map((n) => (
            <option key={n.id} value={n.id}>
              {n.name}
            </option>
          ))}
        </select>
      </div>
      <ErrorText state={state} />
      <button type="submit" disabled={pending} className={secondaryBtn}>
        {pending ? 'Please wait…' : 'Use this connection'}
      </button>
    </form>
  );
}

export function ChooseAdAccountForm({
  action,
  adAccounts,
  pages,
}: {
  action: Action;
  adAccounts: Array<{ id: string; name: string; currency: string; active: boolean }>;
  pages: Array<{ id: string; name: string }>;
}) {
  const [state, formAction, pending] = useActionState(action, {});
  return (
    <form action={formAction} className="space-y-4">
      <div>
        <label htmlFor="ads-account" className="block text-sm font-medium">
          Ad account
        </label>
        <select id="ads-account" name="adAccountId" className={inputCls} required>
          {adAccounts.map((a) => (
            <option key={a.id} value={a.id} disabled={!a.active}>
              {a.name} ({a.currency || 'currency not shown'}){a.active ? '' : ' — not active'}
            </option>
          ))}
        </select>
        {adAccounts.some((a) => a.currency && a.currency !== 'INR') ? (
          <p className="mt-1 text-xs text-warning">
            Budgets here are in rupees. Choose an ad account that bills in INR.
          </p>
        ) : null}
      </div>
      <div>
        <label htmlFor="ads-page" className="block text-sm font-medium">
          Facebook Page that runs the ads
        </label>
        <select id="ads-page" name="pageId" className={inputCls} required>
          {pages.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
        <p className="mt-1 text-xs text-fg-muted">
          The Page must have your WhatsApp number linked (Page settings → Linked accounts →
          WhatsApp).
        </p>
      </div>
      <ErrorText state={state} />
      <button
        type="submit"
        disabled={pending || !adAccounts.length || !pages.length}
        className={primaryBtn}
      >
        {pending ? 'Please wait…' : 'Save'}
      </button>
    </form>
  );
}

export function AdsCapForm({
  action,
  cap,
  canEdit,
}: {
  action: Action;
  cap: number;
  canEdit: boolean;
}) {
  const [state, formAction, pending] = useActionState(action, {});
  return (
    <form action={formAction} className="space-y-3">
      <div className="max-w-xs">
        <label htmlFor="ads-cap" className="block text-sm font-medium">
          Most all your ads can spend in a day (₹)
        </label>
        <input
          id="ads-cap"
          name="cap"
          inputMode="numeric"
          defaultValue={state.values?.cap ?? String(cap)}
          disabled={!canEdit}
          className={inputCls}
          required
        />
      </div>
      <ErrorText state={state} />
      <Saved state={state} />
      {canEdit ? (
        <button type="submit" disabled={pending} className={secondaryBtn}>
          {pending ? 'Please wait…' : 'Save cap'}
        </button>
      ) : null}
    </form>
  );
}

// ---------------------------------------------------------------------------
// The promotion editor
// ---------------------------------------------------------------------------

function GeoPicker({
  label,
  type,
  name,
  initial,
  search,
}: {
  label: string;
  type: 'region' | 'city';
  name: string;
  initial: GeoPick[];
  search: (q: string, type: 'region' | 'city') => Promise<{ options: GeoOption[]; error?: string }>;
}) {
  const [picked, setPicked] = useState<GeoPick[]>(initial);
  const [q, setQ] = useState('');
  const [options, setOptions] = useState<GeoOption[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [, start] = useTransition();
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  function onType(value: string) {
    setQ(value);
    if (timer.current) clearTimeout(timer.current);
    if (value.trim().length < 2) {
      setOptions([]);
      return;
    }
    timer.current = setTimeout(() => {
      start(async () => {
        const r = await search(value, type);
        setOptions(r.options);
        setError(r.error ?? null);
      });
    }, 300);
  }
  const id = `geo-${name}`;
  return (
    <div>
      <label htmlFor={id} className="block text-sm font-medium">
        {label}
      </label>
      <input type="hidden" name={name} value={JSON.stringify(picked)} />
      {picked.length ? (
        <ul className="mt-1 flex flex-wrap gap-2">
          {picked.map((p) => (
            <li
              key={p.key}
              className="flex items-center gap-1 rounded-full bg-surface-2 px-3 py-1 text-sm"
            >
              {p.name}
              <button
                type="button"
                aria-label={`Remove ${p.name}`}
                onClick={() => setPicked(picked.filter((x) => x.key !== p.key))}
              >
                <X aria-hidden className="size-3" />
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      <input
        id={id}
        value={q}
        onChange={(e) => onType(e.target.value)}
        placeholder={type === 'city' ? 'Type a city, e.g. Pune' : 'Type a state, e.g. Karnataka'}
        autoComplete="off"
        className={inputCls}
      />
      {options.length ? (
        <ul className="mt-1 max-h-48 overflow-auto rounded-md border border-border bg-bg text-sm">
          {options
            .filter((o) => !picked.some((p) => p.key === o.key))
            .map((o) => (
              <li key={o.key}>
                <button
                  type="button"
                  className="block w-full px-3 py-2 text-left hover:bg-surface-2"
                  onClick={() => {
                    if (picked.length < AD_LIMITS.maxGeo)
                      setPicked([
                        ...picked,
                        { key: o.key, name: o.region ? `${o.name}, ${o.region}` : o.name },
                      ]);
                    setQ('');
                    setOptions([]);
                  }}
                >
                  {o.name}
                  {o.region ? <span className="text-fg-muted">, {o.region}</span> : null}
                </button>
              </li>
            ))}
        </ul>
      ) : null}
      {error ? <p className="mt-1 text-xs text-danger">{error}</p> : null}
    </div>
  );
}

export interface PromotionFormValues {
  name: string;
  placement: 'ctwa' | 'status';
  primaryText: string;
  headline: string;
  welcomeText: string;
  mediaFileId: string;
  /** Optional MP4 from the media library; the image is then its cover picture. */
  videoFileId: string;
  channelAccountId: string;
  dailyBudgetInr: string;
  startAt: string;
  endAt: string;
  regions: GeoPick[];
  cities: GeoPick[];
  ageMin: string;
  ageMax: string;
  gender: 'all' | 'male' | 'female';
  useCustomAudience: boolean;
  launchAs: 'PAUSED' | 'ACTIVE';
}

const istToDate = (v: string) =>
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(v) ? new Date(`${v}:00+05:30`) : null;

export function PromotionEditor({
  action,
  initial,
  numbers,
  images,
  videos = [],
  sourceCampaignId,
  capInr,
  consentedContacts,
  search,
  submitLabel,
  disabled = false,
}: {
  action: Action;
  initial: PromotionFormValues;
  numbers: Array<{ id: string; name: string }>;
  images: Array<{ id: string; label: string }>;
  videos?: Array<{ id: string; label: string }>;
  sourceCampaignId: string | null;
  capInr: number;
  consentedContacts: number;
  search: (q: string, type: 'region' | 'city') => Promise<{ options: GeoOption[]; error?: string }>;
  submitLabel: string;
  disabled?: boolean;
}) {
  const [state, formAction, pending] = useActionState(action, {});
  const v = state.values;
  const [budget, setBudget] = useState(v?.dailyBudgetInr ?? initial.dailyBudgetInr);
  const [startAt, setStartAt] = useState(v?.startAt ?? initial.startAt);
  const [endAt, setEndAt] = useState(v?.endAt ?? initial.endAt);
  const [text, setText] = useState(v?.primaryText ?? initial.primaryText);
  const max = useMemo(() => {
    const s = istToDate(startAt);
    const e = istToDate(endAt);
    const b = Number(budget);
    return s && e && e > s && Number.isInteger(b) && b > 0 ? maxPromotionSpend(b, s, e) : null;
  }, [budget, startAt, endAt]);
  const geo = (k: 'regions' | 'cities'): GeoPick[] => {
    if (!v?.[k]) return initial[k];
    try {
      return JSON.parse(v[k]) as GeoPick[];
    } catch {
      return initial[k];
    }
  };
  return (
    <form action={formAction} className="space-y-6">
      {sourceCampaignId ? (
        <input type="hidden" name="sourceCampaignId" value={sourceCampaignId} />
      ) : null}
      <fieldset disabled={disabled || pending} className="space-y-6">
        <div>
          <label htmlFor="p-name" className="block text-sm font-medium">
            Name (only you see this)
          </label>
          <input
            id="p-name"
            name="name"
            required
            maxLength={AD_LIMITS.nameMax}
            defaultValue={v?.name ?? initial.name}
            className={inputCls}
          />
        </div>

        <fieldset>
          <legend className="text-sm font-medium">Where the ad shows</legend>
          <div className="mt-2 grid gap-2 sm:grid-cols-2">
            {(['ctwa', 'status'] as const).map((p) => (
              <label
                key={p}
                className="flex cursor-pointer gap-3 rounded-md border border-border p-3 text-sm has-[:checked]:border-primary has-[:checked]:bg-primary/5"
              >
                <input
                  type="radio"
                  name="placement"
                  value={p}
                  defaultChecked={(v?.placement ?? initial.placement) === p}
                />
                <span>
                  <span className="block font-medium">{AD_PLACEMENT_LABEL[p]}</span>
                  <span className="mt-0.5 block text-fg-muted">
                    {p === 'ctwa'
                      ? 'Shows in Facebook and Instagram feeds and stories. The button opens a chat with your number.'
                      : 'Also shows between WhatsApp Status updates in the Updates tab. Meta runs it together with Instagram Stories.'}
                  </span>
                </span>
              </label>
            ))}
          </div>
        </fieldset>

        <div>
          <label htmlFor="p-text" className="block text-sm font-medium">
            Ad text
          </label>
          <textarea
            id="p-text"
            name="primaryText"
            required
            rows={5}
            maxLength={AD_LIMITS.primaryTextMax}
            value={text}
            onChange={(e) => setText(e.target.value)}
            className={`${inputCls} py-2`}
          />
          <p className="mt-1 text-xs text-fg-muted">
            {text.length} characters. Feeds show about the first 125; put the offer first. English,
            Hindi or Hinglish all work.
          </p>
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          <div>
            <label htmlFor="p-headline" className="block text-sm font-medium">
              Headline (optional)
            </label>
            <input
              id="p-headline"
              name="headline"
              maxLength={AD_LIMITS.headlineMax}
              defaultValue={v?.headline ?? initial.headline}
              className={inputCls}
            />
          </div>
          <div>
            <label htmlFor="p-welcome" className="block text-sm font-medium">
              Message the shopper sends you in one tap
            </label>
            <input
              id="p-welcome"
              name="welcomeText"
              required
              maxLength={AD_LIMITS.welcomeMax}
              defaultValue={v?.welcomeText ?? initial.welcomeText}
              className={inputCls}
            />
          </div>
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          <div>
            <label htmlFor="p-image" className="block text-sm font-medium">
              Image (the cover picture when you add a video)
            </label>
            <select
              id="p-image"
              name="mediaFileId"
              required
              defaultValue={v?.mediaFileId ?? initial.mediaFileId}
              className={inputCls}
            >
              <option value="">Choose an image</option>
              {images.map((i) => (
                <option key={i.id} value={i.id}>
                  {i.label}
                </option>
              ))}
            </select>
            <p className="mt-1 text-xs text-fg-muted">
              Upload images in Media. Square (1080×1080) works everywhere; Status and Stories crop
              to tall.
            </p>
          </div>
          <div>
            <label htmlFor="p-video" className="block text-sm font-medium">
              Video (optional)
            </label>
            <select
              id="p-video"
              name="videoFileId"
              defaultValue={v?.videoFileId ?? initial.videoFileId}
              className={inputCls}
            >
              <option value="">No video, use the image</option>
              {videos.map((i) => (
                <option key={i.id} value={i.id}>
                  {i.label}
                </option>
              ))}
            </select>
            <p className="mt-1 text-xs text-fg-muted">
              MP4 (H.264) up to 16 MB from Media. Status ads up to 60 seconds, other ads up to 4
              minutes. Tall (9:16) video suits Status and Stories. Videos often stop more thumbs
              than a photo.
            </p>
          </div>
          <div>
            <label htmlFor="p-number" className="block text-sm font-medium">
              WhatsApp number chats open with
            </label>
            <select
              id="p-number"
              name="channelAccountId"
              required
              defaultValue={v?.channelAccountId ?? initial.channelAccountId}
              className={inputCls}
            >
              {numbers.map((n) => (
                <option key={n.id} value={n.id}>
                  {n.name}
                </option>
              ))}
            </select>
          </div>
        </div>

        <div className="grid gap-4 sm:grid-cols-3">
          <div>
            <label htmlFor="p-budget" className="block text-sm font-medium">
              Daily budget (₹)
            </label>
            <input
              id="p-budget"
              name="dailyBudgetInr"
              inputMode="numeric"
              required
              value={budget}
              onChange={(e) => setBudget(e.target.value)}
              className={inputCls}
            />
            <p className="mt-1 text-xs text-fg-muted">
              Your brand cap: {rupees(capInr)} a day for all ads.
            </p>
          </div>
          <div>
            <label htmlFor="p-start" className="block text-sm font-medium">
              Start (India time)
            </label>
            <input
              id="p-start"
              name="startAt"
              type="datetime-local"
              required
              value={startAt}
              onChange={(e) => setStartAt(e.target.value)}
              className={inputCls}
            />
          </div>
          <div>
            <label htmlFor="p-end" className="block text-sm font-medium">
              End (India time)
            </label>
            <input
              id="p-end"
              name="endAt"
              type="datetime-local"
              required
              value={endAt}
              onChange={(e) => setEndAt(e.target.value)}
              className={inputCls}
            />
          </div>
        </div>
        <p className="rounded-md bg-surface-2 p-3 text-sm">
          {max !== null ? (
            <>
              Most this can spend: <strong>{rupees(max)}</strong>. On some days Meta spends up to
              75% more than the daily budget, but never more than 7 times the daily budget in a
              week.
            </>
          ) : (
            'Enter a budget and dates to see the most this can spend.'
          )}
        </p>

        <fieldset className="space-y-4">
          <legend className="text-sm font-medium">Who sees it (India)</legend>
          <div className="grid gap-4 sm:grid-cols-2">
            <GeoPicker
              label="States (leave empty for all of India)"
              type="region"
              name="regions"
              initial={geo('regions')}
              search={search}
            />
            <GeoPicker
              label="Cities"
              type="city"
              name="cities"
              initial={geo('cities')}
              search={search}
            />
          </div>
          <div className="grid gap-4 sm:grid-cols-3">
            <div>
              <label htmlFor="p-agemin" className="block text-sm font-medium">
                Age from
              </label>
              <input
                id="p-agemin"
                name="ageMin"
                type="number"
                min={18}
                max={65}
                defaultValue={v?.ageMin ?? initial.ageMin}
                className={inputCls}
              />
            </div>
            <div>
              <label htmlFor="p-agemax" className="block text-sm font-medium">
                Age to (65 = 65 and over)
              </label>
              <input
                id="p-agemax"
                name="ageMax"
                type="number"
                min={18}
                max={65}
                defaultValue={v?.ageMax ?? initial.ageMax}
                className={inputCls}
              />
            </div>
            <div>
              <label htmlFor="p-gender" className="block text-sm font-medium">
                Gender
              </label>
              <select
                id="p-gender"
                name="gender"
                defaultValue={v?.gender ?? initial.gender}
                className={inputCls}
              >
                <option value="all">Everyone</option>
                <option value="female">Women</option>
                <option value="male">Men</option>
              </select>
            </div>
          </div>
          <label className="flex gap-3 rounded-md border border-border p-3 text-sm">
            <input
              type="checkbox"
              name="useCustomAudience"
              defaultChecked={v ? v.useCustomAudience === 'on' : initial.useCustomAudience}
            />
            <span>
              <span className="block font-medium">
                Show it only to my opted-in customers ({consentedContacts.toLocaleString('en-IN')}{' '}
                contacts)
              </span>
              <span className="mt-0.5 block text-fg-muted">{AD_AUDIENCE_NOTICE}</span>
              <span className="mt-0.5 block text-fg-muted" data-testid="audience-sync-notice">
                {AD_AUDIENCE_SYNC_NOTICE}
              </span>
            </span>
          </label>
        </fieldset>

        <fieldset>
          <legend className="text-sm font-medium">After approval</legend>
          <div className="mt-2 space-y-2 text-sm">
            <label className="flex gap-2">
              <input
                type="radio"
                name="launchAs"
                value="PAUSED"
                defaultChecked={(v?.launchAs ?? initial.launchAs) === 'PAUSED'}
              />
              Create it paused on Meta. I turn it on myself (here or in Ads Manager).
            </label>
            <label className="flex gap-2">
              <input
                type="radio"
                name="launchAs"
                value="ACTIVE"
                defaultChecked={(v?.launchAs ?? initial.launchAs) === 'ACTIVE'}
              />
              Start it right away (Meta reviews it first, usually within a day).
            </label>
          </div>
        </fieldset>
      </fieldset>
      <ErrorText state={state} />
      <Saved state={state} text="Saved as a draft." />
      {!disabled ? (
        <button type="submit" disabled={pending} className={primaryBtn}>
          {pending ? 'Please wait…' : submitLabel}
        </button>
      ) : null}
    </form>
  );
}

// ---------------------------------------------------------------------------
// Approval
// ---------------------------------------------------------------------------

/** Owner/admin: type the most it can spend to approve; or send it back with a note. */
export function PromotionApproval({
  approve,
  reject,
  maxSpend,
  retry,
}: {
  approve: Action;
  reject: Action | null;
  maxSpend: number;
  retry: boolean;
}) {
  const [aState, approveAction, approving] = useActionState(approve, {});
  const [rState, rejectAction, rejecting] = useActionState(reject ?? (async () => ({})), {});
  const [open, setOpen] = useState(false);
  return (
    <div className="space-y-4" data-testid="promotion-approval">
      <form action={approveAction} className="space-y-3">
        <div className="max-w-sm">
          <label htmlFor="promo-confirm" className="block text-sm font-medium">
            This can spend up to {rupees(maxSpend)} from your Meta ad account. Type {maxSpend} to
            approve.
          </label>
          <input
            id="promo-confirm"
            name="confirm"
            inputMode="numeric"
            autoComplete="off"
            required
            className={inputCls}
          />
        </div>
        <ErrorText state={aState} />
        <button type="submit" disabled={approving} className={primaryBtn}>
          {approving
            ? 'Creating on Meta…'
            : retry
              ? 'Approve again and finish'
              : 'Approve and create the ad'}
        </button>
      </form>
      {reject ? (
        open ? (
          <form action={rejectAction} className="space-y-3">
            <div>
              <label htmlFor="promo-note" className="block text-sm font-medium">
                What should change?
              </label>
              <textarea
                id="promo-note"
                name="note"
                required
                maxLength={500}
                rows={3}
                className={`${inputCls} py-2`}
              />
            </div>
            <ErrorText state={rState} />
            <button type="submit" disabled={rejecting} className={secondaryBtn}>
              {rejecting ? 'Please wait…' : 'Send back'}
            </button>
          </form>
        ) : (
          <button type="button" onClick={() => setOpen(true)} className={secondaryBtn}>
            Send back with a note
          </button>
        )
      ) : null}
    </div>
  );
}
