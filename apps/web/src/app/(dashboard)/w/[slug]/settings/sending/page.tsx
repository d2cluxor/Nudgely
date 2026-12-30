import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { MAX_PRICE_UNAVAILABLE_OPTIONS, can } from '@nudgely/core';
import {
  getApprovalSettings,
  getMaxPriceSettings,
  getRetrySettings,
  getSendingRules,
} from '@nudgely/db';
import { saveMaxPriceSettingsAction } from '@/app/max-price-actions';
import { MaxPriceSettingsForm } from '@/components/max-price-forms';
import { saveApprovalSettingsAction } from '@/app/campaign-actions';
import { saveSendingRulesAction } from '@/app/sending-rules-actions';
import { saveRetrySettingsAction } from '@/app/smart-retry-actions';
import { ApprovalSettingsForm } from '@/components/campaign-approval';
import { SendingRulesForm } from '@/components/sending-rules-form';
import { RetrySettingsForm } from '@/components/smart-retry-forms';
import { TopBar } from '@/components/top-bar';
import { appPool } from '@/lib/db';
import { requireMembership } from '@/lib/session';

export const metadata: Metadata = { title: 'Sending rules' };
export const dynamic = 'force-dynamic';

const timeFmt = new Intl.DateTimeFormat('en-IN', {
  dateStyle: 'medium',
  timeStyle: 'short',
  timeZone: 'Asia/Kolkata',
});

// FR-WS-010 and doc 07 §9: marketing quiet hours and per-customer message limits.
export default async function SendingRulesPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const { user, membership } = await requireMembership(slug);
  if (!can(membership.role, 'workspace.settings.read')) notFound();
  const actor = { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
  const [s, approval, retry, maxPrice] = await Promise.all([
    getSendingRules(appPool(), actor),
    getApprovalSettings(appPool(), actor),
    getRetrySettings(appPool(), actor),
    getMaxPriceSettings(appPool(), actor),
  ]);
  const canEdit = can(membership.role, 'workspace.settings.edit');
  const held = s.heldBack;
  return (
    <>
      <TopBar title="Sending rules" />
      <main className="max-w-3xl space-y-6 p-4 lg:p-6">
        <Link href={`/w/${slug}/settings`} className="text-sm text-primary hover:underline">
          ← Settings
        </Link>
        <section
          aria-labelledby="rules-title"
          className="rounded-lg border border-border bg-surface p-5"
        >
          <h2 id="rules-title" className="font-semibold">
            Marketing sending rules
          </h2>
          <p className="mb-5 text-sm text-fg-muted">
            {s.updatedAt
              ? `Changed ${timeFmt.format(s.updatedAt)}. Every change is in the audit log.`
              : 'Using the recommended rules. Every change is recorded in the audit log.'}{' '}
            Journeys can be set to ignore these rules one by one; campaigns sent in quiet hours need
            an owner or admin.
          </p>
          <SendingRulesForm
            action={saveSendingRulesAction.bind(null, slug)}
            current={{ quiet: s.quiet, dailyCap: s.dailyCap, weeklyCap: s.weeklyCap }}
            canEdit={canEdit}
          />
        </section>
        <section
          aria-labelledby="retry-title"
          className="rounded-lg border border-border bg-surface p-5"
        >
          <h2 id="retry-title" className="font-semibold">
            Automatic resend
          </h2>
          <p className="mb-4 text-sm text-fg-muted">
            WhatsApp limits how many marketing messages one person gets from all brands, and holds
            back the rest (error 131049). Nudgely can send each held-back campaign message once
            more, later: only if the customer still allows marketing, the campaign was not
            cancelled, the offer has not ended, and inside your quiet hours. New campaigns start
            with this; you can change it per campaign.
          </p>
          <RetrySettingsForm
            action={saveRetrySettingsAction.bind(null, slug)}
            current={retry.autoRetryHours}
            canEdit={canEdit}
          />
        </section>
        <section
          aria-labelledby="maxprice-title"
          className="rounded-lg border border-border bg-surface p-5"
        >
          <h2 id="maxprice-title" className="font-semibold">
            Max price for marketing messages
          </h2>
          <p className="mb-4 text-sm text-fg-muted">
            WhatsApp can charge less than its normal marketing rate (about ₹0.86 a delivered message
            in India) if you set the most you will pay. Meta then delivers to the people it can
            reach at that price or less; a lower cap can mean fewer deliveries. Customers likely to
            order soon can get a higher cap. This works only on the Marketing Messages API, and your
            WhatsApp Business Account must first be enrolled in max price by Meta.
            {maxPrice.unsupportedCountries.length
              ? ` Not offered yet for: ${maxPrice.unsupportedCountries.join(', ')}.`
              : ''}
          </p>
          <MaxPriceSettingsForm
            action={saveMaxPriceSettingsAction.bind(null, slug)}
            current={maxPrice}
            options={MAX_PRICE_UNAVAILABLE_OPTIONS}
            canEdit={canEdit}
          />
        </section>
        <section
          aria-labelledby="approval-title"
          className="rounded-lg border border-border bg-surface p-5"
        >
          <h2 id="approval-title" className="font-semibold">
            Campaign approval
          </h2>
          <p className="mb-4 text-sm text-fg-muted">
            Have an owner or admin check campaigns before they go out. Requests, approvals and
            rejections are in the audit log.
          </p>
          <ApprovalSettingsForm
            action={saveApprovalSettingsAction.bind(null, slug)}
            current={approval}
            canEdit={canEdit}
          />
        </section>
        <section
          aria-labelledby="held-title"
          className="rounded-lg border border-border bg-surface p-5"
        >
          <h2 id="held-title" className="font-semibold">
            Last 7 days
          </h2>
          <ul className="mt-2 space-y-1 text-sm">
            <li>
              {held.frequencyCap} {held.frequencyCap === 1 ? 'message' : 'messages'} skipped because
              the customer had reached the limit.
            </li>
            <li>
              {held.quietHoursExpired} journey{' '}
              {held.quietHoursExpired === 1 ? 'message' : 'messages'} dropped because quiet hours
              outlasted the step’s maximum delay.
            </li>
          </ul>
          <Link
            href={`/w/${slug}/analytics?view=delivery&days=7`}
            className="mt-2 inline-block text-sm text-primary hover:underline"
          >
            See every reason in Analytics
          </Link>
        </section>
      </main>
    </>
  );
}
