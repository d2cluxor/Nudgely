import type { Metadata } from 'next';
import Link from 'next/link';
import {
  BadgeCheck,
  CheckCircle2,
  Circle,
  CircleAlert,
  Clock,
  MessageCircle,
  PartyPopper,
  ShieldCheck,
  Store,
  Workflow,
} from 'lucide-react';
import {
  messagingLimitLabel,
  qualityLabel,
  SETUP_STEP_SHORT,
  SETUP_STEPS,
  type SetupStepKey,
} from '@nudgely/core';
import { getOnboarding } from '@nudgely/db';
import { addSandboxChannelAction } from '@/app/campaign-actions';
import {
  checkChannelAction,
  completeSignupAction,
  connectWhatsAppAction,
  signupAbandonedAction,
} from '@/app/channel-actions';
import { EmbeddedSignup } from '@/components/embedded-signup';
import { embeddedSignupConfig } from '@/lib/whatsapp';
import {
  armJourneyAction,
  enableOrderUpdatesAction,
  publishNoticeSetupAction,
  quickStartAction,
} from '@/app/setup-actions';
import { connectTestStoreAction, sendTestEventAction } from '@/app/store-actions';
import { AutoRefresh } from '@/components/auto-refresh';
import { CheckChannelButton, ConnectWhatsAppForm } from '@/components/channel-forms';
import { ActionButton } from '@/components/forms';
import { NoticeSetupForm, QuickStartForm } from '@/components/setup-forms';
import { ShopifyConnectForm } from '@/components/shopify-card';
import { TestEventForm } from '@/components/store-forms';
import { TemplateStatusBadge } from '@/components/template-status';
import { TopBar } from '@/components/top-bar';
import { appPool } from '@/lib/db';
import { sandboxChannelEnabled } from '@/lib/flags';
import { SHOPIFY_ERRORS, shopifyAppConfigured } from '@/lib/shopify';
import { requireMembership } from '@/lib/session';

export const metadata: Metadata = { title: 'Set up Nudgely' };
export const dynamic = 'force-dynamic';

const STEP: Record<SetupStepKey, { title: string; icon: typeof Store }> = {
  store: { title: 'Connect your Shopify store', icon: Store },
  whatsapp: {
    title: 'Connect your WhatsApp number',
    icon: MessageCircle,
  },
  notice: { title: 'Publish your consent notice', icon: ShieldCheck },
  journey: { title: 'Choose your first journey', icon: Workflow },
  approval: { title: 'Meta approves your messages', icon: BadgeCheck },
  live: { title: 'First message delivered', icon: PartyPopper },
};

const timeFmt = new Intl.DateTimeFormat('en-IN', {
  dateStyle: 'medium',
  timeStyle: 'short',
  timeZone: 'Asia/Kolkata',
});
const btn = 'inline-flex min-h-10 items-center rounded-md px-4 text-sm font-semibold';

export default async function SetupPage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<{ step?: string; shopify_error?: string; connected?: string }>;
}) {
  const { slug } = await params;
  const q = await searchParams;
  const { user, membership } = await requireMembership(slug);
  const actor = { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
  const o = await getOnboarding(appPool(), actor, q.step);
  const W = `/w/${slug}`;
  const sandbox = sandboxChannelEnabled();
  const configured = shopifyAppConfigured();
  const idx = SETUP_STEPS.indexOf(o.current);
  const prev = SETUP_STEPS[idx - 1];
  const next = SETUP_STEPS[idx + 1];
  const waiting =
    (o.current === 'approval' && o.facts.journey && !o.facts.live) ||
    (o.current === 'live' && !o.facts.delivered && o.facts.live);
  const pct = Math.round((o.doneCount / SETUP_STEPS.length) * 100);

  return (
    <>
      <TopBar title="Set up Nudgely" />
      {waiting ? <AutoRefresh seconds={10} /> : null}
      <main className="max-w-6xl p-4 lg:p-6">
        <div className="grid gap-6 lg:grid-cols-[260px_1fr]">
          <nav aria-label="Setup steps" className="space-y-3">
            <div>
              <p className="text-sm font-medium">
                {o.doneCount} of {SETUP_STEPS.length} done
              </p>
              <div
                role="progressbar"
                aria-label="Setup progress"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={pct}
                className="mt-1 h-2 overflow-hidden rounded-full bg-surface-2"
              >
                <div
                  className="h-full rounded-full bg-primary transition-all"
                  style={{ width: `${pct}%` }}
                />
              </div>
            </div>
            <ol className="space-y-1">
              {SETUP_STEPS.map((k, i) => {
                const s = o.states[k];
                const done = s === 'done' || (s === 'current' && stepDone(o.facts, k));
                return (
                  <li key={k}>
                    <Link
                      href={`${W}/setup?step=${k}`}
                      aria-current={s === 'current' ? 'step' : undefined}
                      data-testid={`step-${k}`}
                      data-done={done ? 'true' : 'false'}
                      className={`flex min-h-11 items-center gap-3 rounded-md px-3 text-sm ${
                        s === 'current'
                          ? 'bg-primary/10 font-semibold text-fg'
                          : 'text-fg-muted hover:bg-surface-2'
                      }`}
                    >
                      {done ? (
                        <CheckCircle2 aria-hidden className="size-5 shrink-0 text-success" />
                      ) : (
                        <span className="flex size-5 shrink-0 items-center justify-center rounded-full border border-border-input text-xs">
                          {i + 1}
                        </span>
                      )}
                      {SETUP_STEP_SHORT[k]}
                      <span className="sr-only">{done ? ' (done)' : ''}</span>
                    </Link>
                  </li>
                );
              })}
            </ol>
            <p className="px-3 text-xs text-fg-subtle">
              You can leave and come back: progress is saved.{' '}
              <Link href={W} className="text-primary hover:underline">
                Go to Home
              </Link>
            </p>
          </nav>

          <section
            aria-labelledby="step-title"
            className="rounded-xl border border-border bg-surface p-5 shadow-sm lg:p-6"
          >
            <p className="text-xs font-medium uppercase tracking-wide text-fg-subtle">
              Step {idx + 1} of {SETUP_STEPS.length}
            </p>
            <h2 id="step-title" className="mt-1 flex items-center gap-2 text-h3 font-semibold">
              {(() => {
                const Icon = STEP[o.current].icon;
                return <Icon aria-hidden className="size-6 text-primary" />;
              })()}
              {STEP[o.current].title}
            </h2>

            <div className="mt-4 space-y-4">
              {o.current === 'store' ? (
                <>
                  <p className="text-fg-muted">
                    Orders, carts and customers start your WhatsApp journeys: a COD order gets a
                    confirmation, a left cart gets a reminder.
                  </p>
                  {q.shopify_error ? (
                    <p
                      role="alert"
                      className="flex gap-2 rounded-md border border-danger bg-danger-bg p-3 text-sm"
                    >
                      <CircleAlert aria-hidden className="size-5 shrink-0 text-danger" />
                      {SHOPIFY_ERRORS[q.shopify_error] ?? SHOPIFY_ERRORS.failed}
                    </p>
                  ) : null}
                  {o.store && o.facts.store ? (
                    <Done>
                      {o.store.name ?? o.store.shopDomain} is connected
                      {o.store.test ? ' (test store)' : ''}. Past orders and customers import in the
                      background.
                    </Done>
                  ) : o.can.store ? (
                    <>
                      {configured ? (
                        <ShopifyConnectForm slug={slug} configured={configured} from="setup" />
                      ) : (
                        <p className="text-sm text-fg-muted">
                          The Shopify app is not configured on this server yet.
                        </p>
                      )}
                      {sandbox ? (
                        <div className="rounded-md bg-surface-2 p-3 text-sm">
                          <p className="mb-2 text-fg-muted">
                            Just trying it out? Use a test store: you make up orders and carts.
                          </p>
                          <ActionButton
                            action={connectTestStoreAction.bind(null, slug)}
                            label="Use a test store"
                          />
                        </div>
                      ) : null}
                      <p className="text-sm text-fg-subtle">
                        No Shopify? You can skip this and start with the welcome journey for
                        WhatsApp subscribers.
                      </p>
                    </>
                  ) : (
                    <NoRole />
                  )}
                </>
              ) : null}

              {o.current === 'whatsapp' ? (
                <>
                  <p className="text-fg-muted">
                    The number your customers get messages from. It needs a WhatsApp Business
                    account in Meta; customers see your business name, and a blue tick once Meta
                    verifies you.
                  </p>
                  {o.whatsapp && o.facts.whatsapp ? (
                    <div
                      className="space-y-3 rounded-lg border border-border bg-bg p-4"
                      data-testid="number-status"
                    >
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-semibold">{o.whatsapp.name}</span>
                        <span className="text-sm text-fg-muted">{o.whatsapp.phone}</span>
                        <span className="rounded-full bg-success-bg px-2 text-xs font-medium text-success">
                          Connected
                        </span>
                        {o.whatsapp.sandbox ? (
                          <span className="rounded-full bg-warning-bg px-2 text-xs text-warning">
                            Test number
                          </span>
                        ) : null}
                      </div>
                      <dl className="grid gap-2 text-sm sm:grid-cols-3">
                        <Fact label="Quality (from Meta)">
                          {qualityLabel(o.whatsapp.qualityRating)?.label ?? 'Not rated yet'}
                        </Fact>
                        <Fact label="Daily limit">
                          {messagingLimitLabel(o.whatsapp.messagingLimitTier) ??
                            'Starts at 250 new customers a day'}
                        </Fact>
                        <Fact label="Last checked">
                          {o.whatsapp.lastCheckAt
                            ? timeFmt.format(o.whatsapp.lastCheckAt)
                            : 'Not yet'}
                        </Fact>
                      </dl>
                      {o.whatsapp.lastError ? (
                        <p role="alert" className="text-sm text-danger">
                          Meta reported a problem: {o.whatsapp.lastError.replace(/_/g, ' ')}. Check
                          Settings → Channels.
                        </p>
                      ) : null}
                      {o.whatsapp.sandbox ? (
                        <p className="text-sm text-fg-muted">
                          A test number delivers to the built-in simulator, not real phones. Connect
                          your real number in{' '}
                          <Link
                            href={`${W}/settings/channels`}
                            className="text-primary hover:underline"
                          >
                            Settings → Channels
                          </Link>{' '}
                          before going live.
                        </p>
                      ) : o.can.channels ? (
                        <CheckChannelButton
                          action={checkChannelAction.bind(null, slug, o.whatsapp.id)}
                        />
                      ) : null}
                    </div>
                  ) : o.can.channels ? (
                    <>
                      {embeddedSignupConfig() ? (
                        <EmbeddedSignup
                          config={embeddedSignupConfig()!}
                          complete={completeSignupAction.bind(null, slug)}
                          abandoned={signupAbandonedAction.bind(null, slug)}
                          from="setup"
                        />
                      ) : (
                        <ConnectWhatsAppForm
                          action={connectWhatsAppAction.bind(null, slug)}
                          from="setup"
                        />
                      )}
                      {sandbox ? (
                        <div className="rounded-md bg-surface-2 p-3 text-sm">
                          <p className="mb-2 text-fg-muted">
                            No Meta account yet? Try everything with a test number and connect the
                            real one later.
                          </p>
                          <ActionButton
                            action={addSandboxChannelAction.bind(null, slug)}
                            label="Use a test number"
                          />
                        </div>
                      ) : null}
                      <p className="text-sm text-fg-subtle">
                        Getting the blue tick: see the{' '}
                        <Link
                          href={`${W}/settings/channels/blue-tick`}
                          className="text-primary hover:underline"
                        >
                          blue tick guide
                        </Link>
                        .
                      </p>
                    </>
                  ) : (
                    <NoRole />
                  )}
                </>
              ) : null}

              {o.current === 'notice' ? (
                <>
                  <p className="text-fg-muted">
                    Indian law (DPDP Act) and Meta both need proof that customers agreed to
                    marketing messages. This is the text they agree to; we keep it with every
                    opt-in.
                  </p>
                  {o.notice ? (
                    <Done>
                      Version {o.notice.version} is live: “{o.notice.text}”
                    </Done>
                  ) : o.can.notice ? (
                    <NoticeSetupForm
                      action={publishNoticeSetupAction.bind(null, slug)}
                      initial={o.starterNotice}
                    />
                  ) : (
                    <NoRole />
                  )}
                </>
              ) : null}

              {o.current === 'journey' ? (
                <>
                  {o.journey ? (
                    <div className="space-y-3">
                      <Done>
                        <Link
                          href={`${W}/journeys/${o.journey.id}`}
                          className="font-semibold text-primary hover:underline"
                        >
                          {o.journey.name}
                        </Link>{' '}
                        is set up
                        {o.journey.status === 'active'
                          ? ' and live.'
                          : o.journey.autoActivate
                            ? '. It switches on by itself once Meta approves its messages.'
                            : ' as a draft.'}
                      </Done>
                      {o.journey.status === 'draft' && !o.journey.autoActivate && o.can.journeys ? (
                        <ActionButton
                          action={armJourneyAction.bind(null, slug, o.journey.id)}
                          label="Switch it on when Meta approves"
                        />
                      ) : null}
                      <p className="text-sm text-fg-muted">
                        More journeys (reviews, win-back, COD to prepaid…) are on the{' '}
                        <Link href={`${W}/journeys`} className="text-primary hover:underline">
                          Journeys
                        </Link>{' '}
                        page.
                      </p>
                    </div>
                  ) : o.can.journeys ? (
                    !o.facts.whatsapp ? (
                      <p className="text-sm text-warning">
                        Connect your WhatsApp number first (step 2).
                      </p>
                    ) : (
                      <QuickStartForm
                        action={quickStartAction.bind(null, slug)}
                        options={o.starters}
                        hasStore={o.facts.store}
                      />
                    )
                  ) : (
                    <NoRole />
                  )}
                </>
              ) : null}

              {o.current === 'approval' ? (
                <>
                  <p className="text-fg-muted">
                    Meta reviews every WhatsApp template before it can be sent. Most are approved
                    within minutes; it can take up to 24 hours. This page updates by itself.
                  </p>
                  {!o.journey ? (
                    <p className="text-sm text-fg-muted">
                      Choose your first journey first (step 4).
                    </p>
                  ) : (
                    <>
                      <ul
                        className="divide-y divide-border rounded-lg border border-border bg-bg"
                        data-testid="approval-list"
                      >
                        {o.journey.templates.map((t) => (
                          <li key={t.id} className="flex flex-wrap items-center gap-3 p-3">
                            <code className="flex-1 text-sm">{t.name}</code>
                            <TemplateStatusBadge status={t.status} />
                            {t.status === 'rejected' ? (
                              <span className="w-full text-sm text-danger">
                                {t.rejectionReason ?? 'Meta rejected it.'}{' '}
                                <Link
                                  href={`${W}/templates/${t.id}`}
                                  className="text-primary hover:underline"
                                >
                                  Edit and send again
                                </Link>
                              </span>
                            ) : null}
                          </li>
                        ))}
                      </ul>
                      {o.facts.live ? (
                        <Done>All approved. {o.journey.name} is live.</Done>
                      ) : (
                        <p
                          className="flex items-center gap-2 text-sm text-fg-muted"
                          data-testid="waiting"
                        >
                          <Clock aria-hidden className="size-4" />
                          {o.journey.autoActivate
                            ? 'Waiting for Meta. The journey switches on by itself, and we’ll notify you.'
                            : 'Waiting for Meta. Turn the journey on from its page once everything is approved.'}
                        </p>
                      )}
                    </>
                  )}
                </>
              ) : null}

              {o.current === 'live' ? (
                o.facts.delivered ? (
                  <div className="space-y-4" data-testid="all-set">
                    <Done>
                      Your first WhatsApp message was delivered
                      {o.firstDelivery ? ` on ${timeFmt.format(o.firstDelivery)}` : ''}.{' '}
                      {o.sentCount} delivered so far.
                    </Done>
                    <p className="font-medium">What next?</p>
                    <ul className="grid gap-3 sm:grid-cols-3">
                      {[
                        [
                          'Get subscribers',
                          'Links, QR codes and a website button.',
                          '/settings/grow',
                        ],
                        ['Answer customers', 'Replies land in the WhatsApp-style inbox.', '/inbox'],
                        ['Add more journeys', 'Reviews, win-back, COD to prepaid…', '/journeys'],
                      ].map(([t, d, h]) => (
                        <li key={h}>
                          <Link
                            href={`${W}${h}`}
                            className="block h-full rounded-lg border border-border bg-bg p-4 hover:border-border-input"
                          >
                            <span className="block font-semibold">{t}</span>
                            <span className="mt-1 block text-sm text-fg-muted">{d}</span>
                          </Link>
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : (
                  <div className="space-y-4">
                    <p className="flex items-center gap-2 text-fg-muted">
                      <Clock aria-hidden className="size-4" />
                      {o.facts.live
                        ? 'You’re live. The first message goes out when a shopper triggers your journey.'
                        : 'Once your journey is live, the first message goes out when a shopper triggers it.'}
                    </p>
                    {o.facts.store &&
                    o.journey?.playbookKey !== 'welcome_series' &&
                    !o.orderUpdatesFromOrders ? (
                      <div
                        className="rounded-lg border border-warning bg-warning-bg p-4 text-sm"
                        data-testid="order-consent"
                      >
                        <p className="font-semibold">Who gets order messages?</p>
                        <p className="mt-1">
                          WhatsApp messages only go to customers who agreed to them: at checkout
                          (Shopify’s marketing tick box), through your links and QR codes, or by
                          messaging you first. Right now a customer who just places an order gets
                          nothing.
                        </p>
                        <p className="mt-2">
                          You can count an order with a phone number as agreement to{' '}
                          <em>updates about that order</em> (never offers). We publish an
                          order-updates notice and quote it for each customer. Whether this is
                          enough consent is still open with legal counsel: check with yours.
                        </p>
                        {o.can.notice ? (
                          <div className="mt-3">
                            <ActionButton
                              action={enableOrderUpdatesAction.bind(null, slug)}
                              label="Send order updates to customers who order"
                            />
                          </div>
                        ) : null}
                      </div>
                    ) : null}
                    {o.store?.test && o.facts.live ? (
                      <div className="rounded-lg border border-dashed border-border p-4">
                        <p className="mb-3 text-sm font-medium">
                          Try it now with a made-up order or cart from the test store:
                        </p>
                        <TestEventForm action={sendTestEventAction.bind(null, slug)} />
                      </div>
                    ) : null}
                  </div>
                )
              ) : null}
            </div>

            <div className="mt-6 flex items-center justify-between border-t border-border pt-4">
              {prev ? (
                <Link
                  href={`${W}/setup?step=${prev}`}
                  className={`${btn} text-primary hover:bg-surface-2`}
                >
                  ← {SETUP_STEP_SHORT[prev]}
                </Link>
              ) : (
                <span />
              )}
              {next ? (
                <Link
                  href={`${W}/setup?step=${next}`}
                  data-testid="next-step"
                  className={`${btn} ${stepDone(o.facts, o.current) ? 'bg-primary text-primary-fg hover:bg-primary-hover' : 'border border-border-input hover:bg-surface-2'}`}
                >
                  {stepDone(o.facts, o.current) ? 'Next' : 'Skip for now'}: {SETUP_STEP_SHORT[next]}{' '}
                  →
                </Link>
              ) : (
                <Link
                  href={W}
                  className={`${btn} bg-primary text-primary-fg hover:bg-primary-hover`}
                >
                  Go to Home
                </Link>
              )}
            </div>
          </section>
        </div>
      </main>
    </>
  );
}

function stepDone(
  f: {
    store: boolean;
    whatsapp: boolean;
    notice: boolean;
    journey: boolean;
    live: boolean;
    delivered: boolean;
  },
  k: SetupStepKey,
) {
  return {
    store: f.store,
    whatsapp: f.whatsapp,
    notice: f.notice,
    journey: f.journey,
    approval: f.live,
    live: f.delivered,
  }[k];
}

function Done({ children }: { children: React.ReactNode }) {
  return (
    <p
      className="flex items-start gap-2 rounded-md bg-success-bg p-3 text-sm"
      data-testid="step-done"
    >
      <CheckCircle2 aria-hidden className="mt-0.5 size-5 shrink-0 text-success" />
      <span>{children}</span>
    </p>
  );
}

function Fact({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <dt className="text-xs text-fg-muted">{label}</dt>
      <dd className="font-medium">{children}</dd>
    </div>
  );
}

function NoRole() {
  return (
    <p className="flex items-center gap-2 text-sm text-fg-muted">
      <Circle aria-hidden className="size-4" /> An owner or admin does this step.
    </p>
  );
}
