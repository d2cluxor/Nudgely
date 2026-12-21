import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { BadgeCheck, CheckCircle2, Circle, ExternalLink, XCircle } from 'lucide-react';
import { can } from '@nudgely/core';
import { listChannelAccounts } from '@nudgely/db';
import { TopBar } from '@/components/top-bar';
import { appPool } from '@/lib/db';
import { requireMembership } from '@/lib/session';

export const metadata: Metadata = { title: 'Blue tick (Official Business Account)' };
export const dynamic = 'force-dynamic';

const DAY = 86_400_000;
const daysSince = (d: Date) => Math.floor((Date.now() - d.getTime()) / DAY);

const SOURCES = [
  {
    label: 'Meta: Official business accounts',
    href: 'https://developers.facebook.com/documentation/business-messaging/whatsapp/official-business-accounts/',
  },
  {
    label: 'Meta: Messaging limits',
    href: 'https://developers.facebook.com/documentation/business-messaging/whatsapp/messaging-limits',
  },
  {
    label: 'Meta: Meta Verified for businesses in India',
    href: 'https://about.fb.com/news/2024/07/launching-meta-verified-subscription-plans-for-businesses-on-instagram-and-facebook-in-india/',
  },
];

type Check = { label: string; detail: string; state: 'ok' | 'todo' | 'unknown' };

function Item({ c }: { c: Check }) {
  const Icon = c.state === 'ok' ? CheckCircle2 : c.state === 'todo' ? XCircle : Circle;
  const tone =
    c.state === 'ok' ? 'text-success' : c.state === 'todo' ? 'text-danger' : 'text-fg-subtle';
  return (
    <li className="flex gap-3">
      <Icon aria-hidden className={`mt-0.5 size-5 shrink-0 ${tone}`} />
      <span>
        <span className="block font-medium">
          {c.label}
          <span className="sr-only">
            {c.state === 'ok' ? ' (done)' : c.state === 'todo' ? ' (not yet)' : ' (check yourself)'}
          </span>
        </span>
        <span className="block text-sm text-fg-muted">{c.detail}</span>
      </span>
    </li>
  );
}

// A guide to applying for the blue checkmark (Official Business Account) on WhatsApp.
export default async function BlueTickPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const { user, membership } = await requireMembership(slug);
  if (!can(membership.role, 'channels.read')) notFound();
  const accounts = await listChannelAccounts(appPool(), {
    workspaceId: membership.workspaceId,
    userId: user.id,
    role: membership.role,
  });
  const real = accounts.filter(
    (a) => a.channel === 'whatsapp' && !a.sandbox && a.status === 'active',
  );
  const main = real[0] ?? null;
  const days = main?.connectedAt ? daysSince(main.connectedAt) : 0;

  const checks: Check[] = [
    {
      label: 'A real WhatsApp Business API number is connected',
      detail: main
        ? `${main.displayName}${main.phone ? ` (${main.phone})` : ''}. Test numbers and the WhatsApp Business app cannot apply.`
        : 'Connect your number in Settings → Channels. Test numbers and numbers on the WhatsApp Business app are not eligible.',
      state: main ? 'ok' : 'todo',
    },
    {
      label: 'At least 30 days on the platform',
      detail: main
        ? days >= 30
          ? `Connected ${days} days ago.`
          : `Connected ${days} days ago: you can apply in ${30 - days} days.`
        : 'Counted from when the number started using the WhatsApp Business Platform.',
      state: main ? (days >= 30 ? 'ok' : 'todo') : 'unknown',
    },
    {
      label: 'Good message quality',
      detail: main?.qualityRating
        ? `Meta rates your number ${main.qualityRating.toLowerCase()}. Keep opt-ins clean and honour STOP; Nudgely does this for you.`
        : 'Meta has not reported a quality rating yet.',
      state: main?.qualityRating
        ? main.qualityRating.toUpperCase() === 'GREEN'
          ? 'ok'
          : 'todo'
        : 'unknown',
    },
    {
      label: 'Business verification is complete in Meta Business Manager',
      detail:
        'Business settings → Security centre → Start verification. Use your registered business name and documents (GST certificate, incorporation or MSME/Udyam).',
      state: 'unknown',
    },
    {
      label: 'Two-step verification is on for the number',
      detail: 'WhatsApp Manager → Phone numbers → your number → Two-step verification.',
      state: 'unknown',
    },
    {
      label: 'Display name is approved and matches your brand',
      detail:
        'The display name must match the brand in your press coverage and website. A mismatch is a common reason for rejection.',
      state: 'unknown',
    },
    {
      label: 'You follow the WhatsApp Business Messaging Policy',
      detail: 'No prohibited products, real opt-in for marketing, easy opt-out.',
      state: 'unknown',
    },
  ];

  return (
    <>
      <TopBar title="Blue tick" />
      <main className="max-w-3xl space-y-6 p-4 lg:p-6">
        <Link
          href={`/w/${slug}/settings/channels`}
          className="text-sm text-primary hover:underline"
        >
          ← Channels
        </Link>
        <section className="flex gap-4 rounded-lg border border-border bg-surface p-5">
          <span className="grid size-12 shrink-0 place-items-center rounded-full bg-info-bg text-info">
            <BadgeCheck aria-hidden className="size-7" />
          </span>
          <div>
            <h2 className="text-lg font-semibold">Get the blue tick on WhatsApp</h2>
            <p className="text-sm text-fg-muted">
              An Official Business Account (OBA) shows a blue checkmark next to your name, the way
              the &ldquo;green tick&rdquo; used to. It tells customers the account really is your
              brand. Meta decides; there is no paid fast track and no API to apply, but you can
              check your status here once you have applied.
            </p>
          </div>
        </section>

        <section
          aria-labelledby="bt-check"
          className="rounded-lg border border-border bg-surface p-5"
        >
          <h2 id="bt-check" className="mb-4 font-semibold">
            Are you ready?
          </h2>
          <ul className="space-y-4">
            {checks.map((c) => (
              <Item key={c.label} c={c} />
            ))}
          </ul>
        </section>

        <section
          aria-labelledby="bt-notable"
          className="rounded-lg border border-border bg-surface p-5"
        >
          <h2 id="bt-notable" className="mb-2 font-semibold">
            The hard part: showing you are notable
          </h2>
          <p className="mb-3 text-sm text-fg-muted">
            Meta wants proof that your brand is well known and often searched for. You can add up to
            five links.
          </p>
          <ul className="list-disc space-y-1 pl-5 text-sm">
            <li>
              Use organic news articles about your brand from known publications (national or
              regional news, trade press).
            </li>
            <li>
              Paid or sponsored articles, press-release sites, your own blog and social posts do not
              count.
            </li>
            <li>The articles should name the brand exactly as your display name does.</li>
            <li>
              A Wikipedia page, awards and marketplace bestseller badges help but are not enough
              alone.
            </li>
          </ul>
        </section>

        <section
          aria-labelledby="bt-steps"
          className="rounded-lg border border-border bg-surface p-5"
        >
          <h2 id="bt-steps" className="mb-2 font-semibold">
            How to apply
          </h2>
          <ol className="list-decimal space-y-1 pl-5 text-sm">
            <li>
              Open{' '}
              <a
                href="https://business.facebook.com/wa/manage/"
                target="_blank"
                rel="noreferrer"
                className="text-primary hover:underline"
              >
                WhatsApp Manager
              </a>{' '}
              and choose your WhatsApp Business account.
            </li>
            <li>Go to Phone numbers, select the number, then the Profile tab.</li>
            <li>Under Official business account, choose Submit request.</li>
            <li>
              Fill in your country, primary language, a short description and up to five press
              links.
            </li>
            <li>Meta reviews the request and shows the decision in WhatsApp Manager.</li>
          </ol>
        </section>

        <section
          aria-labelledby="bt-rejected"
          className="rounded-lg border border-border bg-surface p-5"
        >
          <h2 id="bt-rejected" className="mb-2 font-semibold">
            If you are turned down
          </h2>
          <p className="mb-2 text-sm text-fg-muted">
            You can apply again after 30 days. Common reasons:
          </p>
          <ul className="list-disc space-y-1 pl-5 text-sm">
            <li>Not enough organic press coverage, or only paid PR.</li>
            <li>The brand in the articles does not match the display name.</li>
            <li>Business verification or two-step verification missing.</li>
            <li>The number has been on the platform for less than 30 days.</li>
          </ul>
          <p className="mt-3 text-sm text-fg-muted">
            Smaller brands can look at Meta Verified for business, a paid monthly subscription with
            a verified badge. Check in your Meta account whether it is offered for WhatsApp Business
            Platform numbers before paying.
          </p>
        </section>

        <section aria-labelledby="bt-sources" className="text-sm">
          <h2 id="bt-sources" className="mb-1 font-semibold">
            Sources
          </h2>
          <p className="mb-2 text-fg-muted">
            Meta changes these rules from time to time; its pages are the final word.
          </p>
          <ul className="space-y-1">
            {SOURCES.map((s) => (
              <li key={s.href}>
                <a
                  href={s.href}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 text-primary hover:underline"
                >
                  {s.label}
                  <ExternalLink aria-hidden className="size-3" />
                </a>
              </li>
            ))}
          </ul>
        </section>
      </main>
    </>
  );
}
