import { describe, expect, it } from 'vitest';
import { ProviderError, type AdsContext } from '@nudgely/core/ports';
import { MetaMarketingAdsProvider, SandboxAdsProvider } from './meta-ads';

type Call = {
  method: string;
  url: string;
  body: Record<string, unknown> | null;
  auth: string | null;
};

function fakeFetch(responses: Array<{ status?: number; json: unknown }>) {
  const calls: Call[] = [];
  const fn = (async (input: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    calls.push({
      method: init?.method ?? 'GET',
      url: String(input),
      body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null,
      auth: headers.get('authorization'),
    });
    const r = responses.shift() ?? { json: {} };
    return new Response(JSON.stringify(r.json), {
      status: r.status ?? 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  return { fn, calls };
}

const ctx: AdsContext = {
  workspaceId: 'ws',
  adAccountId: '1234567890',
  requestId: 'r1',
  credentials: { use: (fn) => fn(Buffer.from('EAAtoken', 'utf8')) },
};

describe('MetaMarketingAdsProvider', () => {
  it('creates a campaign under act_<id> with the token as a bearer header', async () => {
    const f = fakeFetch([{ json: { id: '120000000000001' } }]);
    const p = new MetaMarketingAdsProvider({ fetch: f.fn, graphVersion: 'v27.0' });
    expect(await p.createCampaign(ctx, { name: 'x', objective: 'OUTCOME_ENGAGEMENT' })).toBe(
      '120000000000001',
    );
    expect(f.calls[0]).toMatchObject({
      method: 'POST',
      url: 'https://graph.facebook.com/v27.0/act_1234567890/campaigns',
      auth: 'Bearer EAAtoken',
      body: { name: 'x', objective: 'OUTCOME_ENGAGEMENT' },
    });
  });

  it('maps Meta errors to ProviderError with code and subcode', async () => {
    const f = fakeFetch([
      { status: 400, json: { error: { code: 200, error_subcode: 1870050, message: 'no' } } },
    ]);
    const p = new MetaMarketingAdsProvider({ fetch: f.fn });
    const err = await p.createAdSet(ctx, {}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as ProviderError).providerCode).toBe('200/1870050');
  });

  it('uploads hashed phones in Meta’s PHONE schema with a session', async () => {
    const f = fakeFetch([{ json: { num_received: 2 } }]);
    const p = new MetaMarketingAdsProvider({ fetch: f.fn });
    const h = 'a'.repeat(64);
    expect(
      await p.addAudienceUsers(ctx, '23850000000001', [h, h], {
        id: 7,
        batch: 1,
        last: true,
        estimatedTotal: 2,
      }),
    ).toBe(2);
    expect(f.calls[0]!.url).toMatch(/\/23850000000001\/users$/);
    expect(f.calls[0]!.body).toEqual({
      payload: { schema: 'PHONE', data: [h, h] },
      session: { session_id: 7, batch_seq: 1, last_batch_flag: true, estimated_num_total: 2 },
    });
    await expect(
      p.addAudienceUsers(ctx, '23850000000001', Array(10_001).fill(h), {
        id: 1,
        batch: 1,
        last: true,
        estimatedTotal: 1,
      }),
    ).rejects.toThrow();
  });

  it('reads reach estimates, Indian places and daily insights', async () => {
    const f = fakeFetch([
      {
        json: {
          data: { users_lower_bound: 1200000, users_upper_bound: 1400000, estimate_ready: true },
        },
      },
      {
        json: {
          data: [
            { key: '1728', name: 'Maharashtra', type: 'region', country_code: 'IN' },
            { key: '99', name: 'Elsewhere', type: 'region', country_code: 'US' },
          ],
        },
      },
      {
        json: {
          data: [
            {
              date_start: '2027-01-06',
              spend: '100.5',
              impressions: '1000',
              reach: '800',
              clicks: '20',
              actions: [],
            },
          ],
        },
      },
    ]);
    const p = new MetaMarketingAdsProvider({ fetch: f.fn });
    expect(await p.reachEstimate(ctx, { geo_locations: { countries: ['IN'] } })).toEqual({
      lower: 1200000,
      upper: 1400000,
    });
    expect(f.calls[0]!.url).toContain('/act_1234567890/reachestimate?targeting_spec=');
    expect(await p.searchGeo(ctx, 'Maha', 'region')).toEqual([
      { key: '1728', name: 'Maharashtra', type: 'region' },
    ]);
    expect(f.calls[1]!.url).toContain('type=adgeolocation');
    expect(f.calls[1]!.url).toContain('country_code=IN');
    const days = await p.insights(ctx, '120000000000001', '2027-01-06', '2027-01-06');
    expect(days).toEqual([
      {
        day: '2027-01-06',
        spendInr: 100.5,
        impressions: 1000,
        reach: 800,
        clicks: 20,
        conversations: 0,
      },
    ]);
    expect(f.calls[2]!.url).toContain('time_increment=1');
  });

  it('uploads image bytes and returns the hash', async () => {
    const f = fakeFetch([{ json: { images: { 'ad.jpg': { hash: 'h4sh' } } } }]);
    const p = new MetaMarketingAdsProvider({ fetch: f.fn });
    expect(await p.uploadImage(ctx, Buffer.from('img'), 'ad.jpg')).toBe('h4sh');
    expect(f.calls[0]!.body).toEqual({
      bytes: Buffer.from('img').toString('base64'),
      name: 'ad.jpg',
    });
  });

  it('needs the Meta app for the code exchange', async () => {
    await expect(new MetaMarketingAdsProvider().exchangeCode('abc')).rejects.toMatchObject({
      providerCode: 'meta_app_not_configured',
    });
  });

  it('refuses bad ids before calling Meta', async () => {
    const f = fakeFetch([]);
    const p = new MetaMarketingAdsProvider({ fetch: f.fn });
    await expect(p.setStatus(ctx, '../me', 'ACTIVE')).rejects.toThrow();
    await expect(p.createAd({ ...ctx, adAccountId: '' }, {})).rejects.toThrow();
    expect(f.calls).toHaveLength(0);
  });
});

describe('SandboxAdsProvider', () => {
  it('creates objects, flips status and keeps hashed audiences', async () => {
    const s = new SandboxAdsProvider();
    const c = await s.createCampaign(ctx, { status: 'PAUSED' });
    const ad = await s.createAd(ctx, { status: 'PAUSED' });
    expect((await s.adStatus(ctx, ad)).effectiveStatus).toBe('PAUSED');
    await s.setStatus(ctx, ad, 'ACTIVE');
    expect((await s.adStatus(ctx, ad)).effectiveStatus).toBe('ACTIVE');
    const aud = await s.createCustomAudience(ctx, 'x');
    await expect(s.addAudienceUsers(ctx, aud, ['919876543210'])).rejects.toThrow();
    expect(await s.addAudienceUsers(ctx, aud, ['b'.repeat(64)])).toBe(1);
    expect((await s.insights(ctx, c, '2027-01-01', '2027-01-03')).length).toBe(3);
    expect((await s.searchGeo(ctx, 'mum', 'city'))[0]).toMatchObject({
      name: 'Mumbai',
      region: 'Maharashtra',
    });
  });
});

describe('audience removals and video ads (migration 112)', () => {
  const h1 = 'a'.repeat(64);
  const h2 = 'b'.repeat(64);

  it('removes hashed phones with DELETE /{audience}/users and the PHONE schema', async () => {
    const f = fakeFetch([{ json: { audience_id: '5000000001', num_received: 2 } }]);
    const p = new MetaMarketingAdsProvider({ fetch: f.fn, graphVersion: 'v27.0' });
    expect(await p.removeAudienceUsers(ctx, '5000000001', [h1, h2])).toBe(2);
    expect(f.calls[0]).toMatchObject({
      method: 'DELETE',
      url: 'https://graph.facebook.com/v27.0/5000000001/users',
      auth: 'Bearer EAAtoken',
      body: { payload: { schema: 'PHONE', data: [h1, h2] } },
    });
    await expect(p.removeAudienceUsers(ctx, '5000000001', ['919876543210'])).rejects.toThrow();
    await expect(p.removeAudienceUsers(ctx, 'x', [h1])).rejects.toThrow();
    expect(f.calls).toHaveLength(1);
  });

  it('uploads a video as multipart to act_<id>/advideos and reads its processing state', async () => {
    const calls: Array<{ method: string; url: string; body: unknown; type: string | null }> = [];
    const replies = [
      { id: '6000000001' },
      { status: { video_status: 'processing' } },
      { status: { video_status: 'ready' } },
      { status: { video_status: 'error' } },
    ];
    const fn = (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({
        method: init?.method ?? 'GET',
        url: String(input),
        body: init?.body,
        type: new Headers(init?.headers).get('content-type'),
      });
      return new Response(JSON.stringify(replies.shift() ?? {}), { status: 200 });
    }) as typeof fetch;
    const p = new MetaMarketingAdsProvider({ fetch: fn, graphVersion: 'v27.0' });
    expect(await p.uploadVideo(ctx, Buffer.from('mp4-bytes'), 'chai offer.mp4')).toBe('6000000001');
    expect(calls[0]).toMatchObject({
      method: 'POST',
      url: 'https://graph.facebook.com/v27.0/act_1234567890/advideos',
      type: null,
    });
    const form = calls[0]!.body as FormData;
    expect(form.get('name')).toBe('chai_offer.mp4');
    expect((form.get('source') as Blob).size).toBe(9);
    expect(await p.videoStatus(ctx, '6000000001')).toBe('processing');
    expect(calls[1]!.url).toBe('https://graph.facebook.com/v27.0/6000000001?fields=status');
    expect(await p.videoStatus(ctx, '6000000001')).toBe('ready');
    expect(await p.videoStatus(ctx, '6000000001')).toBe('error');
  });

  it('sandbox records removals and takes the people out of the audience', async () => {
    const s = new SandboxAdsProvider();
    const aud = await s.createCustomAudience(ctx, 'x');
    await s.addAudienceUsers(ctx, aud, [h1, h2]);
    expect(await s.removeAudienceUsers(ctx, aud, [h1])).toBe(1);
    expect(s.removals).toEqual([{ audienceId: aud, hashes: [h1] }]);
    expect(s.audiences.get(aud)).toEqual([h2]);
    await expect(s.removeAudienceUsers(ctx, aud, ['919876543210'])).rejects.toThrow();
  });

  it('sandbox videos are ready after the set number of checks', async () => {
    const s = new SandboxAdsProvider();
    s.videoChecksUntilReady = 2;
    const v = await s.uploadVideo(ctx, Buffer.from('x'), 'a.mp4');
    expect(await s.videoStatus(ctx, v)).toBe('processing');
    expect(await s.videoStatus(ctx, v)).toBe('ready');
    expect(await s.videoStatus(ctx, '1')).toBe('error');
  });
});
