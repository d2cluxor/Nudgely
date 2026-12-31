import type { Metadata } from 'next';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { DEFAULT_TARGETING, DEFAULT_WELCOME_TEXT, can } from '@nudgely/core';
import {
  adImageChoices,
  adVideoChoices,
  consentedAudienceCount,
  getAdsSetup,
  listChannelAccounts,
  promotionSource,
} from '@nudgely/db';
import { createPromotionAction, searchGeoAction } from '@/app/ad-actions';
import { PromotionEditor, type PromotionFormValues } from '@/components/ad-promotion-forms';
import { TopBar } from '@/components/top-bar';
import { appPool } from '@/lib/db';
import { isoToIstLocal } from '@/lib/ist';
import { requireMembership } from '@/lib/session';

export const metadata: Metadata = { title: 'New promotion' };
export const dynamic = 'force-dynamic';

const rupees = (n: number) => `₹${Math.round(n).toLocaleString('en-IN')}`;
const pct = (a: number, b: number) => (b ? `${Math.round((a / b) * 1000) / 10}%` : '—');
const dateFmt = new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium', timeZone: 'Asia/Kolkata' });

/** Tomorrow 9:00 India time. */
function tomorrowNineIst(): Date {
  const ist = new Date(Date.now() + 330 * 60_000);
  const d = new Date(
    Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate() + 1, 9, 0) - 330 * 60_000,
  );
  return d;
}

export default async function NewPromotionPage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<{ campaign?: string }>;
}) {
  const { slug } = await params;
  const { campaign } = await searchParams;
  const { user, membership } = await requireMembership(slug);
  const W = `/w/${slug}`;
  if (!can(membership.role, 'campaigns.send')) redirect(`${W}/ads`);
  const actor = { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
  const setup = await getAdsSetup(appPool(), actor);
  if (setup.account?.status !== 'connected') redirect(`${W}/settings/ads`);
  const [source, images, videos, numbers, consented] = await Promise.all([
    campaign ? promotionSource(appPool(), actor, campaign) : Promise.resolve(null),
    adImageChoices(appPool(), actor),
    adVideoChoices(appPool(), actor),
    listChannelAccounts(appPool(), actor),
    consentedAudienceCount(appPool(), actor),
  ]);
  const usable = numbers.filter(
    (n) =>
      n.status !== 'disconnected' &&
      (n.provider === 'meta_cloud' || setup.account?.provider === 'sandbox'),
  );
  const start = tomorrowNineIst();
  const end = new Date(start.getTime() + 7 * 86_400_000);
  const initial: PromotionFormValues = {
    name: source ? `${source.campaignName} (ad)`.slice(0, 120) : '',
    placement: 'ctwa',
    primaryText: source?.primaryText ?? '',
    headline: source?.headline ?? '',
    welcomeText: DEFAULT_WELCOME_TEXT,
    mediaFileId: source?.mediaFileId ?? '',
    videoFileId: '',
    channelAccountId:
      (source?.channelAccountId && usable.some((n) => n.id === source.channelAccountId)
        ? source.channelAccountId
        : usable[0]?.id) ?? '',
    dailyBudgetInr: String(Math.min(500, setup.capInr)),
    startAt: isoToIstLocal(start),
    endAt: isoToIstLocal(end),
    regions: [],
    cities: [],
    ageMin: String(DEFAULT_TARGETING.ageMin),
    ageMax: String(DEFAULT_TARGETING.ageMax),
    gender: 'all',
    useCustomAudience: false,
    launchAs: 'PAUSED',
  };
  const imageList = images.map((i) => ({
    id: i.id,
    label: `${i.filename ?? 'Image'} (${dateFmt.format(i.createdAt)})`,
  }));
  if (source?.mediaFileId && !imageList.some((i) => i.id === source.mediaFileId))
    imageList.unshift({ id: source.mediaFileId, label: 'The campaign’s image' });

  return (
    <>
      <TopBar title="New promotion" />
      <main className="max-w-3xl space-y-6 p-4 lg:p-6">
        <Link href={`${W}/ads`} className="text-sm text-primary hover:underline">
          ← Ads
        </Link>
        {source ? (
          <section
            aria-labelledby="src-title"
            className="rounded-lg border border-border bg-surface p-5"
          >
            <h2 id="src-title" className="font-semibold">
              From {source.campaignName}
              {source.variant ? ` (version ${source.variant.toUpperCase()}, the winner)` : ''}
            </h2>
            <dl className="mt-3 grid grid-cols-2 gap-3 text-sm sm:grid-cols-5">
              {(
                [
                  ['Sent', source.stats.sent.toLocaleString('en-IN')],
                  ['Read', pct(source.stats.read, source.stats.sent)],
                  ['Clicked', pct(source.stats.clicked, source.stats.sent)],
                  ['Orders', source.stats.orders.toLocaleString('en-IN')],
                  ['Sales', rupees(source.stats.revenue)],
                ] as const
              ).map(([k, v]) => (
                <div key={k}>
                  <dt className="text-fg-muted">{k}</dt>
                  <dd className="font-semibold">{v}</dd>
                </div>
              ))}
            </dl>
            <p className="mt-3 text-xs text-fg-muted">
              We copied the message text with its placeholders filled in. Ads go to people who may
              not know you, so read it through and change what does not fit.
            </p>
          </section>
        ) : null}
        <PromotionEditor
          action={createPromotionAction.bind(null, slug)}
          initial={initial}
          numbers={usable.map((n) => ({
            id: n.id,
            name: `${n.displayName}${n.phone ? ` (${n.phone})` : ''}`,
          }))}
          images={imageList}
          videos={videos.map((i) => ({
            id: i.id,
            label: `${i.filename ?? 'Video'} (${dateFmt.format(i.createdAt)})`,
          }))}
          sourceCampaignId={source?.campaignId ?? null}
          capInr={setup.capInr}
          consentedContacts={consented}
          search={searchGeoAction.bind(null, slug)}
          submitLabel="Save draft"
        />
      </main>
    </>
  );
}
