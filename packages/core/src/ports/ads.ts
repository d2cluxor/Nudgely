import type { AdInsightDay, AdVideoState } from '../ad-promotions';
import type { SecretHandle } from './common';

/**
 * Meta Marketing API port (Phase H1: promote a winning message). The live adapter is
 * MetaMarketingAdsProvider (packages/adapters/src/meta-ads.ts); SandboxAdsProvider answers the
 * same calls in memory for tests and local runs.
 *
 * Token: a user or system-user access token with ads_management and ads_read, plus
 * pages_show_list, pages_read_engagement and pages_manage_ads for the Page that runs the ads,
 * and business_management for business-owned ad accounts (checked 2 Jan 2027:
 * developers.facebook.com/docs/permissions; Meta's App Review still has to grant them).
 */
export interface AdsContext {
  workspaceId: string;
  /** Meta ad account id, digits only (without "act_"). */
  adAccountId: string;
  credentials: SecretHandle;
  requestId: string;
  signal?: AbortSignal;
}

export interface MetaAdAccount {
  id: string;
  name: string;
  currency: string;
  /** Meta's account_status: 1 = active. */
  active: boolean;
}

export interface MetaPage {
  id: string;
  name: string;
}

export interface GeoOption {
  key: string;
  name: string;
  type: 'region' | 'city';
  /** For a city: its state. */
  region?: string;
}

export interface AdsProvider {
  readonly id: 'meta' | 'sandbox';
  /** Facebook Login for Business: swap the popup's code for a token. */
  exchangeCode(code: string): Promise<string>;
  listAdAccounts(token: string): Promise<MetaAdAccount[]>;
  listPages(token: string): Promise<MetaPage[]>;
  /** Indian states or cities for targeting. */
  searchGeo(ctx: AdsContext, query: string, type: 'region' | 'city'): Promise<GeoOption[]>;
  /** Estimated audience size for a targeting spec, or null when Meta has no figure yet. */
  reachEstimate(
    ctx: AdsContext,
    targeting: Record<string, unknown>,
  ): Promise<{ lower: number; upper: number } | null>;
  uploadImage(ctx: AdsContext, bytes: Buffer, filename: string): Promise<string>;
  createCampaign(ctx: AdsContext, body: Record<string, unknown>): Promise<string>;
  createAdSet(ctx: AdsContext, body: Record<string, unknown>): Promise<string>;
  createCreative(ctx: AdsContext, body: Record<string, unknown>): Promise<string>;
  createAd(ctx: AdsContext, body: Record<string, unknown>): Promise<string>;
  /** Pause or turn on a campaign, ad set or ad. */
  setStatus(ctx: AdsContext, objectId: string, status: 'ACTIVE' | 'PAUSED'): Promise<void>;
  createCustomAudience(ctx: AdsContext, name: string, description: string): Promise<string>;
  /** Adds SHA-256 hashed phones (Meta's PHONE schema). One call per batch of at most 10,000. */
  addAudienceUsers(
    ctx: AdsContext,
    audienceId: string,
    hashes: string[],
    session: { id: number; batch: number; last: boolean; estimatedTotal: number },
  ): Promise<number>;
  /**
   * Removes SHA-256 hashed phones from a custom audience (DELETE /{audience}/users, PHONE
   * schema). One call per batch of at most 10,000 (checked 2 Jan 2027:
   * developers.facebook.com/docs/marketing-api/reference/custom-audience/users).
   */
  removeAudienceUsers(ctx: AdsContext, audienceId: string, hashes: string[]): Promise<number>;
  deleteAudience(ctx: AdsContext, audienceId: string): Promise<void>;
  /** Uploads an ad video to the ad account's library; returns Meta's video id. */
  uploadVideo(ctx: AdsContext, bytes: Buffer, filename: string): Promise<string>;
  /** Whether Meta has finished processing an uploaded video. */
  videoStatus(ctx: AdsContext, videoId: string): Promise<AdVideoState>;
  adStatus(
    ctx: AdsContext,
    adId: string,
  ): Promise<{ effectiveStatus: string; feedback: string | null }>;
  /** Daily numbers for a campaign between two dates (YYYY-MM-DD, ad account time zone). */
  insights(
    ctx: AdsContext,
    campaignId: string,
    since: string,
    until: string,
  ): Promise<AdInsightDay[]>;
}
