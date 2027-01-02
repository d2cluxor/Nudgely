import { createHash } from 'node:crypto';
import {
  metaErrorKind,
  metaGraphVersion,
  parseInsightRow,
  type AdInsightDay,
  type AdVideoState,
} from '@nudgely/core';
import {
  ProviderError,
  type AdsContext,
  type AdsProvider,
  type GeoOption,
  type MetaAdAccount,
  type MetaPage,
} from '@nudgely/core/ports';

/**
 * Meta Marketing API adapter for "Promote a winning message" (Phase H1). Graph v27.0 by default
 * (META_GRAPH_VERSION overrides). Endpoints used, as read in Meta's docs on 31 Dec 2026:
 *
 *   POST /act_{id}/campaigns, /adsets, /adcreatives, /ads     Click-to-WhatsApp guide
 *   POST /act_{id}/adimages  (bytes, base64)                   ad image reference
 *   POST /act_{id}/customaudiences, POST /{audience}/users     custom audience guide
 *   DELETE /{audience}/users  {payload:{schema,data}}         custom audience guide (remove users)
 *   POST /act_{id}/advideos  (multipart `source`, `name`)      ad videos reference
 *   GET  /{video}?fields=status                                video ads guide (checked 2 Jan 2027)
 *   GET  /act_{id}/reachestimate?targeting_spec=…              reach estimate reference
 *   GET  /{campaign}/insights?time_increment=1                 insights reference
 *   GET  /search?type=adgeolocation                            targeting search
 *   GET  /me/adaccounts, /me/accounts                          ad accounts and Pages of the token
 *
 * Checked 2 Jan 2027: JSON request bodies (the Click-to-WhatsApp guide sends the ad set, creative
 * and ad as JSON), and reachestimate's users_lower_bound / users_upper_bound (-1 when Meta has
 * no estimate). ad_review_feedback is stored as raw JSON, so its inner shape does not matter.
 * [VERIFY before go-live] that /me/accounts lists business-owned Pages for a system-user token —
 * not in public docs as of 2 Jan 2027; a system-user token on a test business settles it.
 */
export interface MetaAdsOptions {
  graphVersion?: string;
  baseUrl?: string;
  appId?: string;
  appSecret?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

type Json = Record<string, unknown>;
const ID = /^\d{5,30}$/;
const str = (v: unknown) => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '');

export class MetaMarketingAdsProvider implements AdsProvider {
  readonly id = 'meta' as const;
  readonly #base: string;
  readonly #fetch: typeof fetch;
  readonly #timeout: number;
  readonly #appId?: string;
  readonly #appSecret?: string;

  constructor(opts: MetaAdsOptions = {}) {
    this.#base = `${(opts.baseUrl ?? 'https://graph.facebook.com').replace(/\/+$/, '')}/${metaGraphVersion(opts.graphVersion)}`;
    this.#fetch = opts.fetch ?? fetch;
    this.#timeout = opts.timeoutMs ?? 30_000;
    this.#appId = opts.appId;
    this.#appSecret = opts.appSecret;
  }

  async #request(
    token: string | null,
    method: string,
    path: string,
    body?: Json | FormData,
    signal?: AbortSignal,
  ): Promise<Json> {
    const form = typeof FormData !== 'undefined' && body instanceof FormData;
    const s = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(this.#timeout)])
      : AbortSignal.timeout(this.#timeout);
    let res: Response;
    try {
      res = await this.#fetch(`${this.#base}${path}`, {
        method,
        headers: {
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...(body && !form ? { 'content-type': 'application/json' } : {}),
        },
        body: form ? (body as FormData) : body ? JSON.stringify(body) : undefined,
        signal: s,
      });
    } catch {
      throw new ProviderError('provider_unavailable', true, 'network');
    }
    const data = ((await res.json().catch(() => ({}))) ?? {}) as Json;
    if (!res.ok || data.error) {
      const err = (data.error ?? {}) as { code?: number; error_subcode?: number };
      const { kind, retryable } = metaErrorKind(err.code, res.status);
      throw new ProviderError(
        kind,
        retryable,
        err.code !== undefined
          ? `${err.code}${err.error_subcode ? `/${err.error_subcode}` : ''}`
          : `http_${res.status}`,
      );
    }
    return data;
  }

  #with<T>(ctx: AdsContext, fn: (token: string) => Promise<T>): Promise<T> {
    return ctx.credentials.use((secret) => fn(secret.toString('utf8')));
  }

  #act(ctx: AdsContext): string {
    if (!ID.test(ctx.adAccountId))
      throw new ProviderError('bad_request', false, 'missing_ad_account');
    return `/act_${ctx.adAccountId}`;
  }

  async #create(ctx: AdsContext, edge: string, body: Json): Promise<string> {
    const r = await this.#with(ctx, (t) =>
      this.#request(t, 'POST', `${this.#act(ctx)}/${edge}`, body, ctx.signal),
    );
    const id = str(r.id);
    if (!ID.test(id)) throw new ProviderError('unknown', false, `no_${edge}_id`);
    return id;
  }

  async exchangeCode(code: string): Promise<string> {
    if (!this.#appId || !this.#appSecret)
      throw new ProviderError('bad_request', false, 'meta_app_not_configured');
    const q = new URLSearchParams({ client_id: this.#appId, client_secret: this.#appSecret, code });
    const r = await this.#request(null, 'GET', `/oauth/access_token?${q}`);
    const token = str(r.access_token);
    if (!token) throw new ProviderError('auth_expired', false, 'no_token');
    return token;
  }

  async listAdAccounts(token: string): Promise<MetaAdAccount[]> {
    const r = await this.#request(
      token,
      'GET',
      `/me/adaccounts?fields=account_id,name,currency,account_status&limit=100`,
    );
    return (Array.isArray(r.data) ? (r.data as Json[]) : [])
      .map((a) => ({
        id: str(a.account_id),
        name: str(a.name).slice(0, 200),
        currency: str(a.currency).slice(0, 3),
        active: Number(a.account_status) === 1,
      }))
      .filter((a) => ID.test(a.id));
  }

  async listPages(token: string): Promise<MetaPage[]> {
    const r = await this.#request(token, 'GET', `/me/accounts?fields=id,name&limit=100`);
    return (Array.isArray(r.data) ? (r.data as Json[]) : [])
      .map((p) => ({ id: str(p.id), name: str(p.name).slice(0, 200) }))
      .filter((p) => ID.test(p.id));
  }

  async searchGeo(ctx: AdsContext, query: string, type: 'region' | 'city'): Promise<GeoOption[]> {
    const q = new URLSearchParams({
      type: 'adgeolocation',
      location_types: JSON.stringify([type]),
      country_code: 'IN',
      q: query.slice(0, 60),
      limit: '15',
    });
    const r = await this.#with(ctx, (t) =>
      this.#request(t, 'GET', `/search?${q}`, undefined, ctx.signal),
    );
    return (Array.isArray(r.data) ? (r.data as Json[]) : [])
      .filter((g) => str(g.country_code) === 'IN' && str(g.type) === type)
      .map((g) => ({
        key: str(g.key),
        name: str(g.name).slice(0, 120),
        type,
        ...(g.region ? { region: str(g.region).slice(0, 120) } : {}),
      }))
      .filter((g) => /^[0-9A-Za-z_-]{1,40}$/.test(g.key));
  }

  async reachEstimate(
    ctx: AdsContext,
    targeting: Json,
  ): Promise<{ lower: number; upper: number } | null> {
    const q = new URLSearchParams({ targeting_spec: JSON.stringify(targeting) });
    const r = await this.#with(ctx, (t) =>
      this.#request(t, 'GET', `${this.#act(ctx)}/reachestimate?${q}`, undefined, ctx.signal),
    );
    const d = (
      r.data && typeof r.data === 'object' ? (Array.isArray(r.data) ? r.data[0] : r.data) : {}
    ) as Json;
    if (d.estimate_ready === false) return null;
    const lower = Number(d.users_lower_bound);
    const upper = Number(d.users_upper_bound);
    return Number.isFinite(lower) && Number.isFinite(upper) && upper > 0 ? { lower, upper } : null;
  }

  async uploadImage(ctx: AdsContext, bytes: Buffer, filename: string): Promise<string> {
    const name = filename.replace(/[^\w.-]/g, '_').slice(0, 80) || 'ad.jpg';
    const r = await this.#with(ctx, (t) =>
      this.#request(
        t,
        'POST',
        `${this.#act(ctx)}/adimages`,
        { bytes: bytes.toString('base64'), name },
        ctx.signal,
      ),
    );
    const images = (r.images ?? {}) as Record<string, Json>;
    const first = Object.values(images)[0];
    const hash = str(first?.hash);
    if (!hash) throw new ProviderError('unknown', false, 'no_image_hash');
    return hash;
  }

  createCampaign(ctx: AdsContext, body: Json) {
    return this.#create(ctx, 'campaigns', body);
  }
  createAdSet(ctx: AdsContext, body: Json) {
    return this.#create(ctx, 'adsets', body);
  }
  createCreative(ctx: AdsContext, body: Json) {
    return this.#create(ctx, 'adcreatives', body);
  }
  createAd(ctx: AdsContext, body: Json) {
    return this.#create(ctx, 'ads', body);
  }

  async setStatus(ctx: AdsContext, objectId: string, status: 'ACTIVE' | 'PAUSED'): Promise<void> {
    if (!ID.test(objectId)) throw new ProviderError('bad_request', false, 'bad_object_id');
    await this.#with(ctx, (t) => this.#request(t, 'POST', `/${objectId}`, { status }, ctx.signal));
  }

  createCustomAudience(ctx: AdsContext, name: string, description: string): Promise<string> {
    return this.#create(ctx, 'customaudiences', {
      name: name.slice(0, 200),
      description: description.slice(0, 500),
      subtype: 'CUSTOM',
      customer_file_source: 'USER_PROVIDED_ONLY',
    });
  }

  async addAudienceUsers(
    ctx: AdsContext,
    audienceId: string,
    hashes: string[],
    session: { id: number; batch: number; last: boolean; estimatedTotal: number },
  ): Promise<number> {
    if (!ID.test(audienceId)) throw new ProviderError('bad_request', false, 'bad_audience_id');
    if (hashes.length > 10_000) throw new ProviderError('bad_request', false, 'batch_too_large');
    const r = await this.#with(ctx, (t) =>
      this.#request(
        t,
        'POST',
        `/${audienceId}/users`,
        {
          payload: { schema: 'PHONE', data: hashes },
          session: {
            session_id: session.id,
            batch_seq: session.batch,
            last_batch_flag: session.last,
            estimated_num_total: session.estimatedTotal,
          },
        },
        ctx.signal,
      ),
    );
    return Number(r.num_received ?? hashes.length);
  }

  /**
   * DELETE /{audience}/users with the same PHONE schema the upload used. Meta's guide shows the
   * removal as DELETE with `payload` (schema, data) and no session; POST with method=DELETE is
   * its documented alternative. 10,000 per request applies to removals too (checked 2 Jan 2027:
   * developers.facebook.com/docs/marketing-api/reference/custom-audience/users).
   */
  async removeAudienceUsers(
    ctx: AdsContext,
    audienceId: string,
    hashes: string[],
  ): Promise<number> {
    if (!ID.test(audienceId)) throw new ProviderError('bad_request', false, 'bad_audience_id');
    if (hashes.length > 10_000) throw new ProviderError('bad_request', false, 'batch_too_large');
    if (hashes.some((h) => !/^[0-9a-f]{64}$/.test(h)))
      throw new ProviderError('bad_request', false, 'not_hashed');
    if (!hashes.length) return 0;
    const r = await this.#with(ctx, (t) =>
      this.#request(
        t,
        'DELETE',
        `/${audienceId}/users`,
        { payload: { schema: 'PHONE', data: hashes } },
        ctx.signal,
      ),
    );
    return Number(r.num_received ?? hashes.length);
  }

  /** Simple (non-resumable) upload: our library keeps files up to 16 MB. */
  async uploadVideo(ctx: AdsContext, bytes: Buffer, filename: string): Promise<string> {
    const name = filename.replace(/[^\w.-]/g, '_').slice(0, 80) || 'ad.mp4';
    const form = new FormData();
    form.append('name', name);
    form.append('source', new Blob([new Uint8Array(bytes)], { type: 'video/mp4' }), name);
    const r = await this.#with(ctx, (t) =>
      this.#request(t, 'POST', `${this.#act(ctx)}/advideos`, form, ctx.signal),
    );
    const id = str(r.id);
    if (!ID.test(id)) throw new ProviderError('unknown', false, 'no_advideos_id');
    return id;
  }

  /** status.video_status: 'ready', 'processing', 'error', 'expired' (checked 2 Jan 2027: graph-api/reference/video-status, video ads guide). */
  async videoStatus(ctx: AdsContext, videoId: string): Promise<AdVideoState> {
    if (!ID.test(videoId)) throw new ProviderError('bad_request', false, 'bad_video_id');
    const r = await this.#with(ctx, (t) =>
      this.#request(t, 'GET', `/${videoId}?fields=status`, undefined, ctx.signal),
    );
    const st = str((r.status as Json | undefined)?.video_status).toLowerCase();
    if (st === 'ready') return 'ready';
    if (st === 'error' || st === 'upload_failed' || st === 'expired') return 'error';
    return 'processing';
  }

  async deleteAudience(ctx: AdsContext, audienceId: string): Promise<void> {
    if (!ID.test(audienceId)) return;
    await this.#with(ctx, (t) =>
      this.#request(t, 'DELETE', `/${audienceId}`, undefined, ctx.signal),
    );
  }

  async adStatus(
    ctx: AdsContext,
    adId: string,
  ): Promise<{ effectiveStatus: string; feedback: string | null }> {
    if (!ID.test(adId)) throw new ProviderError('bad_request', false, 'bad_ad_id');
    const r = await this.#with(ctx, (t) =>
      this.#request(
        t,
        'GET',
        `/${adId}?fields=effective_status,ad_review_feedback`,
        undefined,
        ctx.signal,
      ),
    );
    const fb =
      r.ad_review_feedback && typeof r.ad_review_feedback === 'object'
        ? JSON.stringify(r.ad_review_feedback)
        : null;
    return {
      effectiveStatus: str(r.effective_status).slice(0, 40),
      feedback: fb ? fb.slice(0, 500) : null,
    };
  }

  async insights(
    ctx: AdsContext,
    campaignId: string,
    since: string,
    until: string,
  ): Promise<AdInsightDay[]> {
    if (!ID.test(campaignId)) throw new ProviderError('bad_request', false, 'bad_campaign_id');
    const q = new URLSearchParams({
      fields: 'spend,impressions,reach,clicks,actions',
      time_increment: '1',
      time_range: JSON.stringify({ since, until }),
      limit: '100',
    });
    const r = await this.#with(ctx, (t) =>
      this.#request(t, 'GET', `/${campaignId}/insights?${q}`, undefined, ctx.signal),
    );
    return (Array.isArray(r.data) ? (r.data as Json[]) : [])
      .map(parseInsightRow)
      .filter((x): x is AdInsightDay => x !== null);
  }
}

/** Lowercase hex SHA-256 (sandbox image hashes). */
const sha256Hex = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');

// ---------------------------------------------------------------------------
// Sandbox
// ---------------------------------------------------------------------------

/**
 * In-memory Marketing API for tests and local runs: deterministic ids, nothing leaves the
 * process, no money. Ads start in review and are "ACTIVE" after the first status check.
 */
export class SandboxAdsProvider implements AdsProvider {
  readonly id = 'sandbox' as const;
  #seq = 0;
  readonly objects = new Map<
    string,
    { kind: string; body: Record<string, unknown>; status: string }
  >();
  readonly audiences = new Map<string, string[]>();
  readonly calls: string[] = [];
  /** Set to make the next create call of this kind fail (tests). */
  failNext: string | null = null;

  #id(): string {
    this.#seq += 1;
    return `90${String(Date.now()).slice(-8)}${String(this.#seq).padStart(4, '0')}`;
  }

  async #create(kind: string, body: Record<string, unknown>): Promise<string> {
    this.calls.push(kind);
    if (this.failNext === kind) {
      this.failNext = null;
      throw new ProviderError('bad_request', false, '100');
    }
    const id = this.#id();
    this.objects.set(id, { kind, body, status: String(body.status ?? 'PAUSED') });
    return id;
  }

  async exchangeCode(code: string): Promise<string> {
    if (!code) throw new ProviderError('auth_expired', false, 'no_token');
    return `sandbox-ads-token-${code.slice(0, 8)}`;
  }
  async listAdAccounts(): Promise<MetaAdAccount[]> {
    return [{ id: '1000000001', name: 'Test ad account (sandbox)', currency: 'INR', active: true }];
  }
  async listPages(): Promise<MetaPage[]> {
    return [{ id: '2000000001', name: 'Test Page (sandbox)' }];
  }
  async searchGeo(_ctx: AdsContext, query: string, type: 'region' | 'city'): Promise<GeoOption[]> {
    const regions: Array<[string, string]> = [
      ['1728', 'Maharashtra'],
      ['1729', 'Karnataka'],
      ['1730', 'Delhi'],
      ['1731', 'Tamil Nadu'],
      ['1732', 'Gujarat'],
      ['1733', 'West Bengal'],
      ['1734', 'Telangana'],
      ['1735', 'Uttar Pradesh'],
    ];
    const cities: Array<[string, string, string]> = [
      ['2295424', 'Mumbai', 'Maharashtra'],
      ['2295425', 'Pune', 'Maharashtra'],
      ['2295426', 'Bengaluru', 'Karnataka'],
      ['2295427', 'New Delhi', 'Delhi'],
      ['2295428', 'Chennai', 'Tamil Nadu'],
      ['2295429', 'Ahmedabad', 'Gujarat'],
      ['2295430', 'Kolkata', 'West Bengal'],
      ['2295431', 'Hyderabad', 'Telangana'],
      ['2295432', 'Lucknow', 'Uttar Pradesh'],
      ['2295433', 'Jaipur', 'Rajasthan'],
    ];
    const q = query.trim().toLowerCase();
    if (type === 'region')
      return regions
        .filter(([, n]) => n.toLowerCase().includes(q))
        .map(([key, name]) => ({ key, name, type }));
    return cities
      .filter(([, n]) => n.toLowerCase().includes(q))
      .map(([key, name, region]) => ({ key, name, type, region }));
  }
  async reachEstimate(
    _ctx: AdsContext,
    targeting: Record<string, unknown>,
  ): Promise<{ lower: number; upper: number }> {
    const geo = (targeting.geo_locations ?? {}) as { regions?: unknown[]; cities?: unknown[] };
    const places = (geo.regions?.length ?? 0) + (geo.cities?.length ?? 0);
    const base = places ? places * 1_200_000 : 380_000_000;
    const ageSpan = Number(targeting.age_max ?? 65) - Number(targeting.age_min ?? 18) + 1;
    const g = Array.isArray(targeting.genders) ? 0.5 : 1;
    const aud = Array.isArray(targeting.custom_audiences) ? 0.001 : 1;
    const mid = Math.max(1000, Math.round(base * (ageSpan / 48) * g * aud));
    return { lower: Math.round(mid * 0.85), upper: Math.round(mid * 1.15) };
  }
  async uploadImage(_ctx: AdsContext, bytes: Buffer): Promise<string> {
    this.calls.push('adimages');
    return sha256Hex(bytes.toString('base64')).slice(0, 32);
  }
  createCampaign(_ctx: AdsContext, body: Record<string, unknown>) {
    return this.#create('campaigns', body);
  }
  createAdSet(_ctx: AdsContext, body: Record<string, unknown>) {
    return this.#create('adsets', body);
  }
  createCreative(_ctx: AdsContext, body: Record<string, unknown>) {
    return this.#create('adcreatives', body);
  }
  createAd(_ctx: AdsContext, body: Record<string, unknown>) {
    return this.#create('ads', { ...body, status: body.status ?? 'PAUSED' });
  }
  async setStatus(_ctx: AdsContext, objectId: string, status: 'ACTIVE' | 'PAUSED'): Promise<void> {
    this.calls.push(`status:${status}`);
    const o = this.objects.get(objectId);
    if (o) o.status = status;
  }
  async createCustomAudience(_ctx: AdsContext, name: string): Promise<string> {
    const id = await this.#create('customaudiences', { name });
    this.audiences.set(id, []);
    return id;
  }
  async addAudienceUsers(_ctx: AdsContext, audienceId: string, hashes: string[]): Promise<number> {
    if (hashes.some((h) => !/^[0-9a-f]{64}$/.test(h)))
      throw new ProviderError('bad_request', false, 'not_hashed');
    this.audiences.get(audienceId)?.push(...hashes);
    return hashes.length;
  }
  /** Every removal, in order (tests check what left each audience). */
  readonly removals: Array<{ audienceId: string; hashes: string[] }> = [];
  async removeAudienceUsers(
    _ctx: AdsContext,
    audienceId: string,
    hashes: string[],
  ): Promise<number> {
    this.calls.push('remove_audience_users');
    if (this.failNext === 'remove_audience_users') {
      this.failNext = null;
      throw new ProviderError('provider_unavailable', true, 'http_503');
    }
    if (hashes.some((h) => !/^[0-9a-f]{64}$/.test(h)))
      throw new ProviderError('bad_request', false, 'not_hashed');
    this.removals.push({ audienceId, hashes: [...hashes] });
    const list = this.audiences.get(audienceId);
    if (list)
      this.audiences.set(
        audienceId,
        list.filter((h) => !hashes.includes(h)),
      );
    return hashes.length;
  }
  /** Status checks a video needs before it is ready (tests can raise it). */
  videoChecksUntilReady = 1;
  readonly #videoChecks = new Map<string, number>();
  async uploadVideo(_ctx: AdsContext, bytes: Buffer, filename: string): Promise<string> {
    const id = await this.#create('advideos', { filename, bytes: bytes.length });
    this.#videoChecks.set(id, 0);
    return id;
  }
  async videoStatus(_ctx: AdsContext, videoId: string): Promise<AdVideoState> {
    this.calls.push('video_status');
    if (!this.#videoChecks.has(videoId)) return 'error';
    const n = (this.#videoChecks.get(videoId) ?? 0) + 1;
    this.#videoChecks.set(videoId, n);
    return n >= this.videoChecksUntilReady ? 'ready' : 'processing';
  }
  async deleteAudience(_ctx: AdsContext, audienceId: string): Promise<void> {
    this.calls.push('delete_audience');
    this.audiences.delete(audienceId);
  }
  async adStatus(
    _ctx: AdsContext,
    adId: string,
  ): Promise<{ effectiveStatus: string; feedback: string | null }> {
    const o = this.objects.get(adId);
    return {
      effectiveStatus: o?.status === 'ACTIVE' ? 'ACTIVE' : o ? 'PAUSED' : 'DELETED',
      feedback: null,
    };
  }
  async insights(
    _ctx: AdsContext,
    campaignId: string,
    since: string,
    until: string,
  ): Promise<AdInsightDay[]> {
    const out: AdInsightDay[] = [];
    if (!this.objects.has(campaignId)) return out;
    const end = new Date(`${until}T00:00:00Z`);
    for (
      let d = new Date(`${since}T00:00:00Z`);
      d <= end && out.length < 100;
      d = new Date(d.getTime() + 86_400_000)
    ) {
      out.push({
        day: d.toISOString().slice(0, 10),
        spendInr: 450,
        impressions: 12_000,
        reach: 9_000,
        clicks: 240,
        conversations: 18,
      });
    }
    return out;
  }
}
