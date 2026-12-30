import { can, formatCapPaise, type WorkspaceRole } from '@nudgely/core';
import { campaignMaxPriceView, linkOpenReport } from '@nudgely/db';
import { saveCampaignMaxPriceAction } from '@/app/max-price-actions';
import { CampaignMaxPriceForm } from '@/components/max-price-forms';
import { appPool } from '@/lib/db';

type Actor = { workspaceId: string; userId: string; role: WorkspaceRole };

const inr = (n: number, digits = 2) =>
  new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  }).format(n);
const pct = (r: number | null) => (r === null ? '–' : `${Math.round(r * 1000) / 10}%`);
const num = (n: number) => n.toLocaleString('en-IN');

/**
 * G11: the campaign's max price per delivered message: brand default, off or its own caps,
 * "up to ₹X" before sending, and what WhatsApp actually charged once it has sent.
 */
export async function CampaignMaxPricePanel({
  slug,
  actor,
  campaignId,
  sendable,
  editable,
}: {
  slug: string;
  actor: Actor;
  campaignId: string;
  sendable: number;
  editable: boolean;
}) {
  const v = await campaignMaxPriceView(appPool(), actor, campaignId, sendable);
  if (!v) return null;
  const sent = v.actual.delivered > 0 || v.actual.skipped > 0;
  if (!editable && !sent && !v.effective) return null;
  const brandLabel =
    v.brand.enabled && v.brand.defaultCapPaise
      ? `${formatCapPaise(v.brand.defaultCapPaise)}${v.brand.buyerCapPaise ? `, ${formatCapPaise(v.brand.buyerCapPaise)} for likely buyers` : ''}`
      : 'none set';
  return (
    <section
      aria-labelledby="maxprice-title"
      className="space-y-3 rounded-lg border border-border bg-surface p-5"
      data-testid="campaign-max-price"
    >
      <h2 id="maxprice-title" className="text-h3 font-semibold">
        Max price
      </h2>
      {editable && can(actor.role, 'campaigns.write') ? (
        <CampaignMaxPriceForm
          action={saveCampaignMaxPriceAction.bind(null, slug, campaignId)}
          current={{ mode: v.mode, capPaise: v.capPaise, buyerCapPaise: v.buyerCapPaise }}
          brandLabel={brandLabel}
          canEdit
        />
      ) : null}
      {v.effective ? (
        <p className="text-sm">
          Cap: <strong>{formatCapPaise(v.effective.capPaise)}</strong> a delivered message
          {v.effective.buyerCapPaise
            ? `, ${formatCapPaise(v.effective.buyerCapPaise)} for likely buyers`
            : ''}
          .
        </p>
      ) : (
        <p className="text-sm text-fg-muted">No cap: WhatsApp charges its normal marketing rate.</p>
      )}
      {v.notApplied ? <p className="text-sm text-warning">{v.notApplied}</p> : null}
      {v.estimate && !sent ? (
        <p className="text-sm" data-testid="max-price-estimate">
          Cost: <strong>up to {inr(v.estimate.upToInr)}</strong> for {num(sendable)} people
          {v.estimate.buyers ? ` (${num(v.estimate.buyers)} likely buyers)` : ''}, against about{' '}
          {inr(v.estimate.rateCardInr)} at the normal rate.
          {v.estimate.belowRate
            ? ' Your cap is below the normal rate, so WhatsApp may deliver to fewer people.'
            : ''}
        </p>
      ) : null}
      {sent ? (
        <dl className="grid gap-x-6 gap-y-1 text-sm sm:grid-cols-2" data-testid="max-price-actual">
          <div className="flex justify-between gap-3">
            <dt className="text-fg-muted">WhatsApp charged</dt>
            <dd className="font-semibold tabular-nums">
              {v.actual.priced ? inr(v.actual.totalInr) : 'Not reported yet'}
            </dd>
          </div>
          <div className="flex justify-between gap-3">
            <dt className="text-fg-muted">Average per delivered message</dt>
            <dd className="font-semibold tabular-nums">
              {v.actual.avgInr !== null ? inr(v.actual.avgInr, 4) : '–'}
            </dd>
          </div>
          <div className="flex justify-between gap-3">
            <dt className="text-fg-muted">Sent with a cap</dt>
            <dd className="tabular-nums">{num(v.actual.capped)}</dd>
          </div>
          {v.actual.skipped || v.actual.notOffered ? (
            <div className="flex justify-between gap-3">
              <dt className="text-fg-muted">Max price not offered (skipped / sent uncapped)</dt>
              <dd className="tabular-nums">
                {num(v.actual.skipped)} / {num(v.actual.notOffered)}
              </dd>
            </div>
          ) : null}
        </dl>
      ) : null}
    </section>
  );
}

/**
 * A6: "Link clicks" and "Page views" for a campaign (or a template): page views come from
 * WhatsApp's landing page events and show how many clicks reached a loaded page.
 */
export async function LinkOpensPanel({
  actor,
  by,
}: {
  actor: Actor;
  by: { campaignId: string } | { templateId: string; days?: number };
}) {
  const r = await linkOpenReport(appPool(), actor, by).catch(() => null);
  if (!r || (r.clicks === 0 && r.pageViews === 0)) return null;
  return (
    <section
      aria-labelledby="linkopens-title"
      className="space-y-3 rounded-lg border border-border bg-surface p-5"
      data-testid="link-opens"
    >
      <h2 id="linkopens-title" className="text-h3 font-semibold">
        Link opens
      </h2>
      <dl className="grid grid-cols-2 gap-4 sm:grid-cols-4">
        <div>
          <dt className="text-sm text-fg-muted">Link clicks</dt>
          <dd className="text-h3 font-semibold tabular-nums">{num(r.clicks)}</dd>
          <dd className="text-xs text-fg-subtle">{pct(r.clickRate)} of delivered</dd>
        </div>
        <div>
          <dt className="text-sm text-fg-muted">Page views</dt>
          <dd className="text-h3 font-semibold tabular-nums">{num(r.pageViews)}</dd>
          <dd className="text-xs text-fg-subtle">{pct(r.viewRate)} of clicks</dd>
        </div>
      </dl>
      {r.hint ? (
        <p
          className={`text-sm ${r.slowPage ? 'rounded-md bg-warning-bg p-3 text-warning' : 'text-fg-muted'}`}
        >
          {r.hint}
        </p>
      ) : null}
      {r.unmatchedViews ? (
        <p className="text-xs text-fg-subtle">
          {num(r.unmatchedViews)} more page {r.unmatchedViews === 1 ? 'view' : 'views'} could not be
          tied to a message.
        </p>
      ) : null}
    </section>
  );
}
