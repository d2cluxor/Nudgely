import { randomBytes, randomUUID } from 'node:crypto';
import { LocalKeyProvider } from '@nudgely/crypto';
import { assignArm, defaultPopup, emptyDraft } from '@nudgely/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  IdentityHasher,
  addSandboxWhatsApp,
  applyPopupSignups,
  createPopup,
  createQuiz,
  createTemplate,
  createWorkspace,
  createPool,
  getPopup,
  getPopupSite,
  getQuiz,
  listPopups,
  popupReportFor,
  processInboundMessage,
  quizReport,
  savePopup,
  savePopupSite,
  saveQuiz,
  saveTemplate,
  setPopupStatus,
  setQuizStatus,
  submitTemplate,
  withRole,
  workspacesWithPendingPopupSignups,
  type Membership,
} from './index';

const url = process.env.DATABASE_URL_TEST;

describe.skipIf(!url)('pop-ups and quizzes against Postgres', () => {
  const pool = createPool(url ?? '');
  const hasher = new IdentityHasher(new LocalKeyProvider(randomBytes(32).toString('base64')));
  const run = randomUUID().slice(0, 8);
  const owner = { id: randomUUID(), email: `popup-owner-${run}@example.test` };
  let ws: Membership;
  let accountId = '';
  let token = '';
  const as = (role: Membership['role'] = 'owner') => ({ workspaceId: ws.workspaceId, userId: owner.id, role });
  const q = async <T extends Record<string, unknown>>(sql: string, params: unknown[] = []) => (await pool.query<T>(sql, params)).rows;
  const phone = () => `+9197${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`;
  const visitor = () => randomBytes(12).toString('hex');
  /** Calls app.popup_submit as the ingress role, as the public endpoint does. */
  const submit = (a: { popupId: string; version: number; arm: string; visitor: string; phone: string; email?: string | null; consent?: unknown[]; prize?: unknown; product?: unknown }) =>
    withRole(pool, 'app_ingress', async (db) =>
      (
        await db.query<{ out_status: string; out_signup_id: string | null; out_prize: Record<string, unknown> | null }>(
          'select * from app.popup_submit($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)',
          [token, a.popupId, a.version, a.arm, a.visitor, a.phone, a.email ?? null, JSON.stringify(a.consent ?? []), a.prize ? JSON.stringify(a.prize) : null,
           a.product ? JSON.stringify(a.product) : null, 'https://shop.example/products/chai', JSON.stringify({ user_agent: 'test' })],
        )
      ).rows[0]!,
    );

  beforeAll(async () => {
    await pool.query('insert into users (id, email) values ($1, $2)', [owner.id, owner.email]);
    ws = await createWorkspace(pool, owner.id, { name: 'Chai Co', slug: `popup-${run}` });
    accountId = (await addSandboxWhatsApp(pool, as())).id;
    token = (await getPopupSite(pool, as())).token;
  });
  afterAll(() => pool.end());

  it('builds a pop-up, checks who may, and only goes live when it is valid', async () => {
    await expect(createPopup(pool, as('analyst'), { kind: 'spin' })).rejects.toThrow();
    const id = await createPopup(pool, as(), { kind: 'spin', name: 'Diwali wheel' });
    const bad = defaultPopup('spin');
    bad.variants[0]!.content.consentWhatsApp = 'ok';
    const saved = await savePopup(pool, as(), id, { name: 'Diwali wheel', definition: bad });
    expect(saved.problems.join(' ')).toMatch(/WhatsApp/);
    await expect(setPopupStatus(pool, as(), id, 'live')).rejects.toMatchObject({ code: 'invalid' });
    await savePopup(pool, as(), id, { name: 'Diwali wheel', definition: defaultPopup('spin') });
    await setPopupStatus(pool, as(), id, 'live');
    const p = await getPopup(pool, as(), id);
    expect(p).toMatchObject({ status: 'live', version: 3, problems: [] });
    expect(JSON.stringify(p!.preview)).not.toContain('SPIN10');
    expect((await listPopups(pool, as())).map((x) => x.id)).toContain(id);
    const audit = await q<{ action: string }>(`select action from audit_logs where workspace_id = $1 and target_id = $2 order by occurred_at`, [ws.workspaceId, id]);
    expect(audit.map((a) => a.action)).toEqual(expect.arrayContaining(['popup.created', 'popup.saved', 'popup.live']));
  });

  it('the public config has live pop-ups only, never personal data', async () => {
    const draft = await createPopup(pool, as(), { kind: 'classic' });
    const cfg = await withRole(pool, 'app_ingress', async (db) => (await db.query<{ c: { brand: string; popups: Array<{ id: string }> } }>('select app.popup_site_config($1) as c', [token])).rows[0]!.c);
    expect(cfg.brand).toBe('Chai Co');
    expect(cfg.popups.map((x) => x.id)).not.toContain(draft);
    expect(cfg.popups).toHaveLength(1);
    const none = await withRole(pool, 'app_ingress', async (db) => (await db.query('select app.popup_site_config($1) as c', ['A'.repeat(24)])).rows[0]!.c);
    expect(none).toBeNull();
    // Ingress cannot read the tables directly.
    await expect(withRole(pool, 'app_ingress', (db) => db.query('select * from popup_signups'))).rejects.toThrow();
  });

  it('stores one sign-up per visitor and per phone, returning the first prize', async () => {
    const [p] = (await listPopups(pool, as())).filter((x) => x.status === 'live');
    const vid = visitor();
    const arm = assignArm(p!.id, vid, [{ key: 'A', weight: 1 }], 0);
    const ph = phone();
    const prize = { index: 1, label: '10% off', won: true, code: 'SPIN10', pool: null };
    const first = await submit({ popupId: p!.id, version: p!.version, arm, visitor: vid, phone: ph, prize });
    expect(first).toMatchObject({ out_status: 'ok', out_prize: prize });
    const again = await submit({ popupId: p!.id, version: p!.version, arm, visitor: vid, phone: phone(), prize: { ...prize, index: 3, code: 'SPIN15' } });
    expect(again).toMatchObject({ out_status: 'duplicate', out_signup_id: first.out_signup_id, out_prize: prize });
    const samePhone = await submit({ popupId: p!.id, version: p!.version, arm, visitor: visitor(), phone: ph, prize: { ...prize, code: 'X' } });
    expect(samePhone).toMatchObject({ out_status: 'duplicate', out_prize: prize });
    expect(await submit({ popupId: p!.id, version: p!.version - 1, arm, visitor: visitor(), phone: phone() })).toMatchObject({ out_status: 'stale' });
    expect(await submit({ popupId: p!.id, version: p!.version, arm, visitor: 'bad', phone: phone() })).toMatchObject({ out_status: 'invalid' });
    const views = await withRole(pool, 'app_ingress', async (db) => (await db.query<{ ok: boolean }>('select app.popup_record_view($1, $2, $3) as ok', [token, p!.id, 'A'])).rows[0]!.ok);
    expect(views).toBe(true);
    const rep = await popupReportFor(pool, as(), p!.id);
    expect(rep!.arms[0]).toMatchObject({ arm: 'A', views: 1, signups: 1, conversion: 1 });
  });

  it('turns a sign-up into a contact with consent and the exact notice text, then clears the phone', async () => {
    const id = await createPopup(pool, as(), { kind: 'classic', name: 'Welcome' });
    const def = defaultPopup('classic');
    def.variants[0]!.content.emailField = 'optional';
    await savePopup(pool, as(), id, { name: 'Welcome', definition: def });
    await setPopupStatus(pool, as(), id, 'live');
    const p = (await getPopup(pool, as(), id))!;
    const vid = visitor();
    const ph = phone();
    const c = p.definition.variants[0]!.content;
    const r = await submit({
      popupId: id, version: p.version, arm: 'A', visitor: vid, phone: ph, email: `asha-${run}@example.com`,
      consent: [{ channel: 'whatsapp', purpose: 'marketing', text: c.consentWhatsApp }, { channel: 'email', purpose: 'marketing', text: c.consentEmail }],
    });
    expect(r.out_status).toBe('ok');
    expect(await workspacesWithPendingPopupSignups(pool)).toContain(ws.workspaceId);
    const out = await applyPopupSignups(pool, hasher, ws.workspaceId);
    expect(out.applied).toBeGreaterThanOrEqual(1);
    const [row] = await q<{ status: string; phone_e164: string | null; email: string | null; contact_id: string }>(
      `select status, phone_e164, email, contact_id from popup_signups where id = $1`, [r.out_signup_id],
    );
    expect(row).toMatchObject({ status: 'applied', phone_e164: null, email: null });
    const ev = await q<{ channel: string; source: string; notice_text: string; evidence: Record<string, unknown> }>(
      `select channel::text, source, notice_text, evidence from consent_events where contact_id = $1 order by channel::text desc`, [row!.contact_id],
    );
    expect(ev.map((e) => [e.channel, e.source, e.notice_text])).toEqual([
      ['whatsapp', 'optin_popup', c.consentWhatsApp],
      ['email', 'optin_popup', c.consentEmail],
    ]);
    expect(ev[0]!.evidence).toMatchObject({ popup_id: id, signup_id: r.out_signup_id, variant: 'A', user_agent: 'test' });
    const [ct] = await q<{ tags: string[]; phone_e164: string }>(`select tags, phone_e164 from contacts where id = $1`, [row!.contact_id]);
    expect(ct).toMatchObject({ tags: ['popup'], phone_e164: ph });
  });

  it('with double opt-in, WhatsApp consent waits for the customer to say yes', async () => {
    const t = await createTemplate(pool, as(), { name: 'popup_confirm', category: 'utility', language: 'en' });
    await saveTemplate(pool, as(), t.id, {
      ...emptyDraft('popup_confirm', 'utility', 'en'),
      body: 'Please confirm you want offers from us on WhatsApp.',
      buttons: [{ type: 'quick_reply', text: 'Yes, subscribe' }],
    });
    await submitTemplate(pool, as(), t.id, accountId, async () => ({ externalTemplateId: `sbx_doi_${run}`, status: 'APPROVED' }));
    await savePopupSite(pool, as(), { enabled: true, channelAccountId: accountId, doiTemplateId: t.id });
    const id = await createPopup(pool, as(), { kind: 'exit_intent' });
    await setPopupStatus(pool, as(), id, 'live');
    const p = (await getPopup(pool, as(), id))!;
    const ph = phone();
    const r = await submit({
      popupId: id, version: p.version, arm: 'A', visitor: visitor(), phone: ph,
      consent: [{ channel: 'whatsapp', purpose: 'marketing', text: p.definition.variants[0]!.content.consentWhatsApp }],
    });
    await applyPopupSignups(pool, hasher, ws.workspaceId);
    const [s] = await q<{ status: string; contact_id: string; doi_message_id: string }>(`select status, contact_id, doi_message_id from popup_signups where id = $1`, [r.out_signup_id]);
    expect(s!.status).toBe('awaiting_confirmation');
    expect(await q(`select 1 from consents where contact_id = $1 and channel = 'whatsapp' and status = 'granted'`, [s!.contact_id])).toHaveLength(0);
    const wamid = `wamid.doi${run}`;
    await pool.query(`update messages set provider_message_id = $2, status = 'sent' where id = $1`, [s!.doi_message_id, wamid]);
    const reply = await processInboundMessage(pool, ws.workspaceId, {
      channelAccountId: accountId, providerMessageId: `wamid.yes${run}`, from: ph, type: 'button', text: 'Yes, subscribe',
      payload: 'Yes, subscribe', contextProviderMessageId: wamid, receivedAt: new Date(),
    });
    expect(reply.consentChanged).toBe(true);
    const [after] = await q<{ status: string }>(`select status from popup_signups where id = $1`, [r.out_signup_id]);
    expect(after!.status).toBe('confirmed');
    const ev = await q<{ evidence: Record<string, unknown> }>(`select evidence from consent_events where contact_id = $1 and channel = 'whatsapp'`, [s!.contact_id]);
    expect(ev[0]!.evidence).toMatchObject({ double_opt_in: true, signup_id: r.out_signup_id });
    await savePopupSite(pool, as(), { enabled: true, channelAccountId: accountId, doiTemplateId: null });
  });

  it('a back-in-stock sign-up asks to hear about the product', async () => {
    const store = (await q<{ id: string }>(`insert into stores (workspace_id, platform, external_shop_id, shop_domain) values ($1, 'shopify', $2, $3) returning id`, [
      ws.workspaceId, `s-${run}`, `${run}.myshopify.com`,
    ]))[0]!.id;
    const prod = (await q<{ id: string }>(`insert into products (workspace_id, store_id, external_id, title, tags) values ($1, $2, '777001', 'Masala chai', '{}') returning id`, [ws.workspaceId, store]))[0]!.id;
    const id = await createPopup(pool, as(), { kind: 'back_in_stock' });
    await setPopupStatus(pool, as(), id, 'live');
    const p = (await getPopup(pool, as(), id))!;
    const ph = phone();
    const r = await submit({
      popupId: id, version: p.version, arm: 'A', visitor: visitor(), phone: ph, product: { product_id: '777001', variant_id: '1' },
      consent: [{ channel: 'whatsapp', purpose: 'marketing', text: p.definition.variants[0]!.content.consentWhatsApp }],
    });
    // The same phone may ask about another variant.
    expect((await submit({ popupId: id, version: p.version, arm: 'A', visitor: visitor(), phone: ph, product: { product_id: '777001', variant_id: '2' } })).out_status).toBe('ok');
    await applyPopupSignups(pool, hasher, ws.workspaceId);
    const [s] = await q<{ contact_id: string }>(`select contact_id from popup_signups where id = $1`, [r.out_signup_id]);
    const alerts = await q(`select 1 from product_alerts where contact_id = $1 and product_id = $2 and kind = 'back_in_stock'`, [s!.contact_id, prod]);
    expect(alerts).toHaveLength(1);
  });

  it('a quiz writes its form, starts from its keyword and sends the picks', async () => {
    const id = await createQuiz(pool, as(), { starterKey: 'skincare_routine' });
    const quiz = (await getQuiz(pool, as(), id))!;
    expect(quiz.problems).toEqual([]);
    await saveQuiz(pool, as(), id, { name: quiz.name, definition: quiz.definition, startKeyword: 'skin', messageBody: 'Find your routine in 3 taps.' });
    await expect(setQuizStatus(pool, as(), id, 'live')).rejects.toMatchObject({ code: 'invalid' }); // form not published yet
    // Publishing happens on Meta; mark the form published as publishForm would.
    await pool.query(
      `update wa_forms set status = 'published', external_flow_id = '9001', published_definition = definition, channel_account_id = $2 where id = $1`,
      [quiz.formId, accountId],
    );
    await setQuizStatus(pool, as(), id, 'live');
    const [store] = await q<{ id: string }>(`select id from stores where workspace_id = $1`, [ws.workspaceId]);
    await pool.query(
      `insert into products (workspace_id, store_id, external_id, title, tags, product_type, url) values
         ($1, $2, '880001', 'Gel cleanser', '{oily-skin,acne}', 'Cleanser', 'https://shop.example/products/gel'),
         ($1, $2, '880002', 'Rich cream', '{dry-skin}', 'Moisturiser', 'https://shop.example/products/cream')`,
      [ws.workspaceId, store!.id],
    );
    const ph = phone();
    const start = await processInboundMessage(pool, ws.workspaceId, {
      channelAccountId: accountId, providerMessageId: `wamid.skin${run}`, from: ph, type: 'text', text: 'Skin', receivedAt: new Date(),
    }, { hasher });
    // A new number from a keyword has no contact yet: create one, then try again.
    const contactId = start.contactId ?? (await q<{ id: string }>(
      `insert into contacts (workspace_id, phone_e164, source) values ($1, $2, 'manual') returning id`, [ws.workspaceId, ph],
    ))[0]!.id;
    if (!start.contactId)
      await processInboundMessage(pool, ws.workspaceId, { channelAccountId: accountId, providerMessageId: `wamid.skin2${run}`, from: ph, type: 'text', text: 'skin', receivedAt: new Date() });
    const [sent] = await q<{ rendered: { interactive: { kind: string; flowToken: string } } }>(
      `select rendered from messages where contact_id = $1 and idempotency_key like 'auto:quiz_start:%'`, [contactId],
    );
    expect(sent!.rendered.interactive.kind).toBe('flow');
    const reply = await processInboundMessage(pool, ws.workspaceId, {
      channelAccountId: accountId, providerMessageId: `wamid.quiz${run}`, from: ph, type: 'flow', text: 'Sent',
      flowReply: { responseJson: JSON.stringify({ flow_token: sent!.rendered.interactive.flowToken, skin_type: 'Oily and shiny', concern: ['Acne and breakouts'], routine: '3 steps' }) },
      receivedAt: new Date(),
    });
    expect(reply.form?.formId).toBe(quiz.formId);
    const [res] = await q<{ result_target: string; product_ids: string[] }>(`select result_target, product_ids from quiz_results where quiz_id = $1`, [id]);
    expect(res!.result_target).toBe('tag:oily-skin');
    expect(res!.product_ids).toHaveLength(1);
    const [msg] = await q<{ rendered: { text: string } }>(`select rendered from messages where contact_id = $1 and idempotency_key like 'auto:quiz:%'`, [contactId]);
    expect(msg!.rendered.text).toContain('Gel cleanser');
    const [ct] = await q<{ tags: string[]; attributes: Record<string, string> }>(`select tags, attributes from contacts where id = $1`, [contactId]);
    expect(ct!.tags).toContain('skin-oily');
    expect(ct!.attributes).toMatchObject({ skin_type: 'Oily and shiny', quiz_result: 'Oil-control routine' });
    const rep = await quizReport(pool, as(), id);
    expect(rep).toMatchObject({ completions: 1, results: [{ target: 'tag:oily-skin', count: 1 }] });
    expect(rep!.answers[0]!.options[0]).toEqual({ label: 'Oily and shiny', count: 1 });
  });
});
