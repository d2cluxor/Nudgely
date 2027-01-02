import { mp4Codecs } from './media';
import type { WorkspaceRole } from './tenancy';

/**
 * Promote a winning message (Phase H1): rules for turning a finished campaign, or its A/B winner,
 * into a paid Meta ad. Two kinds:
 *
 *  - `ctwa`: a Click-to-WhatsApp ad on Facebook and Instagram. The ad's button opens a chat with
 *    the brand's WhatsApp number, with a welcome message the shopper can send in one tap.
 *  - `status`: the same ad, also shown in WhatsApp Status (the Updates tab). Meta does not allow
 *    Status on its own: it must run together with Instagram Stories.
 *
 * Meta request shapes follow the Marketing API pages read on 31 Dec 2026 (Graph v27.0):
 *   Click-to-WhatsApp: developers.facebook.com/documentation/ads-commerce/marketing-api/ad-creative/messaging-ads/click-to-whatsapp
 *   WhatsApp Status:   developers.facebook.com/documentation/ads-commerce/marketing-api/ads-in-whatsapp-status
 *   Custom audiences:  developers.facebook.com/docs/marketing-api/audiences/guides/custom-audiences
 * Fields still marked [VERIFY] are not in Meta's public docs and must be checked with a test ad
 * account before go-live.
 *
 * Money: budgets are whole rupees here. Meta takes budgets in the account currency's smallest
 * unit (paise for INR, offset 100) (checked 2 Jan 2027: developers.facebook.com/docs/marketing-api/currencies
 * and .../marketing-api/bidding/overview/budgets).
 */

export const AD_PLACEMENTS = ['ctwa', 'status'] as const;
export type AdPlacement = (typeof AD_PLACEMENTS)[number];

export const AD_PLACEMENT_LABEL: Record<AdPlacement, string> = {
  ctwa: 'Click-to-WhatsApp ad on Facebook and Instagram',
  status: 'WhatsApp Status ad (with Instagram Stories)',
};

export const AD_PROMOTION_STATUSES = [
  'draft',
  'pending_approval',
  'launching',
  'live',
  'paused',
  'completed',
  'failed',
  'cancelled',
] as const;
export type AdPromotionStatus = (typeof AD_PROMOTION_STATUSES)[number];

export const AD_PROMOTION_STATUS_LABEL: Record<AdPromotionStatus, string> = {
  draft: 'Draft',
  pending_approval: 'Waiting for approval',
  launching: 'Creating on Meta',
  live: 'Running',
  paused: 'Paused',
  completed: 'Ended',
  failed: 'Could not create',
  cancelled: 'Cancelled',
};

export const AD_LIMITS = {
  nameMax: 120,
  /** Meta allows longer primary text; its feed ad spec suggests 50-150 characters (checked 2 Jan 2027: facebook.com/business/ads-guide). */
  primaryTextMax: 2000,
  headlineMax: 100,
  welcomeMax: 300,
  /**
   * Our floor; Meta's own minimum daily budget for INR may differ [VERIFY] — not in public docs
   * as of 2 Jan 2027: Meta gives it per ad account (GET /act_{id}/minimum_budgets).
   */
  minDailyInr: 100,
  /** The highest daily cap a brand can set. */
  maxCapInr: 500_000,
  maxDays: 90,
  /** A daily budget needs an ad set that runs longer than 24 hours (Meta). */
  minHours: 24,
  maxGeo: 50,
  ageMin: 18,
  ageMax: 65,
  /**
   * Meta needs a list of roughly this size before an audience delivers [VERIFY] — not in public
   * docs as of 2 Jan 2027 (Meta only reports delivery_status 300 "audience too small").
   */
  minAudience: 100,
  /** Meta takes up to 10,000 people per upload request. */
  uploadBatch: 10_000,
} as const;

export const DEFAULT_ADS_DAILY_CAP_INR = 2000;
export const DEFAULT_WELCOME_TEXT = 'Hi! I saw your ad and want to know more.';

export interface GeoPick {
  /** Meta's targeting key (from the targeting search). */
  key: string;
  name: string;
}

export interface AdTargeting {
  regions: GeoPick[];
  cities: GeoPick[];
  ageMin: number;
  ageMax: number;
  gender: 'all' | 'male' | 'female';
}

export const DEFAULT_TARGETING: AdTargeting = {
  regions: [],
  cities: [],
  ageMin: 18,
  ageMax: 65,
  gender: 'all',
};

export interface PromotionInput {
  name: string;
  placement: AdPlacement;
  primaryText: string;
  headline: string | null;
  welcomeText: string;
  mediaFileId: string | null;
  channelAccountId: string;
  dailyBudgetInr: number;
  startAt: Date;
  endAt: Date;
  targeting: AdTargeting;
  useCustomAudience: boolean;
  launchAs: 'PAUSED' | 'ACTIVE';
  /** A video from the media library (MP4). The image (mediaFileId) is then its cover picture. */
  videoFileId?: string | null;
}

const META_KEY = /^[0-9A-Za-z_-]{1,40}$/;
const clean = (s: string) => s.replace(/\r\n/g, '\n').trim();

/** Reads targeting from stored JSON or a form, dropping anything malformed. */
export function parseTargeting(raw: unknown): AdTargeting {
  const o = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const picks = (v: unknown): GeoPick[] =>
    (Array.isArray(v) ? v : [])
      .map((x) => (x && typeof x === 'object' ? (x as Record<string, unknown>) : {}))
      .filter((x) => typeof x.key === 'string' && META_KEY.test(x.key))
      .map((x) => ({
        key: String(x.key),
        name: typeof x.name === 'string' ? x.name.slice(0, 120) : String(x.key),
      }))
      .slice(0, AD_LIMITS.maxGeo);
  const age = (v: unknown, d: number) => {
    const n = Number(v);
    return Number.isInteger(n) ? n : d;
  };
  const gender = o.gender === 'male' || o.gender === 'female' ? o.gender : 'all';
  return {
    regions: picks(o.regions),
    cities: picks(o.cities),
    ageMin: age(o.ageMin, DEFAULT_TARGETING.ageMin),
    ageMax: age(o.ageMax, DEFAULT_TARGETING.ageMax),
    gender,
  };
}

/** Whole days the ad runs (part days count as a day). */
export function promotionDays(startAt: Date, endAt: Date): number {
  return Math.max(1, Math.ceil((endAt.getTime() - startAt.getTime()) / 86_400_000));
}

/** The most this promotion can spend: daily budget times days. The approver types this. */
export function maxPromotionSpend(dailyBudgetInr: number, startAt: Date, endAt: Date): number {
  return dailyBudgetInr * promotionDays(startAt, endAt);
}

/**
 * Problems that stop a promotion from being saved for approval or launched. `capInr` is the
 * brand's daily cap; `otherDailyInr` the daily budget of its other running promotions.
 */
export function promotionProblems(
  p: PromotionInput,
  opts: { now: Date; capInr: number; otherDailyInr?: number; forLaunch?: boolean },
): string[] {
  const out: string[] = [];
  const name = clean(p.name);
  if (!name || name.length > AD_LIMITS.nameMax)
    out.push('Give the promotion a name (up to 120 characters).');
  if (!AD_PLACEMENTS.includes(p.placement)) out.push('Choose where the ad shows.');
  const text = clean(p.primaryText);
  if (!text) out.push('Write the ad text.');
  else if (text.length > AD_LIMITS.primaryTextMax)
    out.push('The ad text is too long (up to 2,000 characters).');
  if (/\{\{\s*\d+\s*\}\}/.test(text))
    out.push(
      'The ad text still has a {{placeholder}}. Ads go to strangers, so write the words in.',
    );
  if (p.headline && clean(p.headline).length > AD_LIMITS.headlineMax)
    out.push('The headline is too long (up to 100 characters).');
  const welcome = clean(p.welcomeText);
  if (!welcome || welcome.length > AD_LIMITS.welcomeMax)
    out.push('Write the message shoppers send you when they tap the ad (up to 300 characters).');
  if (!p.mediaFileId)
    out.push(
      p.videoFileId
        ? 'Choose a cover picture for the video (Meta needs one).'
        : 'Choose an image for the ad.',
    );
  if (!p.channelAccountId) out.push('Choose the WhatsApp number that chats should open.');

  const b = p.dailyBudgetInr;
  if (!Number.isInteger(b) || b < AD_LIMITS.minDailyInr)
    out.push(
      `The daily budget must be a whole number of rupees, at least ₹${AD_LIMITS.minDailyInr}.`,
    );
  else if (b > opts.capInr)
    out.push(
      `The daily budget is above your brand's daily cap of ${inr(opts.capInr)}. An owner or admin can change the cap in Settings → Ads.`,
    );
  else if (opts.otherDailyInr && b + opts.otherDailyInr > opts.capInr)
    out.push(
      `Your running ads already use ${inr(opts.otherDailyInr)} a day. With this one the total would pass your daily cap of ${inr(opts.capInr)}.`,
    );

  const start = p.startAt.getTime();
  const end = p.endAt.getTime();
  if (!Number.isFinite(start) || !Number.isFinite(end)) out.push('Choose a start and end date.');
  else {
    // A launch may start a few minutes late; the start is moved to now then.
    if (!opts.forLaunch && start < opts.now.getTime() - 10 * 60_000)
      out.push('The start date is in the past.');
    if (end <= opts.now.getTime()) out.push('The end date is in the past.');
    if (end - start < AD_LIMITS.minHours * 3_600_000)
      out.push('Run the ad for more than 24 hours (Meta needs that for a daily budget).');
    if (end - start > AD_LIMITS.maxDays * 86_400_000)
      out.push('Run the ad for at most 90 days. Start a new promotion after that.');
  }

  const t = p.targeting;
  if (
    !Number.isInteger(t.ageMin) ||
    !Number.isInteger(t.ageMax) ||
    t.ageMin < AD_LIMITS.ageMin ||
    t.ageMax > AD_LIMITS.ageMax ||
    t.ageMin > t.ageMax
  )
    out.push('Choose ages from 18 to 65, with the youngest age first.');
  if (t.regions.length + t.cities.length > AD_LIMITS.maxGeo)
    out.push('Pick at most 50 states and cities.');
  return out;
}

const INR = new Intl.NumberFormat('en-IN', {
  style: 'currency',
  currency: 'INR',
  maximumFractionDigits: 0,
});
const inr = (n: number) => INR.format(n);

/** Warnings shown before launch (they do not block it). */
export function promotionWarnings(
  p: { useCustomAudience: boolean; placement: AdPlacement },
  consentedContacts: number | null,
): string[] {
  const out: string[] = [];
  if (
    p.useCustomAudience &&
    consentedContacts !== null &&
    consentedContacts < AD_LIMITS.minAudience
  )
    out.push(
      `Only ${consentedContacts.toLocaleString('en-IN')} contacts have WhatsApp marketing consent. Meta usually needs about ${AD_LIMITS.minAudience} matched people before an audience can run.`,
    );
  if (p.placement === 'status')
    out.push(
      'Meta shows Status ads together with Instagram Stories; it does not run Status on its own.',
    );
  return out;
}

/** Only owners and admins can approve a promotion and start spending. */
export function canLaunchAdSpend(role: WorkspaceRole): boolean {
  return role === 'owner' || role === 'admin';
}

// ---------------------------------------------------------------------------
// Copy from the source template
// ---------------------------------------------------------------------------

/**
 * Ad text from a WhatsApp template body: each {{n}} becomes its fallback (or sample) text, since an
 * ad goes to people we do not know. Personal fields (names) become neutral words.
 */
export function adCopyFromTemplate(
  body: string,
  variables: Record<string, { sample?: string; fallback?: string; binding?: unknown }>,
): string {
  return body
    .replace(/\{\{\s*(\d+)\s*\}\}/g, (_m, n: string) => {
      const v = variables[`body.${n}`];
      const binding =
        v?.binding && typeof v.binding === 'object'
          ? JSON.stringify(v.binding)
          : String(v?.binding ?? '');
      if (/first_name|name/.test(binding)) return 'there';
      return (v?.fallback ?? v?.sample ?? '').trim();
    })
    .replace(/[ \t]{2,}/g, ' ')
    .trim()
    .slice(0, AD_LIMITS.primaryTextMax);
}

// ---------------------------------------------------------------------------
// Custom audiences (DPDP): only consented contacts, hashed before they leave Nudgely
// ---------------------------------------------------------------------------

/** What the screen says about custom audiences. */
export const AD_AUDIENCE_NOTICE =
  'Only contacts who agreed to WhatsApp marketing are used. Their phone numbers are turned into SHA-256 codes on our server before they are sent, so Meta matches them without receiving the numbers. Meta deletes unmatched codes, and we delete the audience from Meta when the promotion ends.';

/** Shown wherever a custom audience is used (migration 112 keeps it up to date). */
export const AD_AUDIENCE_SYNC_NOTICE =
  'Audience kept up to date: people who opt out or are deleted are removed within a day.';

/** Phones removed from a custom audience per request: 10,000, as for adds (checked 2 Jan 2027: developers.facebook.com/docs/marketing-api/reference/custom-audience/users). */
export const AD_AUDIENCE_REMOVE_BATCH = 10_000;
/** Removals that still fail after this many days are dropped (the audience ends with its promotion). */
export const AD_AUDIENCE_REMOVAL_GIVE_UP_DAYS = 7;

/** Wait before retrying a failed removal: 1, 2, 4 … hours, at most 6 (well inside a day). */
export function audienceRemovalRetryMinutes(attempts: number): number {
  return Math.min(60 * 2 ** Math.max(0, attempts - 1), 360);
}

/**
 * Meta's phone normalisation before hashing: digits only, with the country code and without
 * leading zeros or "+". Our numbers are E.164, so this is the digits after "+".
 */
export function normalizePhoneForMeta(e164: string | null | undefined): string | null {
  if (!e164) return null;
  const digits = e164.replace(/\D/g, '').replace(/^0+/, '');
  return digits.length >= 8 && digits.length <= 15 ? digits : null;
}

// ---------------------------------------------------------------------------
// Video ads
// ---------------------------------------------------------------------------

/**
 * Video ads. Meta takes much bigger files (up to 4 GB); the binding limit is our media
 * library, which keeps files up to 16 MB (MAX_MEDIA_BYTES, MP4 with H.264). Length: Meta allows
 * up to 60 minutes in Status and Instagram Stories and up to 241 minutes in the feed, but Stories
 * may split videos of 16 seconds or more into up to three cards, so we cap Status ads at
 * 60 seconds and Click-to-WhatsApp feed ads at 4 minutes (our own limits; checked 2 Jan 2027:
 * facebook.com/business/ads-guide, Facebook feed and Instagram Stories video specs).
 * Tall 9:16 video suits Status and Stories; 1:1 or 4:5 suits feeds.
 */
export const AD_VIDEO_LIMITS = {
  maxBytes: 16 * 1024 * 1024,
  minSeconds: 1,
  maxSeconds: { ctwa: 240, status: 60 } as Record<AdPlacement, number>,
  /** How long a launch waits for Meta to finish processing an uploaded video. */
  processingWaitMs: 90_000,
} as const;

/** Length in seconds from an MP4's "mvhd" box, or null when it cannot be read. */
export function mp4DurationSeconds(b: Uint8Array): number | null {
  const u32 = (i: number) =>
    ((b[i]! << 24) | (b[i + 1]! << 16) | (b[i + 2]! << 8) | b[i + 3]!) >>> 0;
  for (let i = 4; i + 32 <= b.length; i++) {
    // "mvhd" = 6d 76 68 64
    if (b[i] !== 0x6d || b[i + 1] !== 0x76 || b[i + 2] !== 0x68 || b[i + 3] !== 0x64) continue;
    const v = b[i + 4];
    let timescale: number;
    let duration: number;
    if (v === 0) {
      timescale = u32(i + 16);
      duration = u32(i + 20);
    } else if (v === 1) {
      if (i + 40 > b.length) return null;
      timescale = u32(i + 24);
      duration = u32(i + 28) * 2 ** 32 + u32(i + 32);
    } else return null;
    if (!timescale) return null;
    return duration / timescale;
  }
  return null;
}

const isMp4File = (b: Uint8Array) =>
  b.length > 12 && b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70; // "ftyp"

/** Problems with a video for an ad, or null when it is fine. */
export function adVideoProblem(b: Uint8Array, placement: AdPlacement): string | null {
  if (!isMp4File(b)) return 'Choose an MP4 video.';
  if (b.length > AD_VIDEO_LIMITS.maxBytes) return 'The video is too big (up to 16 MB).';
  const codes = mp4Codecs(b);
  if (!codes.some((c) => c === 'avc1' || c === 'avc3'))
    return 'Export the video as MP4 with H.264 video, then upload it again.';
  const secs = mp4DurationSeconds(b);
  if (secs === null) return 'We could not read how long the video is. Export it again as MP4.';
  if (secs < AD_VIDEO_LIMITS.minSeconds) return 'The video is too short (at least 1 second).';
  const max = AD_VIDEO_LIMITS.maxSeconds[placement];
  if (secs > max + 0.5)
    return placement === 'status'
      ? 'Status ads can be up to 60 seconds long. Trim the video.'
      : 'Video ads can be up to 4 minutes long. Trim the video.';
  return null;
}

/**
 * Meta's processing state of an uploaded ad video (status.video_status: ready, processing, error,
 * and `expired` in the video ads guide, which we treat as error) (checked 2 Jan 2027:
 * developers.facebook.com/docs/graph-api/reference/video-status).
 */
export type AdVideoState = 'ready' | 'processing' | 'error';

// ---------------------------------------------------------------------------
// Meta request bodies
// ---------------------------------------------------------------------------

export interface MetaLaunchInput {
  name: string;
  placement: AdPlacement;
  primaryText: string;
  headline: string | null;
  welcomeText: string;
  dailyBudgetInr: number;
  startAt: Date;
  endAt: Date;
  targeting: AdTargeting;
  pageId: string;
  /** The brand's WhatsApp number, E.164. */
  whatsappE164: string;
  audienceId: string | null;
  imageHash: string;
  /** Meta ad video id: then the creative is a video and imageHash its cover picture. */
  videoId?: string | null;
  /** WhatsApp Business phone number id (for the Status identity). */
  phoneNumberId: string | null;
}

const adName = (p: { name: string }) => `Nudgely · ${clean(p.name)}`.slice(0, 200);

/** Campaign: Engagement objective. Created paused; turned on as the last step if asked. */
export function metaCampaignBody(p: Pick<MetaLaunchInput, 'name'>): Record<string, unknown> {
  return {
    name: adName(p),
    objective: 'OUTCOME_ENGAGEMENT',
    special_ad_categories: [],
    // The budget is on the ad set, not shared at campaign level; required since v24 when the
    // budget is not on the campaign (checked 2 Jan 2027: .../marketing-api/bidding/guides/adset-budget-sharing).
    is_adset_budget_sharing_enabled: false,
    status: 'PAUSED',
  };
}

/** Targeting for India: states, cities, ages, gender, the optional custom audience, placements. */
export function metaTargeting(
  p: Pick<MetaLaunchInput, 'targeting' | 'placement' | 'audienceId'>,
): Record<string, unknown> {
  const t = p.targeting;
  const geo: Record<string, unknown> =
    t.regions.length || t.cities.length
      ? {
          ...(t.regions.length ? { regions: t.regions.map((r) => ({ key: r.key })) } : {}),
          ...(t.cities.length ? { cities: t.cities.map((c) => ({ key: c.key })) } : {}),
        }
      : { countries: ['IN'] };
  return {
    geo_locations: geo,
    age_min: t.ageMin,
    age_max: t.ageMax,
    ...(t.gender === 'male' ? { genders: [1] } : t.gender === 'female' ? { genders: [2] } : {}),
    ...(p.audienceId ? { custom_audiences: [{ id: p.audienceId }] } : {}),
    device_platforms: ['mobile'],
    ...(p.placement === 'status'
      ? {
          publisher_platforms: ['instagram', 'whatsapp'],
          instagram_positions: ['story'],
          whatsapp_positions: ['status'],
        }
      : { publisher_platforms: ['facebook', 'instagram'] }),
  };
}

/** Ad set: chats on WhatsApp, billed per impression, daily budget, start and end. */
export function metaAdSetBody(p: MetaLaunchInput, campaignId: string): Record<string, unknown> {
  return {
    name: adName(p),
    campaign_id: campaignId,
    destination_type: 'WHATSAPP',
    billing_event: 'IMPRESSIONS',
    optimization_goal: 'CONVERSATIONS',
    bid_strategy: 'LOWEST_COST_WITHOUT_CAP',
    daily_budget: p.dailyBudgetInr * 100,
    start_time: p.startAt.toISOString(),
    end_time: p.endAt.toISOString(),
    promoted_object: { page_id: p.pageId, whatsapp_phone_number: p.whatsappE164 },
    targeting: metaTargeting(p),
    status: 'PAUSED',
  };
}

/** Creative: image, text, a "Send WhatsApp message" button and the prefilled welcome message. */
export function metaCreativeBody(p: MetaLaunchInput): Record<string, unknown> {
  const welcome = {
    type: 'VISUAL_EDITOR',
    version: 2,
    landing_screen_type: 'welcome_message',
    media_type: 'text',
    text_format: {
      customer_action_type: 'autofill_message',
      message: {
        text: clean(p.welcomeText),
        autofill_message: { content: clean(p.welcomeText) },
      },
    },
  };
  const cta = { type: 'WHATSAPP_MESSAGE', value: { app_destination: 'WHATSAPP' } };
  // Video: AdCreativeVideoData has video_id, image_hash (cover), message, title, call_to_action
  // and page_welcome_message (Meta's reference). [VERIFY] that a CTWA video needs no `link` in
  // call_to_action.value, with a test ad account — not in public docs as of 2 Jan 2027 (the
  // Click-to-WhatsApp guide has no video example).
  const story = p.videoId
    ? {
        video_data: {
          video_id: p.videoId,
          image_hash: p.imageHash,
          message: clean(p.primaryText),
          ...(p.headline && clean(p.headline) ? { title: clean(p.headline) } : {}),
          call_to_action: cta,
          page_welcome_message: welcome,
        },
      }
    : {
        link_data: {
          image_hash: p.imageHash,
          link: 'https://api.whatsapp.com/send',
          message: clean(p.primaryText),
          ...(p.headline && clean(p.headline) ? { name: clean(p.headline) } : {}),
          call_to_action: cta,
          page_welcome_message: welcome,
        },
      };
  return {
    name: adName(p),
    object_story_spec: { page_id: p.pageId, ...story },
    // Status ads show the brand's WhatsApp identity; without it Meta may not deliver to Status.
    // Meta takes a Page id, a Page WhatsApp number id or a "WhatsApp Business Account to Number"
    // id here; we send the Cloud API phone number id. [VERIFY] that this is the last kind — not
    // in public docs as of 2 Jan 2027; a test Status ad settles it.
    ...(p.placement === 'status' && p.phoneNumberId
      ? {
          wamo_whatsapp_identity_spec: {
            wamo_whatsapp_identity_id: p.phoneNumberId,
            whatsapp_phone_number: p.whatsappE164,
          },
        }
      : {}),
  };
}

// ---------------------------------------------------------------------------
// Results from Meta
// ---------------------------------------------------------------------------

export interface AdInsightDay {
  day: string;
  spendInr: number;
  impressions: number;
  reach: number;
  clicks: number;
  conversations: number;
}

/** Meta's action type for a chat started from a messaging ad (checked 2 Jan 2027: developers.facebook.com/docs/marketing-api/reference/ads-action-stats). */
export const CONVERSATION_ACTION = 'onsite_conversion.messaging_conversation_started_7d';

const num = (v: unknown) => {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : 0;
};

/** One row of `/insights?time_increment=1` into a day of numbers. */
export function parseInsightRow(row: Record<string, unknown>): AdInsightDay | null {
  const day =
    typeof row.date_start === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(row.date_start)
      ? row.date_start
      : null;
  if (!day) return null;
  const actions = Array.isArray(row.actions) ? (row.actions as Array<Record<string, unknown>>) : [];
  const conv = actions.find((a) => a.action_type === CONVERSATION_ACTION);
  return {
    day,
    spendInr: Math.round(num(row.spend) * 100) / 100,
    impressions: Math.trunc(num(row.impressions)),
    reach: Math.trunc(num(row.reach)),
    clicks: Math.trunc(num(row.clicks)),
    conversations: Math.trunc(num(conv?.value)),
  };
}

export type MetaAdState =
  'in_review' | 'running' | 'paused' | 'rejected' | 'issues' | 'ended' | 'unknown';

/** Meta's effective_status in plain words. */
export function metaAdState(effectiveStatus: string | null | undefined): MetaAdState {
  switch (effectiveStatus) {
    case 'PENDING_REVIEW':
    case 'IN_PROCESS':
    case 'PREAPPROVED':
      return 'in_review';
    case 'ACTIVE':
      return 'running';
    case 'PAUSED':
    case 'CAMPAIGN_PAUSED':
    case 'ADSET_PAUSED':
      return 'paused';
    case 'DISAPPROVED':
      return 'rejected';
    case 'WITH_ISSUES':
    case 'PENDING_BILLING_INFO':
      return 'issues';
    case 'ARCHIVED':
    case 'DELETED':
      return 'ended';
    default:
      return 'unknown';
  }
}

export const META_AD_STATE_LABEL: Record<MetaAdState, string> = {
  in_review: 'Meta is reviewing the ad',
  running: 'Running on Meta',
  paused: 'Paused on Meta',
  rejected: 'Meta rejected the ad',
  issues: 'Meta reports a problem (often billing)',
  ended: 'Ended on Meta',
  unknown: 'Not checked yet',
};

export interface PromotionTotals {
  spendInr: number;
  impressions: number;
  clicks: number;
  conversations: number;
  /** Chats that started from the ad and reached Nudgely (ad_clicks). */
  chats: number;
  orders: number;
  revenueInr: number;
}

/** Cost per chat and return on ad spend; null when there is nothing to divide by. */
export function promotionRatios(t: PromotionTotals): {
  costPerChat: number | null;
  roas: number | null;
  ctr: number | null;
} {
  const chats = Math.max(t.chats, t.conversations);
  return {
    costPerChat: chats > 0 ? Math.round((t.spendInr / chats) * 100) / 100 : null,
    roas: t.spendInr > 0 ? Math.round((t.revenueInr / t.spendInr) * 100) / 100 : null,
    ctr: t.impressions > 0 ? Math.round((t.clicks / t.impressions) * 10_000) / 100 : null,
  };
}
