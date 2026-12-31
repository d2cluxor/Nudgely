import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { DEFAULT_TARGETING, type AdInsightDay, type PromotionInput } from '@nudgely/core';
import { ProviderError, type AdsProvider } from '@nudgely/core/ports';
import { LocalKeyProvider } from '@nudgely/crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CredentialVault,
  IdentityHasher,
  addSandboxWhatsApp,
  adAccountChoices,
  adPromotionsToSync,
  approveAndLaunchPromotion,
  chooseAdAccount,
  connectAdsToken,
  consentedAudienceCount,
  createPromotion,
  createPool,
  createWorkspace,
  disconnectAdAccount,
  estimatePromotionReach,
  getAdsSetup,
  getPromotion,
  promotionReport,
  rejectPromotion,
  saveAdsCap,
  setPromotionRunning,
  submitPromotion,
  syncAdPromotion,
  updatePromotion,
  upsertContact,
  type Membership,
} from './index';


/** A small in-memory Marketing API (the adapters package has the full sandbox). */
class FakeAds implements AdsProvider {
  readonly id = 'sandbox' as const;
  seq = 0;
  readonly objects = new Map<string, { kind: string; body: Record<string, unknown>; status: string }>();
  readonly audiences = new Map<string, string[]>();
  readonly calls: string[] = [];
  failNext: string | null = null;
  async #create(kind: string, body: Record<string, unknown>) {
    this.calls.push(kind);
    if (this.failNext === kind) {
      this.failNext = null;
      throw new ProviderError('bad_request', false, '100');
    }
    const id = `77${String(++this.seq).padStart(10, '0')}`;
    this.objects.set(id, { kind, body, status: String(body.status ?? 'PAUSED') });
    return id;
  }
  exchangeCode = async () => 'tok';
  listAdAccounts = async () => [{ id: '1000000001', name: 'Test ad account', currency: 'INR', active: true }];
  listPages = async () => [{ id: '2000000001', name: 'Test Page' }];
  searchGeo = async () => [];
  reachEstimate = async () => ({ lower: 1000, upper: 1200 });
  uploadImage = async () => {
    this.calls.push('adimages');
    return 'imghash';
  };
  createCampaign = (_c: unknown, b: Record<string, unknown>) => this.#create('campaigns', b);
  createAdSet = (_c: unknown, b: Record<string, unknown>) => this.#create('adsets', b);
  createCreative = (_c: unknown, b: Record<string, unknown>) => this.#create('adcreatives', b);
  createAd = (_c: unknown, b: Record<string, unknown>) => this.#create('ads', b);
  setStatus = async (_c: unknown, id: string, status: 'ACTIVE' | 'PAUSED') => {
    this.calls.push(`status:${status}`);
    const o = this.objects.get(id);
    if (o) o.status = status;
  };
  createCustomAudience = async (_c: unknown, name: string) => {
    const id = await this.#create('customaudiences', { name });
    this.audiences.set(id, []);
    return id;
  };
  addAudienceUsers = async (_c: unknown, id: string, hashes: string[]) => {
    this.audiences.get(id)?.push(...hashes);
    return hashes.length;
  };
  deleteAudience = async (_c: unknown, id: string) => {
    this.audiences.delete(id);
  };
  adStatus = async (_c: unknown, id: string) => ({ effectiveStatus: this.objects.get(id)?.status === 'ACTIVE' ? 'ACTIVE' : 'PAUSED', feedback: null });
  insights = async (_c: unknown, _id: string, since: string): Promise<AdInsightDay[]> => [
    { day: since, spendInr: 450, impressions: 12000, reach: 9000, clicks: 240, conversations: 18 },
  ];
}

const url = process.env.DATABASE_URL_TEST;

describe.skipIf(!url)('Promote a winning message against Postgres', () => {
  const pool = createPool(url ?? '');
  const vault = new CredentialVault(new LocalKeyProvider(randomBytes(32).toString('base64')));
  const hasher = new IdentityHasher(new LocalKeyProvider(randomBytes(32).toString('base64')));
  const ads = new FakeAds();
  const resolve = () => ads;
  const run = randomUUID().slice(0, 8);
  const owner = { id: randomUUID(), email: `promo-owner-${run}@example.test` };
  const marketer = { id: randomUUID(), email: `promo-mkt-${run}@example.test` };
  let ws: Membership;
  let channelId = '';
  let mediaId = '';
  const as = (role: Membership['role'] = 'owner') => ({ workspaceId: ws.workspaceId, userId: role === 'marketer' ? marketer.id : owner.id, role });
  const draft = (over: Partial<PromotionInput> = {}): PromotionInput => {
    const start = new Date(Date.now() + 3_600_000);
    return {
      name: 'Chai winner',
      placement: 'ctwa',
      primaryText: 'Fresh masala chai, 20% off this week.',
      headline: 'Chai, 20% off',
      welcomeText: 'Hi! I want the chai offer.',
      mediaFileId: mediaId,
      channelAccountId: channelId,
      dailyBudgetInr: 500,
      startAt: start,
      endAt: new Date(start.getTime() + 3 * 86_400_000),
      targeting: { ...DEFAULT_TARGETING, cities: [{ key: '2295424', name: 'Mumbai' }] },
      useCustomAudience: false,
      launchAs: 'ACTIVE',
      ...over,
    };
  };

  beforeAll(async () => {
    await pool.query('insert into users (id, email) values ($1, $2), ($3, $4)', [owner.id, owner.email, marketer.id, marketer.email]);
    ws = await createWorkspace(pool, owner.id, { name: 'Promo Co', slug: `promo-${run}` });
    await pool.query(`insert into workspace_members (workspace_id, user_id, role) values ($1, $2, 'marketer')`, [ws.workspaceId, marketer.id]);
    channelId = (await addSandboxWhatsApp(pool, as())).id;
    mediaId = (
      await pool.query<{ id: string }>(
        `insert into media_files (workspace_id, direction, kind, mime, filename, status, bytes, created_by, stored_at)
         values ($1, 'out', 'image', 'image/jpeg', 'chai.jpg', 'stored', $2, $3, now()) returning id`,
        [ws.workspaceId, Buffer.from('fake-jpeg'), owner.id],
      )
    ).rows[0]!.id;
  });

  afterAll(async () => {
    await pool.end();
  });

  it('migration 104 keeps tenant hygiene', async () => {
    const r = await pool.query(`select * from app.tenant_hygiene_report() where table_name like 'ad_promotion%' or table_name = 'ad_accounts'`);
    expect(r.rows).toEqual([]);
  });

  it('connects a sandbox ad account in two steps, owner/admin only', async () => {
    await expect(connectAdsToken(pool, vault, as('marketer'), resolve, { kind: 'sandbox' })).rejects.toMatchObject({ name: 'ForbiddenError' });
    const pending = await connectAdsToken(pool, vault, as(), resolve, { kind: 'sandbox' });
    expect(pending).toMatchObject({ status: 'pending', provider: 'sandbox' });
    const choices = await adAccountChoices(pool, vault, as(), resolve);
    expect(choices?.adAccounts[0]?.id).toBe('1000000001');
    await expect(chooseAdAccount(pool, vault, as(), resolve, { adAccountId: '9999999999', pageId: '2000000001' })).rejects.toMatchObject({ code: 'invalid' });
    const acc = await chooseAdAccount(pool, vault, as(), resolve, { adAccountId: '1000000001', pageId: '2000000001' });
    expect(acc).toMatchObject({ status: 'connected', adAccountId: '1000000001', pageId: '2000000001', currency: 'INR' });
    const setup = await getAdsSetup(pool, as('marketer'));
    expect(setup).toMatchObject({ capInr: 2000, runningDailyInr: 0 });
  });

  it('enforces the daily cap and approval before any spend', async () => {
    await saveAdsCap(pool, as(), 1000);
    await expect(saveAdsCap(pool, as('marketer'), 5000)).rejects.toMatchObject({ name: 'ForbiddenError' });
    await expect(createPromotion(pool, as('marketer'), { ...draft({ dailyBudgetInr: 1500 }), sourceCampaignId: null })).rejects.toMatchObject({ code: 'invalid' });

    const id = await createPromotion(pool, as('marketer'), { ...draft(), sourceCampaignId: null });
    // A draft cannot be launched, and a marketer can never launch.
    await expect(approveAndLaunchPromotion(pool, vault, as(), resolve, id, { confirmInr: 1500 })).rejects.toMatchObject({ code: 'locked' });
    await submitPromotion(pool, as('marketer'), id);
    const note = await pool.query(`select payload from notifications where user_id = $1 and type = 'ad_promotion_approval_requested'`, [owner.id]);
    expect(note.rows[0]?.payload).toMatchObject({ promotion_id: id, max_spend_inr: 1500 });
    await expect(approveAndLaunchPromotion(pool, vault, as('marketer'), resolve, id, { confirmInr: 1500 })).rejects.toMatchObject({ code: 'forbidden' });

    // Rejected back to draft, edited, asked again.
    await rejectPromotion(pool, as(), id, 'Shorter text please');
    expect((await getPromotion(pool, as(), id))?.status).toBe('draft');
    await updatePromotion(pool, as('marketer'), id, draft({ primaryText: 'Masala chai, 20% off.' }));
    await submitPromotion(pool, as('marketer'), id);

    const before = ads.calls.length;
    await expect(approveAndLaunchPromotion(pool, vault, as(), resolve, id, { confirmInr: 999 })).rejects.toMatchObject({ code: 'invalid' });
    expect(ads.calls.length).toBe(before);
    const p = await getPromotion(pool, as(), id);
    const res = await approveAndLaunchPromotion(pool, vault, as(), resolve, id, { confirmInr: p!.maxSpendInr });
    expect(res).toEqual({ status: 'live', error: null });
    const live = await getPromotion(pool, as(), id);
    expect(live).toMatchObject({ status: 'live', approvedMaxInr: p!.maxSpendInr, metaStatus: 'PENDING_REVIEW' });
    expect(live?.meta.adId).toMatch(/^\d+$/);
    expect(ads.calls.slice(before)).toEqual(['adimages', 'campaigns', 'adsets', 'adcreatives', 'ads', 'status:ACTIVE', 'status:ACTIVE', 'status:ACTIVE']);
    const adset = ads.objects.get(live!.meta.adSetId!)!.body;
    expect(adset).toMatchObject({ daily_budget: 50000, destination_type: 'WHATSAPP' });

    // A second promotion would pass the cap while the first runs.
    const id2 = await createPromotion(pool, as('marketer'), { ...draft({ dailyBudgetInr: 600 }), sourceCampaignId: null });
    await expect(submitPromotion(pool, as('marketer'), id2)).rejects.toThrow(/daily cap/);

    // Pause (anyone who sends), resume (owner/admin only).
    await setPromotionRunning(pool, vault, as('marketer'), resolve, id, false);
    expect((await getPromotion(pool, as(), id))?.status).toBe('paused');
    await expect(setPromotionRunning(pool, vault, as('marketer'), resolve, id, true)).rejects.toMatchObject({ code: 'forbidden' });
    await setPromotionRunning(pool, vault, as(), resolve, id, true);

    // Cannot disconnect while an ad runs.
    await expect(disconnectAdAccount(pool, vault, as())).rejects.toMatchObject({ code: 'locked' });

    const audits = await pool.query<{ action: string }>(`select action from audit_logs where target_id = $1 order by occurred_at`, [id]);
    expect(audits.rows.map((r) => r.action)).toEqual(
      expect.arrayContaining(['ad_promotion.created', 'ad_promotion.approval_requested', 'ad_promotion.rejected', 'ad_promotion.approved', 'ad_promotion.launched', 'ad_promotion.paused', 'ad_promotion.resumed']),
    );
  });

  it('builds custom audiences from consented contacts only, hashed', async () => {
    const yes = await upsertContact(pool, hasher, as(), { phone: '+919811100001', firstName: 'Asha', source: 'manual' });
    await upsertContact(pool, hasher, as(), { phone: '+919811100002', firstName: 'Ravi', source: 'manual' });
    await pool.query(
      `insert into consent_events (workspace_id, contact_id, channel, purpose, action, notice_version, source, actor_type, actor_id, evidence, occurred_at)
       values ($1, $2, 'whatsapp', 'marketing', 'grant', 'v1', 'optin_widget', 'contact', $2, '{}', now())`,
      [ws.workspaceId, yes.contactId],
    );
    expect(await consentedAudienceCount(pool, as())).toBe(1);
    await saveAdsCap(pool, as(), 5000);
    const id = await createPromotion(pool, as(), { ...draft({ useCustomAudience: true, launchAs: 'PAUSED', placement: 'status' }), sourceCampaignId: null });
    await submitPromotion(pool, as(), id);
    const est = await estimatePromotionReach(pool, vault, as(), resolve, id);
    expect(est?.lower).toBeGreaterThan(0);
    const p = await getPromotion(pool, as(), id);
    expect(await approveAndLaunchPromotion(pool, vault, as(), resolve, id, { confirmInr: p!.maxSpendInr })).toEqual({ status: 'paused', error: null });
    const after = await getPromotion(pool, as(), id);
    expect(after?.audienceUploaded).toBe(1);
    const uploaded = ads.audiences.get(after!.meta.audienceId!)!;
    expect(uploaded).toEqual([createHash('sha256').update('919811100001').digest('hex')]);
    expect(ads.objects.get(after!.meta.adSetId!)!.body.targeting).toMatchObject({ whatsapp_positions: ['status'], custom_audiences: [{ id: after!.meta.audienceId }] });

    // Daily sync: numbers come in; after the end date it completes and the audience is deleted from Meta.
    expect((await adPromotionsToSync(pool, 1000)).map((x) => x.promotionId)).toContain(id);
    await syncAdPromotion(pool, vault, ws.workspaceId, id, resolve, new Date(Date.now() + 2 * 86_400_000));
    const mid = await promotionReport(pool, as('marketer'), id);
    expect(mid?.totals.spendInr).toBeGreaterThan(0);
    expect(mid?.promotion.status).toBe('paused');
    await syncAdPromotion(pool, vault, ws.workspaceId, id, resolve, new Date(Date.now() + 5 * 86_400_000));
    const end = await getPromotion(pool, as(), id);
    expect(end?.status).toBe('completed');
    expect(end?.audienceDeletedAt).not.toBeNull();
    expect(ads.audiences.has(after!.meta.audienceId!)).toBe(false);
  });

  it('keeps the Meta ids of a failed launch and carries on when approved again', async () => {
    const id = await createPromotion(pool, as(), { ...draft({ launchAs: 'PAUSED' }), sourceCampaignId: null });
    await submitPromotion(pool, as(), id);
    const max = (await getPromotion(pool, as(), id))!.maxSpendInr;
    ads.failNext = 'adcreatives';
    const res = await approveAndLaunchPromotion(pool, vault, as(), resolve, id, { confirmInr: max });
    expect(res.status).toBe('failed');
    const failed = await getPromotion(pool, as(), id);
    expect(failed?.meta.campaignId).toMatch(/^\d+$/);
    expect(failed?.meta.creativeId).toBeNull();
    const n = ads.calls.filter((c) => c === 'campaigns').length;
    expect((await approveAndLaunchPromotion(pool, vault, as(), resolve, id, { confirmInr: max })).status).toBe('paused');
    expect(ads.calls.filter((c) => c === 'campaigns').length).toBe(n);
  });
});
