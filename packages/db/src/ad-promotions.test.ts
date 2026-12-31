import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { DEFAULT_TARGETING, normalizePhoneForMeta, type AdInsightDay, type PromotionInput } from '@nudgely/core';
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
  audienceRemovalsDue,
  decideErasure,
  pendingAudienceRemovals,
  processAudienceRemovals,
  requestErasure,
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
  readonly removals: Array<{ audienceId: string; hashes: string[] }> = [];
  removeAudienceUsers = async (_c: unknown, id: string, hashes: string[]) => {
    this.calls.push('remove_audience_users');
    if (this.failNext === 'remove_audience_users') {
      this.failNext = null;
      throw new ProviderError('provider_unavailable', true, 'http_503');
    }
    this.removals.push({ audienceId: id, hashes: [...hashes] });
    const list = this.audiences.get(id);
    if (list) this.audiences.set(id, list.filter((h) => !hashes.includes(h)));
    return hashes.length;
  };
  videoChecksUntilReady = 1;
  videoChecks = 0;
  videoError = false;
  uploadVideo = async (_c: unknown, bytes: Buffer) => this.#create('advideos', { bytes: bytes.length });
  videoStatus = async (): Promise<'ready' | 'processing' | 'error'> => {
    this.calls.push('video_status');
    if (this.videoError) return 'error';
    return ++this.videoChecks >= this.videoChecksUntilReady ? 'ready' : 'processing';
  };
  adStatus = async (_c: unknown, id: string) => ({ effectiveStatus: this.objects.get(id)?.status === 'ACTIVE' ? 'ACTIVE' : 'PAUSED', feedback: null });
  insights = async (_c: unknown, _id: string, since: string): Promise<AdInsightDay[]> => [
    { day: since, spendInr: 450, impressions: 12000, reach: 9000, clicks: 240, conversations: 18 },
  ];
}

/** A tiny MP4-shaped buffer: ftyp, mvhd with the length, and an H.264 sample entry. */
function fakeMp4(seconds: number): Buffer {
  const ftyp = Buffer.concat([Buffer.from([0, 0, 0, 16]), Buffer.from('ftypisom'), Buffer.alloc(4)]);
  const mvhd = Buffer.alloc(40);
  mvhd.write('mvhd', 4);
  mvhd.writeUInt32BE(1000, 20);
  mvhd.writeUInt32BE(Math.round(seconds * 1000), 24);
  const stsd = Buffer.alloc(32);
  stsd.write('stsd', 4);
  stsd.write('avc1', 20);
  return Buffer.concat([ftyp, mvhd, stsd, Buffer.alloc(64)]);
}
const metaHash = (e164: string) => createHash('sha256').update(normalizePhoneForMeta(e164)!).digest('hex');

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
  it('video ads: uploads the video, waits until Meta has processed it, and uses video_data', async () => {
    const videoId = (
      await pool.query<{ id: string }>(
        `insert into media_files (workspace_id, direction, kind, mime, filename, status, bytes, created_by, stored_at)
         values ($1, 'out', 'video', 'video/mp4', 'chai.mp4', 'stored', $2, $3, now()) returning id`,
        [ws.workspaceId, fakeMp4(20), owner.id],
      )
    ).rows[0]!.id;
    const longId = (
      await pool.query<{ id: string }>(
        `insert into media_files (workspace_id, direction, kind, mime, filename, status, bytes, created_by, stored_at)
         values ($1, 'out', 'video', 'video/mp4', 'long.mp4', 'stored', $2, $3, now()) returning id`,
        [ws.workspaceId, fakeMp4(90), owner.id],
      )
    ).rows[0]!.id;
    // Status ads are at most 60 seconds.
    await expect(createPromotion(pool, as(), { ...draft({ placement: 'status', videoFileId: longId, launchAs: 'PAUSED' }), sourceCampaignId: null })).rejects.toThrow(/60 seconds/);

    const id = await createPromotion(pool, as(), { ...draft({ placement: 'status', videoFileId: videoId, launchAs: 'PAUSED' }), sourceCampaignId: null });
    expect((await getPromotion(pool, as(), id))?.input.videoFileId).toBe(videoId);
    await submitPromotion(pool, as(), id);
    const max = (await getPromotion(pool, as(), id))!.maxSpendInr;

    // Meta still processing: the launch stops before the creative and keeps the video id.
    ads.videoChecks = 0;
    ads.videoChecksUntilReady = 1000;
    const first = await approveAndLaunchPromotion(pool, vault, as(), resolve, id, { confirmInr: max, videoWaitMs: 0 });
    expect(first).toMatchObject({ status: 'failed', error: expect.stringMatching(/still processing the video/) });
    const waiting = await getPromotion(pool, as(), id);
    expect(waiting?.meta.videoId).toMatch(/^\d+$/);
    expect(waiting?.meta.creativeId).toBeNull();

    // Ready now: approving again carries on without uploading the video twice.
    ads.videoChecksUntilReady = 0;
    const uploads = ads.calls.filter((c) => c === 'advideos').length;
    expect((await approveAndLaunchPromotion(pool, vault, as(), resolve, id, { confirmInr: max, videoWaitMs: 0 })).status).toBe('paused');
    expect(ads.calls.filter((c) => c === 'advideos').length).toBe(uploads);
    const done = await getPromotion(pool, as(), id);
    const creative = ads.objects.get(done!.meta.creativeId!)!.body;
    expect((creative.object_story_spec as Record<string, unknown>).video_data).toMatchObject({
      video_id: done!.meta.videoId,
      image_hash: 'imghash',
      call_to_action: { type: 'WHATSAPP_MESSAGE' },
    });
    ads.videoChecksUntilReady = 1;
  });

  it('removes people who opt out, are suppressed or erased from every live audience within a day', async () => {
    const phones = ['+919822200001', '+919822200002', '+919822200003', '+919822200004'];
    const ids: string[] = [];
    for (const [i, phone] of phones.entries()) {
      const c = await upsertContact(pool, hasher, as(), { phone, firstName: `Aud${i}`, source: 'manual' });
      ids.push(c.contactId);
      await pool.query(
        `insert into consent_events (workspace_id, contact_id, channel, purpose, action, notice_version, source, actor_type, actor_id, evidence, occurred_at)
         values ($1, $2, 'whatsapp', 'marketing', 'grant', 'v1', 'optin_widget', 'contact', $2, '{}', now())`,
        [ws.workspaceId, c.contactId],
      );
    }
    // No live audience yet (the earlier one was deleted when its promotion ended): nothing is queued.
    await pool.query(
      `insert into consent_events (workspace_id, contact_id, channel, purpose, action, notice_version, source, actor_type, actor_id, evidence, occurred_at)
       values ($1, $2, 'whatsapp', 'marketing', 'withdraw', 'v1', 'keyword', 'contact', $2, '{}', now())`,
      [ws.workspaceId, ids[3]],
    );
    expect(await pendingAudienceRemovals(pool, as())).toBe(0);

    const id = await createPromotion(pool, as(), { ...draft({ useCustomAudience: true, launchAs: 'PAUSED' }), sourceCampaignId: null });
    await submitPromotion(pool, as(), id);
    const max = (await getPromotion(pool, as(), id))!.maxSpendInr;
    expect((await approveAndLaunchPromotion(pool, vault, as(), resolve, id, { confirmInr: max })).status).toBe('paused');
    const audienceId = (await getPromotion(pool, as(), id))!.meta.audienceId!;
    for (const p of phones.slice(0, 3)) expect(ads.audiences.get(audienceId)).toContain(metaHash(p));

    // 1. Opt-out (STOP), 2. suppression, 3. erasure.
    await pool.query(
      `insert into consent_events (workspace_id, contact_id, channel, purpose, action, notice_version, source, actor_type, actor_id, evidence, occurred_at)
       values ($1, $2, 'whatsapp', 'marketing', 'withdraw', 'v1', 'keyword', 'contact', $2, '{}', now())`,
      [ws.workspaceId, ids[0]],
    );
    await pool.query(
      `insert into suppression_list (workspace_id, channel, address_hmac, reason, source)
       select workspace_id, 'whatsapp', value_hmac, 'manual', 'test' from contact_identities where contact_id = $1 and type = 'phone'`,
      [ids[1]],
    );
    const req = await requestErasure(pool, as(), ids[2]!, { verification: 'Customer asked on WhatsApp from this number', customerAsked: true });
    await decideErasure(pool, as(), req.id, { approve: true });
    expect((await pool.query(`select phone_e164 from contacts where id = $1`, [ids[2]])).rows[0]?.phone_e164).toBeNull();

    // Only the codes are queued, never a number.
    const q = await pool.query<{ phone_hash: string; reason: string }>(`select phone_hash, reason from ad_audience_removals where workspace_id = $1 order by reason`, [ws.workspaceId]);
    expect(q.rows.map((r) => r.phone_hash).sort()).toEqual(phones.slice(0, 3).map(metaHash).sort());
    expect(JSON.stringify(q.rows)).not.toMatch(/9822200/);
    expect(await pendingAudienceRemovals(pool, as())).toBe(3);
    expect(await audienceRemovalsDue(pool, 1000)).toContain(ws.workspaceId);

    // A failed call is retried later; the rows stay.
    ads.failNext = 'remove_audience_users';
    const failed = await processAudienceRemovals(pool, vault, ws.workspaceId, resolve);
    expect(failed).toMatchObject({ removed: 0, failed: 3 });
    const retry = await pool.query<{ attempts: number; next_attempt_at: Date }>(`select attempts, next_attempt_at from ad_audience_removals where workspace_id = $1`, [ws.workspaceId]);
    expect(retry.rows.every((r) => r.attempts === 1 && r.next_attempt_at.getTime() > Date.now() + 50 * 60_000)).toBe(true);
    expect(await audienceRemovalsDue(pool, 1000)).not.toContain(ws.workspaceId);

    const ok = await processAudienceRemovals(pool, vault, ws.workspaceId, resolve, new Date(Date.now() + 2 * 3_600_000));
    expect(ok).toMatchObject({ removed: 3, audiences: 1, failed: 0 });
    const sent = ads.removals.at(-1)!;
    expect(sent.audienceId).toBe(audienceId);
    expect(sent.hashes.sort()).toEqual(phones.slice(0, 3).map(metaHash).sort());
    for (const p of phones.slice(0, 3)) expect(ads.audiences.get(audienceId)).not.toContain(metaHash(p));
    expect(await pendingAudienceRemovals(pool, as())).toBe(0);
    const audits = await pool.query<{ action: string; after: unknown }>(
      `select action, after from audit_logs where workspace_id = $1 and target_type = 'ad_audience_removals' order by occurred_at`,
      [ws.workspaceId],
    );
    expect(audits.rows.map((r) => r.action)).toEqual(['ad_audience.removal_failed', 'ad_audience.people_removed']);
    expect(JSON.stringify(audits.rows)).not.toMatch(/[0-9a-f]{64}/);

    // Rows that keep failing are dropped after 7 days.
    await pool.query(`update contacts set phone_e164 = '+919822200099' where id = $1`, [ids[3]]);
    expect(await pendingAudienceRemovals(pool, as())).toBe(1);
    const dropped = await processAudienceRemovals(pool, vault, ws.workspaceId, resolve, new Date(Date.now() + 8 * 86_400_000));
    expect(dropped.dropped).toBe(1);
    expect(await pendingAudienceRemovals(pool, as())).toBe(0);
  });
});
