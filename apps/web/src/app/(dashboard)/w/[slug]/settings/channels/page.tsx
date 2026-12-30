import type { Metadata } from 'next';
import Link from 'next/link';
import {
  BadgeCheck,
  Gauge,
  History,
  Megaphone,
  MessageCircle,
  Signal,
  Smartphone,
  Webhook,
} from 'lucide-react';
import {
  billingCurrencyState,
  can,
  COEXISTENCE_LIMITS,
  MM_API_NEW_ACCOUNT_DEADLINE,
  MM_API_SUNSET,
  daysUntilInrDeadline,
  FREE_SERVICE_MESSAGES_PER_MONTH,
  serviceUsage,
} from '@nudgely/core';
import { resendConfigured } from '@nudgely/adapters';
import {
  getCallingSetup,
  getEmailSettings,
  listCatalogLinks,
  listChannelAccounts,
  listEmailSenders,
  listRcsAgents,
  listSmsSenders,
  recentRcs,
  recentSms,
  type ChannelAccount,
  type CatalogLink,
} from '@nudgely/db';
import { addSandboxChannelAction } from '@/app/campaign-actions';
import {
  checkChannelAction,
  completeSignupAction,
  connectWhatsAppAction,
  disconnectChannelAction,
  requestMarketingMessagesAction,
  setMarketingRouteAction,
  signupAbandonedAction,
} from '@/app/channel-actions';
import { saveCallingSettingsAction } from '@/app/call-actions';
import { CallingSettingsCard } from '@/components/calling-settings';
import { CatalogPanel } from '@/components/catalog-panel';
import { EmbeddedSignup } from '@/components/embedded-signup';
import { CheckChannelButton, ConnectWhatsAppForm, CopyField } from '@/components/channel-forms';
import { EmailChannelSection } from '@/components/email-channel';
import { RcsChannelSection } from '@/components/rcs-channel';
import { SmsChannelSection } from '@/components/sms-channel';
import { ActionButton } from '@/components/forms';
import { TopBar } from '@/components/top-bar';
import { appPool } from '@/lib/db';
import { sandboxChannelEnabled } from '@/lib/flags';
import { requireMembership } from '@/lib/session';
import { embeddedSignupConfig, metaWebhookSetup } from '@/lib/whatsapp';

export const metadata: Metadata = { title: 'Channels' };

const STATUS: Record<string, { label: string; dot: string; text: string }> = {
  pending: { label: 'Setting up', dot: 'bg-info', text: 'text-info' },
  active: { label: 'Connected', dot: 'bg-success', text: 'text-success' },
  restricted: { label: 'Restricted by Meta', dot: 'bg-warning', text: 'text-warning' },
  disconnected: { label: 'Disconnected', dot: 'bg-fg-muted', text: 'text-fg-muted' },
  error: { label: 'Needs attention', dot: 'bg-danger', text: 'text-danger' },
};

const QUALITY: Record<string, { label: string; cls: string; hint: string }> = {
  GREEN: {
    label: 'High',
    cls: 'bg-success-bg text-success',
    hint: 'Customers are happy with your messages.',
  },
  YELLOW: {
    label: 'Medium',
    cls: 'bg-warning-bg text-warning',
    hint: 'Some customers blocked or reported you. Send fewer promotions for a few days.',
  },
  RED: {
    label: 'Low',
    cls: 'bg-danger-bg text-danger',
    hint: 'Many blocks or reports. Meta may lower your limit: pause marketing and review your templates.',
  },
};

function tierLabel(tier: string | null): string | null {
  if (!tier) return null;
  const m = /TIER_(\d+)(K?)/i.exec(tier);
  if (m) return `${(Number(m[1]) * (m[2] ? 1000 : 1)).toLocaleString('en-IN')} customers a day`;
  if (/UNLIMITED/i.test(tier)) return 'No daily limit';
  return tier;
}

const ERRORS: Record<string, string> = {
  auth_expired:
    'Meta stopped accepting the access token. Reconnect the number with a new permanent token.',
  webhook_subscribe_failed:
    'We could not subscribe to this number’s updates. Check the webhook settings below, then press Check now.',
};

function relative(d: Date | null): string {
  if (!d) return 'never';
  const mins = Math.round((Date.now() - d.getTime()) / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins} min ago`;
  const h = Math.round(mins / 60);
  return h < 24 ? `${h} h ago` : d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short' });
}

const SYNC: Record<string, string> = {
  pending: 'Asking Meta…',
  requested: 'Requested, waiting for Meta',
  importing: 'Importing',
  done: 'Imported',
  declined: 'Not shared (declined in the app)',
  failed: 'Meta refused the request',
  expired: 'Not requested in time (24-hour limit)',
};

function AppSyncPanel({ a }: { a: ChannelAccount }) {
  const c = a.coexistence;
  if (!c) return null;
  const pct = c.history === 'done' ? 100 : (c.historyProgress ?? 0);
  return (
    <div
      className="mt-3 rounded-md border border-[#25D366]/40 bg-[#25D366]/5 p-3"
      data-testid="coexistence-panel"
    >
      <p className="flex items-center gap-1.5 text-sm font-semibold">
        <Smartphone aria-hidden className="size-4 text-[#128C7E]" /> Also on the WhatsApp Business
        app
      </p>
      <p className="mt-1 text-xs text-fg-muted">
        Replies you type in the app show up in the inbox, and the AI assistant stays quiet in that
        chat for 2 hours.
      </p>
      <dl className="mt-3 grid gap-2 text-sm sm:grid-cols-2">
        <div>
          <dt className="text-xs font-medium text-fg-muted">Contacts from the app</dt>
          <dd data-testid="coex-contacts">
            {SYNC[c.contacts ?? 'pending']} · {c.contactsImported.toLocaleString('en-IN')} added
          </dd>
        </div>
        <div>
          <dt className="flex items-center gap-1 text-xs font-medium text-fg-muted">
            <History aria-hidden className="size-3.5" /> Chat history (up to 6 months)
          </dt>
          <dd data-testid="coex-history">
            {SYNC[c.history ?? 'pending']} · {c.messagesImported.toLocaleString('en-IN')} messages
          </dd>
          {c.history === 'importing' || c.history === 'done' ? (
            <div
              className="mt-1 h-1.5 overflow-hidden rounded-full bg-border"
              role="progressbar"
              aria-label="History imported"
              aria-valuenow={pct}
              aria-valuemin={0}
              aria-valuemax={100}
            >
              <div className="h-full bg-[#25D366]" style={{ width: `${pct}%` }} />
            </div>
          ) : null}
        </div>
      </dl>
      <p className="mt-2 text-xs text-fg-muted">
        Imported contacts have no marketing consent: send them promotions only after they opt in.
      </p>
      <details className="mt-2 text-xs text-fg-muted">
        <summary className="cursor-pointer font-medium">What changes in the app</summary>
        <ul className="mt-1 list-disc space-y-0.5 pl-4">
          {COEXISTENCE_LIMITS.map((l) => (
            <li key={l}>{l}</li>
          ))}
        </ul>
      </details>
    </div>
  );
}

const MM_STATUS: Record<string, { label: string; cls: string; body: string }> = {
  onboarded: {
    label: 'On',
    cls: 'bg-success-bg text-success',
    body: 'Your marketing templates go through Meta’s Marketing Messages API: Meta picks the best time to deliver them to the people most likely to read and tap.',
  },
  requested: {
    label: 'Waiting for you in Meta',
    cls: 'bg-info-bg text-info',
    body: 'We asked Meta to switch it on. Open WhatsApp Manager → Overview → Alerts and accept the Marketing Messages API terms. Until then marketing goes out on the normal route.',
  },
  eligible: {
    label: 'Not on yet',
    cls: 'bg-warning-bg text-warning',
    body: 'Your account can use it. Until you accept Meta’s terms, marketing still goes out on the normal route.',
  },
  not_eligible: {
    label: 'Not available',
    cls: 'bg-surface-2 text-fg-muted',
    body: 'Meta says this account cannot use it yet. Marketing goes out on the normal route.',
  },
  unknown: {
    label: 'Not checked yet',
    cls: 'bg-surface-2 text-fg-muted',
    body: 'Press Check now to ask Meta. Until it is on, marketing goes out on the normal route.',
  },
};

function fmtDate(iso: string): string {
  return new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-IN', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  });
}

function MarketingApiPanel({
  a,
  slug,
  canManage,
}: {
  a: ChannelAccount;
  slug: string;
  canManage: boolean;
}) {
  const m = a.marketing;
  const st = MM_STATUS[m.status] ?? MM_STATUS.unknown!;
  // The route in force: a stored Cloud API choice that Meta no longer allows reads as the MM API.
  const cloud = m.effectiveRoute === 'cloud_api';
  return (
    <div className="mt-3 rounded-md border border-border p-3" data-testid="mm-api-panel">
      <div className="flex flex-wrap items-center gap-2">
        <Megaphone aria-hidden className="size-4 text-primary" />
        <p className="flex-1 text-sm font-semibold">Marketing Messages API</p>
        <span
          className={`rounded-full px-2 py-0.5 text-xs font-semibold ${cloud ? 'bg-surface-2 text-fg-muted' : st.cls}`}
          data-testid="mm-status"
        >
          {cloud ? 'Switched off for this number' : st.label}
        </span>
      </div>
      <p className="mt-1 text-xs text-fg-muted">
        {cloud ? 'Marketing templates from this number go out on the plain Cloud API.' : st.body}
      </p>
      {m.warning ? (
        <p
          role="alert"
          className="mt-2 rounded-md bg-warning-bg p-2 text-xs text-warning"
          data-testid="mm-warning"
        >
          {m.warning}
        </p>
      ) : null}
      {m.sent30d > 0 ? (
        <p className="mt-2 text-xs" data-testid="mm-usage">
          Last 30 days: {m.viaApi30d.toLocaleString('en-IN')} of {m.sent30d.toLocaleString('en-IN')}{' '}
          marketing messages went through the API.
        </p>
      ) : null}
      <p className="mt-2 text-xs text-fg-muted">
        Meta requires it: WhatsApp accounts created from {fmtDate(MM_API_NEW_ACCOUNT_DEADLINE)}{' '}
        cannot send marketing any other way, and from {fmtDate(MM_API_SUNSET)} nobody can. Service,
        order and login messages are not affected.
      </p>
      {canManage ? (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          {!cloud && m.status !== 'onboarded' && m.status !== 'not_eligible' && m.canRequest ? (
            <ActionButton
              action={requestMarketingMessagesAction.bind(null, slug, a.id)}
              label={m.status === 'requested' ? 'Ask Meta again' : 'Turn on'}
            />
          ) : null}
          {cloud || !m.cloudApiBlocked ? (
            <ActionButton
              action={setMarketingRouteAction.bind(
                null,
                slug,
                a.id,
                cloud ? 'mm_api' : 'cloud_api',
              )}
              label={cloud ? 'Use the Marketing Messages API' : 'Use the plain Cloud API instead'}
              {...(cloud
                ? {}
                : {
                    confirmText: `Send this number’s marketing on the plain Cloud API? It stops working for new accounts from ${fmtDate(MM_API_NEW_ACCOUNT_DEADLINE)} and for everyone from ${fmtDate(MM_API_SUNSET)}.`,
                  })}
            />
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function NumberCard({
  a,
  slug,
  canManage,
  catalog,
}: {
  a: ChannelAccount;
  slug: string;
  canManage: boolean;
  catalog?: CatalogLink | undefined;
}) {
  const st = STATUS[a.status] ?? STATUS.pending!;
  const q = a.qualityRating ? QUALITY[a.qualityRating.toUpperCase()] : undefined;
  const tier = tierLabel(a.messagingLimitTier);
  const billing = a.provider === 'meta_cloud' ? billingCurrencyState(a.billingCurrency) : 'ok';
  const days = daysUntilInrDeadline();
  const usage = serviceUsage(a.serviceRepliesThisMonth);
  return (
    <li className="rounded-lg border border-border bg-bg p-4" data-testid="channel-card">
      <div className="flex flex-wrap items-start gap-3">
        <span className="grid size-11 place-items-center rounded-full bg-[#25D366]/15 text-[#128C7E]">
          <MessageCircle aria-hidden className="size-5" />
        </span>
        <div className="min-w-0 flex-1">
          <p className="font-semibold">
            {a.displayName}
            {a.sandbox ? (
              <span className="ml-2 rounded-full bg-warning-bg px-2 py-0.5 text-xs font-medium text-warning">
                Test number
              </span>
            ) : null}
          </p>
          <p className="text-sm text-fg-muted">{a.phone ?? '—'}</p>
        </div>
        <span className={`inline-flex items-center gap-1.5 text-sm font-medium ${st.text}`}>
          <span
            aria-hidden
            className={`size-2 rounded-full ${st.dot} ${a.status === 'active' ? 'animate-pulse' : ''}`}
          />
          {st.label}
        </span>
      </div>
      {a.status !== 'disconnected' ? (
        <dl className="mt-4 grid gap-3 sm:grid-cols-3">
          <div className="rounded-md bg-surface-2 p-3">
            <dt className="flex items-center gap-1 text-xs font-medium text-fg-muted">
              <Signal aria-hidden className="size-3.5" /> Quality
            </dt>
            <dd className="mt-1">
              {q ? (
                <span className={`rounded-full px-2 py-0.5 text-sm font-semibold ${q.cls}`}>
                  {q.label}
                </span>
              ) : (
                <span className="text-sm">—</span>
              )}
              {q ? <span className="mt-1 block text-xs text-fg-muted">{q.hint}</span> : null}
            </dd>
          </div>
          <div className="rounded-md bg-surface-2 p-3">
            <dt className="flex items-center gap-1 text-xs font-medium text-fg-muted">
              <Gauge aria-hidden className="size-3.5" /> Daily limit
            </dt>
            <dd className="mt-1 text-sm font-semibold">{tier ?? '—'}</dd>
            <dd className="text-xs text-fg-muted">
              New customers you can start chats with in 24 hours. Meta sets it for your whole
              business portfolio, so every number in it shares this limit. It grows as you send good
              messages.
            </dd>
          </div>
          <div className="rounded-md bg-surface-2 p-3">
            <dt className="text-xs font-medium text-fg-muted">Last checked</dt>
            <dd className="mt-1 text-sm font-semibold">
              {a.sandbox ? 'Simulated' : relative(a.lastCheckAt)}
            </dd>
            <dd className="text-xs text-fg-muted">
              {a.sandbox
                ? 'Nothing is sent from a test number.'
                : 'Checked every hour, and on every Meta update.'}
            </dd>
          </div>
        </dl>
      ) : null}
      {a.status !== 'disconnected' ? (
        <div className="mt-3 rounded-md bg-surface-2 p-3" data-testid="service-usage">
          <div className="flex flex-wrap items-baseline justify-between gap-2 text-sm">
            <span className="font-medium">Free customer-care replies this month</span>
            <span className="tabular-nums text-fg-muted">
              {usage.free.toLocaleString('en-IN')} /{' '}
              {FREE_SERVICE_MESSAGES_PER_MONTH.toLocaleString('en-IN')}
            </span>
          </div>
          <div
            className="mt-2 h-2 overflow-hidden rounded-full bg-border"
            role="progressbar"
            aria-label="Free replies used"
            aria-valuenow={usage.percent}
            aria-valuemin={0}
            aria-valuemax={100}
          >
            <div
              className={`h-full ${usage.percent >= 90 ? 'bg-warning' : 'bg-primary'}`}
              style={{ width: `${usage.percent}%` }}
            />
          </div>
          <p className="mt-2 text-xs text-fg-muted">
            {usage.charged > 0
              ? `${usage.charged.toLocaleString('en-IN')} replies over the free 1,000 are charged by Meta at the utility rate.`
              : 'Team, AI and confirmation replies inside the 24-hour window are free up to 1,000 a month per number; after that Meta charges the utility rate.'}
          </p>
        </div>
      ) : null}
      {a.status !== 'disconnected' ? <AppSyncPanel a={a} /> : null}
      {a.status !== 'disconnected' && a.provider === 'meta_cloud' ? (
        <MarketingApiPanel a={a} slug={slug} canManage={canManage} />
      ) : null}
      {catalog ? (
        <CatalogPanel
          slug={slug}
          accountId={a.id}
          canManage={canManage}
          link={{
            catalogId: catalog.catalogId,
            catalogName: catalog.catalogName,
            cartEnabled: catalog.cartEnabled,
            catalogVisible: catalog.catalogVisible,
            syncedAt: catalog.syncedAt?.toISOString() ?? null,
            syncError: catalog.syncError,
            products: catalog.products,
          }}
        />
      ) : null}
      {billing !== 'ok' && a.status !== 'disconnected' ? (
        <div
          role="alert"
          data-testid="inr-billing"
          className={`mt-3 rounded-md p-3 text-sm ${billing === 'not_inr' ? 'bg-danger-bg text-danger' : 'bg-warning-bg text-warning'}`}
        >
          <p className="font-semibold">
            {billing === 'not_inr'
              ? `This WhatsApp account is billed in ${a.billingCurrency}, not rupees.`
              : 'We could not read this account’s billing currency yet.'}
          </p>
          <p className="mt-1">
            Meta stops delivering messages from Indian WhatsApp accounts that are not billed in INR
            from 1 January 2027{days > 0 ? ` (${days} days left)` : ''}. Open Meta Business Settings
            → WhatsApp accounts → Payment settings, and move the account to INR billing. Then press
            “Check now”.
          </p>
        </div>
      ) : null}
      {a.lastError && ERRORS[a.lastError] && a.status !== 'disconnected' ? (
        <p role="alert" className="mt-3 rounded-md bg-danger-bg p-3 text-sm text-danger">
          {ERRORS[a.lastError]}
        </p>
      ) : null}
      {canManage && a.status !== 'disconnected' ? (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          {a.provider === 'meta_cloud' ? (
            <CheckChannelButton action={checkChannelAction.bind(null, slug, a.id)} />
          ) : null}
          {!a.sandbox ? (
            <ActionButton
              action={disconnectChannelAction.bind(null, slug, a.id)}
              label="Disconnect"
              tone="danger"
              confirmText={`Disconnect ${a.phone ?? 'this number'}? Campaigns and journeys using it stop sending until you connect a number again.`}
            />
          ) : null}
        </div>
      ) : null}
    </li>
  );
}

export default async function ChannelsPage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<{ connected?: string }>;
}) {
  const { slug } = await params;
  const justConnected = (await searchParams).connected === '1';
  const { user, membership } = await requireMembership(slug);
  const actor = { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
  if (!can(membership.role, 'channels.read'))
    return (
      <>
        <TopBar title="Channels" />
        <main className="p-4 lg:p-6">
          <p className="text-fg-muted">Your role cannot see channel settings.</p>
        </main>
      </>
    );
  const accounts = await listChannelAccounts(appPool(), actor);
  const catalogs = new Map((await listCatalogLinks(appPool(), actor)).map((c) => [c.accountId, c]));
  const canManage = can(membership.role, 'channels.manage');
  const [emailSenders, emailSettings, smsSenders, smsRecent, rcsAgents, rcsRecent] =
    await Promise.all([
      listEmailSenders(appPool(), actor),
      getEmailSettings(appPool(), actor),
      listSmsSenders(appPool(), actor),
      recentSms(appPool(), actor, 10),
      listRcsAgents(appPool(), actor),
      recentRcs(appPool(), actor, 10),
    ]);
  const ingressBase =
    (process.env.INGRESS_PUBLIC_URL || process.env.LINK_BASE_URL || '').replace(/\/+$/, '') || null;
  const whatsapp = accounts.filter((a) => a.channel === 'whatsapp');
  const live = whatsapp.filter((a) => a.status !== 'disconnected');
  const realLive = live.filter((a) => !a.sandbox);
  const offerSandbox =
    sandboxChannelEnabled() &&
    canManage &&
    !accounts.some((a) => a.sandbox) &&
    realLive.length === 0;
  const hook = metaWebhookSetup();
  const calling = live.length ? await getCallingSetup(appPool(), actor).catch(() => null) : null;
  const signup = embeddedSignupConfig();

  return (
    <>
      <TopBar title="Channels" />
      <main className="max-w-5xl space-y-6 p-4 lg:p-6">
        <section
          aria-labelledby="wa-title"
          className="overflow-hidden rounded-xl border border-border bg-surface shadow-sm"
        >
          <div className="flex flex-wrap items-center gap-3 border-b border-border bg-gradient-to-r from-[#25D366]/10 to-transparent p-5">
            <span className="grid size-10 place-items-center rounded-lg bg-[#25D366] text-white shadow-sm">
              <MessageCircle aria-hidden className="size-5" />
            </span>
            <div className="flex-1">
              <h2 id="wa-title" className="text-h3 font-semibold">
                WhatsApp
              </h2>
              <p className="text-sm text-fg-muted">
                {realLive.length
                  ? 'Your number is live. Messages go out through Meta’s official WhatsApp Business API.'
                  : 'Connect your WhatsApp Business number to send campaigns, journeys and replies.'}
              </p>
            </div>
            <Link
              href={`/w/${slug}/settings/channels/blue-tick`}
              className="inline-flex items-center gap-1.5 rounded-full border border-border bg-bg px-3 py-1.5 text-sm hover:bg-surface-2"
            >
              <BadgeCheck aria-hidden className="size-4 text-info" />
              Blue tick guide
            </Link>
          </div>
          <div className="space-y-5 p-5">
            {justConnected && realLive.length ? (
              <div
                role="status"
                className="flex items-start gap-3 rounded-lg border border-success bg-success-bg p-4"
              >
                <span className="grid size-9 shrink-0 place-items-center rounded-full bg-success text-lg text-white">
                  ✓
                </span>
                <div className="flex-1">
                  <p className="font-semibold">Your WhatsApp number is connected 🎉</p>
                  <p className="mt-1 text-sm text-fg-muted">
                    Next: set up the webhook below so you see deliveries and replies, then submit
                    your templates. Meta usually approves them within minutes to a few hours.
                  </p>
                </div>
                <Link
                  href={`/w/${slug}/journeys`}
                  className="min-h-9 shrink-0 rounded-md bg-primary px-3 py-2 text-sm font-semibold text-primary-fg hover:bg-primary-hover"
                >
                  Set up a journey
                </Link>
              </div>
            ) : null}
            {whatsapp.length ? (
              <ul className="space-y-3">
                {whatsapp.map((a) => (
                  <NumberCard
                    key={a.id}
                    a={a}
                    slug={slug}
                    canManage={canManage}
                    catalog={catalogs.get(a.id)}
                  />
                ))}
              </ul>
            ) : null}
            {canManage && realLive.length === 0 ? (
              <div>
                <h3 className="mb-3 font-semibold">Connect your WhatsApp Business number</h3>
                {signup ? (
                  <>
                    <EmbeddedSignup
                      config={signup}
                      complete={completeSignupAction.bind(null, slug)}
                      abandoned={signupAbandonedAction.bind(null, slug)}
                    />
                    <details className="mt-4">
                      <summary className="cursor-pointer text-sm font-medium text-fg-muted">
                        Already have a Meta app and token? Connect by hand
                      </summary>
                      <div className="mt-3">
                        <ConnectWhatsAppForm action={connectWhatsAppAction.bind(null, slug)} />
                      </div>
                    </details>
                  </>
                ) : (
                  <ConnectWhatsAppForm action={connectWhatsAppAction.bind(null, slug)} />
                )}
              </div>
            ) : null}
            {!canManage && whatsapp.length === 0 ? (
              <p className="text-sm text-fg-muted">
                No number yet. An owner or admin can connect one here.
              </p>
            ) : null}
            {offerSandbox ? (
              <div className="flex flex-wrap items-center gap-3 rounded-lg border border-dashed border-border p-3 text-sm">
                <p className="flex-1 text-fg-muted">
                  Just exploring? A test number sends nothing: templates are approved instantly and
                  messages are marked delivered.
                </p>
                <ActionButton
                  action={addSandboxChannelAction.bind(null, slug)}
                  label="Add test number"
                />
              </div>
            ) : null}
          </div>
        </section>

        {calling ? (
          <CallingSettingsCard
            setup={calling}
            canManage={canManage}
            save={saveCallingSettingsAction.bind(null, slug)}
            testPhoneHref={
              sandboxChannelEnabled() && calling.provider === 'sandbox'
                ? `/w/${slug}/settings/channels/test-phone`
                : null
            }
          />
        ) : null}

        {canManage ? (
          <section
            aria-labelledby="hook-title"
            className="rounded-xl border border-border bg-surface p-5 shadow-sm"
          >
            <div className="flex items-center gap-2">
              <Webhook aria-hidden className="size-5 text-primary" />
              <h2 id="hook-title" className="text-h3 font-semibold">
                Delivery updates and replies
              </h2>
            </div>
            <p className="mt-1 text-sm text-fg-muted">
              In your Meta app, open <strong>WhatsApp → Configuration → Webhook</strong>, paste
              these two values, and subscribe to the <code className="text-xs">messages</code>,{' '}
              <code className="text-xs">message_template_status_update</code>,{' '}
              <code className="text-xs">phone_number_quality_update</code> and{' '}
              <code className="text-xs">account_update</code> fields (plus{' '}
              <code className="text-xs">smb_message_echoes</code>,{' '}
              <code className="text-xs">history</code> and{' '}
              <code className="text-xs">smb_app_state_sync</code> for numbers kept on the WhatsApp
              Business app). Without this, you won’t see delivered, read or replies.
            </p>
            {hook.url && hook.verifyToken ? (
              <div className="mt-4 grid gap-3 sm:grid-cols-2">
                <CopyField label="Callback URL" value={hook.url} testId="wa-callback-url" />
                <CopyField label="Verify token" value={hook.verifyToken} testId="wa-verify-token" />
              </div>
            ) : (
              <p className="mt-3 rounded-md bg-warning-bg p-3 text-sm text-warning">
                This server isn’t set up for Meta webhooks yet. Set <code>INGRESS_PUBLIC_URL</code>,{' '}
                <code>META_APP_SECRET</code> and <code>META_WEBHOOK_VERIFY_TOKEN</code> (see the
                deploy guide), then reload this page.
              </p>
            )}
          </section>
        ) : null}

        <EmailChannelSection
          slug={slug}
          senders={emailSenders}
          settings={emailSettings}
          canManage={canManage}
          configured={resendConfigured()}
          sandboxEnabled={sandboxChannelEnabled()}
        />

        <SmsChannelSection
          slug={slug}
          senders={smsSenders}
          recent={smsRecent}
          canManage={canManage}
          sandboxEnabled={sandboxChannelEnabled()}
          ingressBase={ingressBase}
        />

        <RcsChannelSection
          slug={slug}
          agents={rcsAgents}
          recent={rcsRecent}
          canManage={canManage}
          sandboxEnabled={sandboxChannelEnabled()}
          ingressBase={ingressBase}
        />
      </main>
    </>
  );
}
