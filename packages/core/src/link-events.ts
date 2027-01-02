/**
 * Link-open tracking (A6) from the Marketing Messages API `user_actions` webhook: Meta reports a
 * click on a link in a marketing message (`marketing_messages_link_click`) and, separately, when
 * the page finished opening in WhatsApp's in-app browser (`landing_page_view`, added
 * 23 Sep 2026, limited availability, only for tracking links made in the last 7 days).
 *
 * What Meta sends: action_type, timestamp, and `marketing_messages_link_click_data` with an
 * optional `tracking_token` (shared by the click and its view), an optional `click_id` (also
 * appended to the original URL when the customer opens it), and for clicks `click_component`
 * (cta | body) and `product_id`. No message id and no recipient. Arrival order is not
 * guaranteed, and a view can come with no click.
 *
 * How we tie an event to our message:
 * 1. click_id: our short link (/l/<code>, one per message) sees the click id Meta appends when
 *    the customer opens it; app.follow_short_link_mm keeps it on the raw click.
 * 2. tracking_token: an event whose token matches an already-mapped event of the same message.
 * 3. time window: the only unmatched non-bot open of a short link from that WhatsApp number
 *    within a minute of the click (a fallback, labelled as such).
 * Meta says the click id is "commonly attached as the `fbclid` query parameter", so fbclid comes
 * first; the other names are kept in case Meta uses them.
 * (checked 2 Jan 2027: developers.facebook.com/documentation/business-messaging/whatsapp/marketing-messages/measure-conversion)
 */
import type { MetaUserAction } from './meta-whatsapp';

/** Query parameters that may carry Meta's click id on our short link (first match wins). */
export const MM_CLICK_ID_PARAMS = [
  'fbclid',
  'click_id',
  'wa_click_id',
  'waclid',
  'mm_click_id',
] as const;

const CLICK_ID_RE = /^[A-Za-z0-9_.:-]{1,200}$/;

/** Meta's click id from the URL our short link was opened with, or null. */
export function clickIdFromUrl(url: string | URL): string | null {
  let u: URL;
  try {
    u = typeof url === 'string' ? new URL(url) : url;
  } catch {
    return null;
  }
  for (const k of MM_CLICK_ID_PARAMS) {
    const v = u.searchParams.get(k)?.trim();
    if (v && CLICK_ID_RE.test(v)) return v;
  }
  return null;
}

/**
 * One key per real event, so Meta's retries and duplicate deliveries collapse: the action plus
 * the click id (unique per click) or else the tracking token and the second it happened.
 */
export function mmLinkDedupeKey(
  a: Pick<MetaUserAction, 'action' | 'clickId' | 'trackingToken' | 'occurredAt'>,
): string {
  const secs = Math.floor(a.occurredAt.getTime() / 1000);
  if (a.clickId) return `${a.action}:c:${a.clickId}`.slice(0, 300);
  if (a.trackingToken)
    return `${a.action}:t:${a.trackingToken.slice(0, 250)}:${secs}`.slice(0, 300);
  return `${a.action}:n:${secs}`;
}

/** How long before or after Meta's click our redirect may have seen the same open. */
export const LINK_TIME_MATCH_MS = 60_000;

/**
 * The time-window fallback: the one candidate open within the window of the event, or null when
 * there is none or more than one (we never guess between customers).
 */
export function pickTimeMatch<T extends { at: Date }>(
  candidates: readonly T[],
  at: Date,
  windowMs = LINK_TIME_MATCH_MS,
): T | null {
  const near = candidates.filter((c) => Math.abs(c.at.getTime() - at.getTime()) <= windowMs);
  return near.length === 1 ? near[0]! : null;
}

export interface LinkFunnel {
  delivered: number;
  /** Messages with a link click (our redirect or Meta's click event). */
  clicks: number;
  /** Messages whose landing page finished opening (Meta's landing_page_view). */
  pageViews: number;
  clickRate: number | null;
  /** Page views per click. */
  viewRate: number | null;
  /** Many clicks but few pages finished loading: likely a slow page. */
  slowPage: boolean;
  hint: string | null;
}

/** Fewer clicks than this and a ratio means little. */
export const SLOW_PAGE_MIN_CLICKS = 20;
/** Below this share of clicks reaching the page, we suggest checking page speed. */
export const SLOW_PAGE_VIEW_RATE = 0.5;

/**
 * The funnel numbers and the "slow page" hint. `viewsAvailable` is false when the brand has had no
 * landing page view at all lately (the feature is limited by Meta): then a low ratio means nothing.
 */
export function linkFunnel(input: {
  delivered: number;
  clicks: number;
  pageViews: number;
  viewsAvailable: boolean;
}): LinkFunnel {
  const delivered = Math.max(0, input.delivered);
  const clicks = Math.max(0, input.clicks);
  const pageViews = Math.max(0, input.pageViews);
  const viewRate = clicks ? Math.min(pageViews / clicks, 1) : null;
  const slowPage =
    input.viewsAvailable &&
    clicks >= SLOW_PAGE_MIN_CLICKS &&
    viewRate !== null &&
    viewRate < SLOW_PAGE_VIEW_RATE;
  return {
    delivered,
    clicks,
    pageViews,
    clickRate: delivered ? clicks / delivered : null,
    viewRate,
    slowPage,
    hint: slowPage
      ? `Only ${Math.round((viewRate ?? 0) * 100)}% of the people who tapped the link saw the page load. The page may be slow or heavy on mobile: check its speed (for example with PageSpeed Insights) and trim large images or pop-ups.`
      : null,
  };
}
