import { randomBytes, randomUUID } from 'node:crypto';
import { LocalKeyProvider } from '@nudgely/crypto';
import { routeInstagramWebhook } from '@nudgely/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CredentialVault,
  addSandboxInstagram,
  addSandboxWhatsApp,
  advanceDueEnrollments,
  claimPublicReplies,
  connectInstagram,
  createPool,
  createWorkspace,
  deleteCommentRule,
  instagramProfilesToFetch,
  listCommentRules,
  listConversations,
  listInstagramAccounts,
  processInstagramEvents,
  recentComments,
  recordPublicReply,
  replyWindow,
  saveCommentRule,
  sendAgentReply,
  setCommentRuleActive,
  setInstagramProfile,
  simulateInstagram,
  withRole,
  workspacesWithPendingInstagram,
  type JourneySender,
  type Membership,
} from './index';

const url = process.env.DATABASE_URL_TEST;

describe.skipIf(!url)('instagram against Postgres', () => {
  const pool = createPool(url ?? '');
  const vault = new CredentialVault(new LocalKeyProvider(randomBytes(32).toString('base64')));
  const run = randomUUID().slice(0, 8);
  const owner = { id: randomUUID(), email: `ig-owner-${run}@example.test` };
  let ws: Membership;
  let account = '';
  let igUserId = '';
  const as = (role: Membership['role'] = 'owner') => ({ workspaceId: ws.workspaceId, userId: owner.id, role });
  const sent: Array<{ provider: string; to: string; text: string; button?: unknown; humanAgent?: boolean }> = [];
  const sender: JourneySender = {
    template: async (_p, req) => ({ ok: true, providerMessageId: `t.${req.messageId}` }),
    session: async (provider, req) => {
      sent.push({ provider, to: req.to, text: req.text, button: req.button, humanAgent: req.humanAgent });
      return { ok: true, providerMessageId: `ig.${req.messageId}` };
    },
  };
  const ingest = async (payload: unknown) => {
    for (const s of routeInstagramWebhook(payload))
      await withRole(pool, 'app_ingress', (db) =>
        db.query(`select * from app.ingest_inbound_event('meta_instagram', $1, $2, $3, true, '{}'::jsonb, $4::jsonb)`, [
          s.externalAccountId, s.topic, s.dedupeKey, JSON.stringify(s.slice),
        ]),
      );
  };

  beforeAll(async () => {
    await pool.query('insert into users (id, email) values ($1, $2)', [owner.id, owner.email]);
    ws = await createWorkspace(pool, owner.id, { name: 'Insta Co', slug: `ig-${run}` });
    await addSandboxWhatsApp(pool, as());
  });
  afterAll(async () => {
    await pool.end();
  });

  it('connects accounts: a real one with its token, and a test one', async () => {
    igUserId = `1784${String(Date.now()).slice(-11)}`;
    await expect(connectInstagram(pool, vault, as('analyst'), { igUserId, username: 'insta.co', name: 'Insta Co', token: 'IGQ'.padEnd(60, 'x') })).rejects.toThrow();
    const real = await connectInstagram(pool, vault, as(), { igUserId, username: 'insta.co', name: 'Insta Co', token: 'IGQ'.padEnd(60, 'x') });
    await expect(connectInstagram(pool, vault, as(), { igUserId, username: 'insta.co', name: null, token: 'IGQ'.padEnd(60, 'y') })).rejects.toThrow('already connected');
    const test = await addSandboxInstagram(pool, as());
    await expect(addSandboxInstagram(pool, as())).rejects.toThrow('already has');
    const list = await listInstagramAccounts(pool, as());
    expect(list.map((a) => a.provider)).toEqual(['meta_instagram', 'instagram_sandbox']);
    expect(list[0]).toMatchObject({ id: real, username: 'insta.co', igUserId });
    const cred = await pool.query(`select credential_id from channel_accounts where id = $1`, [real]);
    expect(cred.rows[0].credential_id).toBeTruthy();
    account = real;
    void test;
  });

  it('routes DMs into the shared inbox and answers on Instagram', async () => {
    const t = Date.now();
    await ingest({
      object: 'instagram',
      entry: [{ id: igUserId, time: Math.floor(t / 1000), messaging: [
        { sender: { id: '9100000000001' }, recipient: { id: igUserId }, timestamp: t, message: { mid: `m1-${run}`, text: 'Is the chai box back in stock?' } },
        { sender: { id: '9100000000001' }, recipient: { id: igUserId }, timestamp: t + 1, message: { mid: `m2-${run}`, attachments: [{ type: 'image', payload: { url: 'https://x/y.jpg' } }] } },
      ] }],
    });
    // Unknown account: parked, not routed.
    await ingest({ object: 'instagram', entry: [{ id: '17840000000099999', messaging: [{ sender: { id: '1' }, recipient: { id: '2' }, timestamp: t, message: { mid: `x-${run}`, text: 'hi' } }] }] });
    expect(await workspacesWithPendingInstagram(pool, 1000)).toContain(ws.workspaceId);
    expect(await processInstagramEvents(pool, ws.workspaceId)).toMatchObject({ processed: 2, failed: 0 });
    // A duplicate webhook is dropped at ingest.
    await ingest({ object: 'instagram', entry: [{ id: igUserId, messaging: [{ sender: { id: '9100000000001' }, recipient: { id: igUserId }, timestamp: t, message: { mid: `m1-${run}`, text: 'again' } }] }] });
    expect(await processInstagramEvents(pool, ws.workspaceId)).toMatchObject({ processed: 0 });

    const chats = await listConversations(pool, as(), { filter: 'instagram' });
    expect(chats).toHaveLength(1);
    expect(chats[0]).toMatchObject({ channel: 'instagram', lastText: 'Photo', unread: 2, lastFromUs: false });
    const contactId = chats[0]!.contactId;
    expect((await listConversations(pool, as(), { filter: 'all' })).find((c) => c.contactId === contactId)).toBeTruthy();

    // Name from the profile, once.
    const toFetch = await instagramProfilesToFetch(pool, ws.workspaceId);
    expect(toFetch).toEqual([{ contactId, igsid: '9100000000001', accountId: account, provider: 'meta_instagram' }]);
    await setInstagramProfile(pool, ws.workspaceId, contactId, { name: 'Aanya Kapoor', username: 'aanya.k' });
    expect(await instagramProfilesToFetch(pool, ws.workspaceId)).toEqual([]);
    expect((await listConversations(pool, as(), { search: 'aanya.k' }))[0]?.name).toBe('Aanya Kapoor');

    const w = await replyWindow(pool, as(), contactId);
    expect(w).toMatchObject({ open: true, channel: 'instagram', humanAgent: false });
    await expect(sendAgentReply(pool, as(), contactId, 'x'.repeat(1001))).rejects.toThrow('1000 characters');
    await sendAgentReply(pool, as(), contactId, 'Yes! Back since Monday.');
    await advanceDueEnrollments(pool, ws.workspaceId, sender);
    expect(sent.at(-1)).toMatchObject({ provider: 'meta_instagram', to: '9100000000001', text: 'Yes! Back since Monday.' });
    expect(sent.at(-1)!.humanAgent).toBeUndefined();

    // Our reply comes back as an echo: not recorded twice. One typed in the Instagram app is.
    const ours = await pool.query<{ provider_message_id: string }>(`select provider_message_id from messages where workspace_id = $1 and channel = 'instagram' and status = 'sent'`, [ws.workspaceId]);
    await ingest({ object: 'instagram', entry: [{ id: igUserId, messaging: [
      { sender: { id: igUserId }, recipient: { id: '9100000000001' }, timestamp: Date.now(), message: { mid: ours.rows[0]!.provider_message_id, text: 'Yes! Back since Monday.', is_echo: true } },
      { sender: { id: igUserId }, recipient: { id: '9100000000001' }, timestamp: Date.now(), message: { mid: `app-${run}`, text: 'Use code CHAI10', is_echo: true } },
      { sender: { id: '9100000000001' }, recipient: { id: igUserId }, timestamp: Date.now() + 5000, read: { mid: `app-${run}` } },
    ] }] });
    expect(await processInstagramEvents(pool, ws.workspaceId)).toMatchObject({ processed: 2, ignored: 1 });
    const msgs = await pool.query<{ status: string; text: string }>(
      `select status::text, rendered->>'text' as text from messages where workspace_id = $1 and channel = 'instagram' order by created_at`, [ws.workspaceId]);
    expect(msgs.rows).toEqual([{ status: 'read', text: 'Yes! Back since Monday.' }, { status: 'read', text: 'Use code CHAI10' }]);
    expect((await listConversations(pool, as(), { filter: 'instagram' }))[0]).toMatchObject({ lastFromUs: true, lastText: 'Use code CHAI10' });

    // Three days later only a person may answer, with the human-agent tag; after 7 days not at all.
    await pool.query(`update inbound_messages set received_at = now() - interval '3 days' where contact_id = $1`, [contactId]);
    expect(await replyWindow(pool, as(), contactId)).toMatchObject({ open: true, humanAgent: true });
    await sendAgentReply(pool, as(), contactId, 'Still keen?');
    await advanceDueEnrollments(pool, ws.workspaceId, sender);
    expect(sent.at(-1)).toMatchObject({ text: 'Still keen?', humanAgent: true });
    await pool.query(`update inbound_messages set received_at = now() - interval '8 days' where contact_id = $1`, [contactId]);
    await expect(sendAgentReply(pool, as(), contactId, 'Hello?')).rejects.toThrow('7 days');
  });

  it('turns keyword comments into a private reply and a public reply', async () => {
    await expect(saveCommentRule(pool, as('analyst'), account, null, { name: 'x', keywords: ['a'], dmText: 'b' })).rejects.toThrow();
    await expect(saveCommentRule(pool, as(), account, null, { name: 'Price', keywords: [], dmText: 'b' })).rejects.toThrow('keyword');
    const price = await saveCommentRule(pool, as(), account, null, {
      name: 'Price', keywords: ['price', 'kitna'], dmText: 'Hi {{username}}! The chai box is ₹1,199.', buttonTitle: 'Shop now', buttonUrl: 'https://shop.example/chai',
      publicReplies: ['Sent you a DM {{username}} 💌', 'Check your DMs!'],
    });
    const reel = await saveCommentRule(pool, as(), account, null, { name: 'Giveaway reel', match: 'any', mediaIds: ['18000000000000777'], dmText: 'You are in!' });
    const t = Math.floor(Date.now() / 1000);
    const comment = (id: string, text: string, from: string, media = '18000000000000001', extra: Record<string, unknown> = {}) => ({
      field: 'comments', value: { id, text, from: { id: from, username: `user${from.slice(-2)}` }, media: { id: media, media_product_type: 'FEED' }, ...extra },
    });
    await ingest({ object: 'instagram', entry: [{ id: igUserId, time: t, changes: [
      comment(`c1-${run}`, 'PRICE??', '9100000000011'),
      comment(`c2-${run}`, 'price pls', '9100000000011'),            // same person again: no second DM
      comment(`c3-${run}`, 'Kitna hai?', '9100000000012'),
      comment(`c4-${run}`, 'love it', '9100000000013'),              // no match
      comment(`c5-${run}`, 'me!', '9100000000014', '18000000000000777'),
      comment(`c6-${run}`, 'price', '9100000000015', '18000000000000001', { parent_id: 'c0' }), // a reply in a thread
      { field: 'comments', value: { id: `c7-${run}`, text: 'Thanks!', from: { id: igUserId, username: 'insta.co' }, media: { id: '1' } } },
    ] }] });
    const r = await processInstagramEvents(pool, ws.workspaceId);
    expect(r).toMatchObject({ processed: 6, ignored: 1, failed: 0 });

    const list = await recentComments(pool, as(), account);
    const by = Object.fromEntries(list.map((c) => [c.commentId.split('-')[0], c]));
    expect(by.c1).toMatchObject({ outcome: 'matched', ruleName: 'Price', dmStatus: 'queued', publicReply: { text: 'Sent you a DM @user11 💌', status: 'queued' } });
    expect(by.c2).toMatchObject({ outcome: 'skipped', skipReason: 'already_sent_today', publicReply: null });
    expect(by.c3).toMatchObject({ outcome: 'matched', publicReply: { text: 'Check your DMs!' } });
    expect(by.c4).toMatchObject({ outcome: 'no_match', ruleName: null });
    expect(by.c5).toMatchObject({ outcome: 'matched', ruleName: 'Giveaway reel', publicReply: null });
    expect(by.c6).toMatchObject({ outcome: 'no_match' });
    expect(by.c7).toBeUndefined();
    expect((await recentComments(pool, as('analyst'), account)).find((c) => c.commentId.startsWith('c1'))!.text).toBe('Comment');

    const before = sent.length;
    await advanceDueEnrollments(pool, ws.workspaceId, sender);
    const dms = sent.slice(before);
    expect(dms).toHaveLength(3);
    expect(dms.find((d) => d.to === `comment:c1-${run}`)).toMatchObject({ text: 'Hi @user11! The chai box is ₹1,199.', button: { title: 'Shop now', url: 'https://shop.example/chai' } });
    expect(dms.find((d) => d.to === `comment:c5-${run}`)!.text).toBe('You are in!');

    const replies = await claimPublicReplies(pool, ws.workspaceId);
    expect(replies.map((x) => x.text).sort()).toEqual(['Check your DMs!', 'Sent you a DM @user11 💌']);
    await recordPublicReply(pool, ws.workspaceId, replies[0]!.id, { ok: true, replyId: 'r1' });
    await recordPublicReply(pool, ws.workspaceId, replies[1]!.id, { ok: false, error: 'rate_limited', retry: true });
    expect((await claimPublicReplies(pool, ws.workspaceId)).map((x) => x.id)).toEqual([replies[1]!.id]);

    const rules = await listCommentRules(pool, as(), account);
    expect(rules.map((x) => [x.name, x.stats.comments, x.stats.dms, x.stats.skipped])).toEqual([['Price', 3, 2, 1], ['Giveaway reel', 1, 1, 0]]);
    // Commenters became contacts with their username.
    const cs = await pool.query(`select instagram_username from contacts where workspace_id = $1 and instagram_id = '9100000000012'`, [ws.workspaceId]);
    expect(cs.rows[0].instagram_username).toBe('user12');

    await setCommentRuleActive(pool, as(), price, false);
    await saveCommentRule(pool, as(), account, reel, { name: 'Giveaway reel', match: 'any', mediaIds: [], dmText: 'You are in!!' });
    await deleteCommentRule(pool, as(), reel);
    expect((await listCommentRules(pool, as(), account)).map((x) => [x.name, x.active])).toEqual([['Price', false]]);
  });

  it('lets a test account pretend to be a customer', async () => {
    const test = (await listInstagramAccounts(pool, as())).find((a) => a.provider === 'instagram_sandbox')!;
    await expect(simulateInstagram(pool, as(), account, { kind: 'dm', text: 'hi' })).rejects.toThrow('test account');
    await saveCommentRule(pool, as(), test.id, null, { name: 'Link', keywords: ['link'], dmText: 'Here you go' });
    const c = await simulateInstagram(pool, as(), test.id, { kind: 'comment', text: 'Link please', username: '@meera' });
    expect((await recentComments(pool, as(), test.id))[0]).toMatchObject({ outcome: 'matched', username: 'meera', dmStatus: 'queued' });
    const d = await simulateInstagram(pool, as(), test.id, { kind: 'dm', text: 'Got it, thanks', from: c.from });
    expect(d.contactId).toBe(c.contactId);
    const chat = (await listConversations(pool, as(), { filter: 'instagram' })).find((x) => x.contactId === c.contactId);
    expect(chat).toMatchObject({ name: '@meera', lastText: 'Got it, thanks', channel: 'instagram' });
  });
});
