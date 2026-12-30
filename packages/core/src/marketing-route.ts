import {
  MM_API_NEW_ACCOUNT_DEADLINE,
  MM_API_SUNSET,
  type MarketingMessagesStatus,
} from './meta-whatsapp';

/**
 * Which Meta endpoint takes a number's marketing templates (Meta's Cloud API sunset for marketing,
 * announced 21 Oct 2026):
 *
 * - 'mm_api' (the default): the Marketing Messages API only. A marketing template is never sent
 *   on the plain Cloud API, even when the MM API refuses it.
 * - 'cloud_api': the explicit fallback setting. Allowed only for numbers connected before
 *   13 Apr 2027, and switched off for everyone from 13 Oct 2027 (then marketing goes to the MM
 *   API whatever the setting says).
 *
 * The clock is always passed in so tests can move it.
 * https://developers.facebook.com/blog/post/2026/10/21/sunsetting-marketing-messages-on-the-cloud-api/
 */
export type MarketingRoute = 'mm_api' | 'cloud_api';

const utcDay = (iso: string): number => Date.parse(`${iso}T00:00:00Z`);
/** 13 Apr 2027 00:00 UTC: accounts from then on cannot send marketing on the Cloud API. */
export const MM_API_NEW_ACCOUNT_DEADLINE_AT = new Date(utcDay(MM_API_NEW_ACCOUNT_DEADLINE));
/** 13 Oct 2027 00:00 UTC: nobody can send marketing on the Cloud API. */
export const MM_API_SUNSET_AT = new Date(utcDay(MM_API_SUNSET));

/** Why the Cloud API fallback is not allowed for a number, or null when it is. */
export type CloudApiMarketingBlock = 'sunset' | 'new_account';

/**
 * Can this number still send marketing on the plain Cloud API? `connectedAt` is when the number
 * was added to Nudgely; we treat that as its account date because Meta's WhatsApp account
 * creation date is not stored (a number added later than its account was made is refused a little
 * early, never late). Unknown dates count as new.
 */
export function cloudApiMarketingBlock(
  connectedAt: Date | null | undefined,
  now: Date,
): CloudApiMarketingBlock | null {
  if (now.getTime() >= MM_API_SUNSET_AT.getTime()) return 'sunset';
  if (!connectedAt || !Number.isFinite(connectedAt.getTime())) return 'new_account';
  if (connectedAt.getTime() >= MM_API_NEW_ACCOUNT_DEADLINE_AT.getTime()) return 'new_account';
  return null;
}

/** The route actually used: the stored setting, unless the Cloud API fallback is no longer allowed. */
export function effectiveMarketingRoute(
  route: string | null | undefined,
  connectedAt: Date | null | undefined,
  now: Date,
): MarketingRoute {
  if (route !== 'cloud_api') return 'mm_api';
  return cloudApiMarketingBlock(connectedAt, now) ? 'mm_api' : 'cloud_api';
}

/** Plain words for a refused Cloud API fallback. */
export function cloudApiBlockMessage(block: CloudApiMarketingBlock): string {
  return block === 'sunset'
    ? 'Meta stopped marketing messages on the plain Cloud API on 13 October 2027. Marketing now goes through the Marketing Messages API only.'
    : 'Meta does not allow marketing on the plain Cloud API for WhatsApp numbers added from 13 April 2027. Marketing goes through the Marketing Messages API.';
}

/**
 * The warning Settings → Channels shows for a number whose marketing cannot go through the
 * Marketing Messages API yet (null: nothing to warn about).
 */
export function mmApiReadinessWarning(input: {
  provider: string;
  route: string | null | undefined;
  status: MarketingMessagesStatus | string | null | undefined;
  connectedAt: Date | null | undefined;
  now: Date;
}): string | null {
  if (input.provider !== 'meta_cloud') return null;
  if (input.status === 'onboarded') return null;
  const route = effectiveMarketingRoute(input.route, input.connectedAt, input.now);
  if (route === 'cloud_api')
    return 'This number still sends marketing on the plain Cloud API. Meta stops that on 13 October 2027: turn on the Marketing Messages API before then.';
  return input.status === 'not_eligible'
    ? 'This number is not ready for the Marketing Messages API, and Meta says it cannot use it yet. Marketing templates from it will fail until Meta allows it. Order updates and replies still go.'
    : 'This number is not ready for the Marketing Messages API yet. Marketing templates from it may fail until the terms are accepted. Press Turn on, or accept them in WhatsApp Manager → Overview → Alerts.';
}
