/* eslint-disable @typescript-eslint/no-explicit-any -- assertions walk loose Flow JSON and stored jsonb */
import { randomBytes, randomUUID } from 'node:crypto';
import { flowToken, routeMetaWebhook, type FormDefinition } from '@nudgely/core';
import { ProviderError, type AdapterContext, type FlowValidationError } from '@nudgely/core/ports';
import { LocalKeyProvider, openFlowPrivateKey } from '@nudgely/crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CredentialVault,
  FormError,
  IdentityHasher,
  addSandboxWhatsApp,
  archiveForm,
  connectMetaWhatsApp,
  contactFormResponses,
  createForm,
  createPool,
  createWorkspace,
  flowEndpointStatus,
  formResponsesCsv,
  getForm,
  listFormResponses,
  listForms,
  processInboundMessage,
  processWhatsAppEvents,
  publishForm,
  publishedForms,
  saveForm,
  sendFormInChat,
  simulateFormSubmission,
  upsertContact,
  withRole,
  withWorkspace,
  type FlowsApi,
  type Membership,
} from './index';

const url = process.env.DATABASE_URL_TEST;

describe.skipIf(!url)('Forms (WhatsApp Flows) against Postgres', () => {
  const pool = createPool(url ?? '');
  const vault = new CredentialVault(new LocalKeyProvider(randomBytes(32).toString('base64')));
  const hasher = new IdentityHasher(new LocalKeyProvider(randomBytes(32).toString('base64')));
  const run = randomUUID().slice(0, 8);
  const digits = String(Date.now()).slice(-9);
  const wabaId = `9133${digits}`;
  const phoneNumberId = `9166${digits}`;
  const owner = { id: randomUUID(), email: `forms-${run}@example.test` };
  const custWa = `91988${digits.slice(-7)}`;
  const custPhone = `+${custWa}`;
  let ws: Membership;
  let metaAccount = '';
  let contactId = '';
  const as = (role: Membership['role'] = 'owner') => ({ workspaceId: ws.workspaceId, userId: owner.id, role });

  // A fake Meta: records calls; `invalid` makes the next create/update report a JSON problem.
  const calls: string[] = [];
  let nextId = 7000000000 + Number(digits.slice(-5));
  let invalid: FlowValidationError[] = [];
  let failPublish = false;
  const api: FlowsApi = {
    createFlow: async (_c, f) => {
      calls.push(`create:${f.categories.join(',')}${f.endpointUri ? `@${f.endpointUri}` : ''}`);
      lastFlowJson = JSON.parse(f.flowJson);
      JSON.parse(f.flowJson);
      const errs = invalid;
      invalid = [];
      return { flowId: String(++nextId), validationErrors: errs };
    },
    updateFlowJson: async (_c, id) => {
      calls.push(`update:${id}`);
      const errs = invalid;
      invalid = [];
      return { validationErrors: errs };
    },
    publishFlow: async (_c, id) => {
      calls.push(`publish:${id}`);
      if (failPublish) throw new ProviderError('bad_request', false, '139002');
    },
    deprecateFlow: async (_c, id) => void calls.push(`deprecate:${id}`),
    deleteFlow: async (_c, id) => void calls.push(`delete:${id}`),
    setFlowPublicKey: async (_c, pem) => {
      calls.push('key');
      uploadedKey = pem;
    },
  };
  let lastFlowJson: Record<string, any> = {};
  let uploadedKey = '';
  const flowSecret = randomBytes(32);
  const deps = { forAccount: async () => ({ api, ctx: {} as AdapterContext }) };

  const ingest = async (body: unknown) => {
    for (const s of routeMetaWebhook(body))
      await withRole(pool, 'app_ingress', (db) =>
        db.query(`select * from app.ingest_inbound_event('meta_whatsapp', $1, $2, $3, true, '{}'::jsonb, $4::jsonb)`, [
          s.externalAccountId, s.topic, s.dedupeKey, JSON.stringify(s.slice),
        ]),
      );
  };
  const change = (field: string, value: unknown) => ({
    object: 'whatsapp_business_account',
    entry: [{ id: wabaId, time: Math.floor(Date.now() / 1000), changes: [{ field, value }] }],
  });
  const inbound = (id: string, message: Record<string, unknown>) =>
    change('messages', {
      messaging_product: 'whatsapp',
      metadata: { phone_number_id: phoneNumberId },
      contacts: [{ wa_id: custWa, profile: { name: 'Asha' } }],
      messages: [{ id, from: custWa, timestamp: String(Math.floor(Date.now() / 1000)), ...message }],
    });

  beforeAll(async () => {
    await pool.query('insert into users (id, email) values ($1, $2)', [owner.id, owner.email]);
    ws = await createWorkspace(pool, owner.id, { name: 'Forms Co', slug: `forms-${run}` });
    metaAccount = (
      await connectMetaWhatsApp(pool, vault, as(), {
        wabaId, phoneNumberId, accessToken: `EAAG${'b'.repeat(80)}`, phoneE164: '+919800000077', verifiedName: 'Forms Co',
      })
    ).id;
    contactId = (await upsertContact(pool, hasher, as(), { phone: custPhone, source: 'manual' })).contactId!;
  });
  afterAll(() => pool.end());

  it('creates a form from a ready-made one, checks it and saves edits', async () => {
    await expect(createForm(pool, as(), { starterKey: 'nope' })).rejects.toBeInstanceOf(FormError);
    await expect(createForm(pool, as('support'), { starterKey: 'signup' })).rejects.toThrow();
    const id = await createForm(pool, as(), { starterKey: 'signup' });
    const second = await createForm(pool, as(), { starterKey: 'signup' });
    const [a, b] = await Promise.all([getForm(pool, as(), id), getForm(pool, as(), second)]);
    expect(a).toMatchObject({ name: 'Join our VIP list', category: 'SIGN_UP', status: 'draft', messageCta: 'Join now', flowId: null });
    expect(b!.name).toBe('Join our VIP list (2)');
    expect(a!.definition.pages[0]!.fields.map((f) => f.id)).toEqual(['first_name', 'email', 'birthday', 'offers']);

    // Content problems are reported (publishing refuses them); a bad tag is refused outright.
    const def: FormDefinition = { ...a!.definition, pages: [{ ...a!.definition.pages[0]!, title: '' }] };
    const base = { name: 'VIP list', category: 'SIGN_UP' as const, definition: def, messageBody: 'Join us!', messageCta: 'Join now', addTag: 'vip', thankYou: 'Thanks {{name}}, you are in!' };
    expect((await saveForm(pool, as(), id, base)).problems).toEqual(['the page needs a title.']);
    await expect(saveForm(pool, as(), id, { ...base, addTag: '#bad!' })).rejects.toMatchObject({ code: 'invalid' });
    await expect(saveForm(pool, as(), second, base)).rejects.toThrow('Another form already has this name.');
    await expect(publishForm(pool, as(), id, deps)).rejects.toMatchObject({ code: 'invalid' });
    expect(calls).toEqual([]);
    await saveForm(pool, as(), id, { ...base, definition: a!.definition, thankYou: 'Thanks, you are in!' });
    expect((await listForms(pool, as())).map((f) => f.name).sort()).toEqual(['Join our VIP list (2)', 'VIP list']);
  });

  it('publishes on Meta, keeps a failed draft for the next attempt and republishes edits as a new Flow', async () => {
    const id = (await listForms(pool, as())).find((f) => f.name === 'VIP list')!.id;
    invalid = [{ message: 'INVALID_PROPERTY_VALUE: label' }];
    await expect(publishForm(pool, as(), id, deps)).rejects.toMatchObject({ code: 'meta_invalid', details: ['INVALID_PROPERTY_VALUE: label'] });
    let f = await getForm(pool, as(), id);
    expect(f).toMatchObject({ status: 'draft', lastError: 'WhatsApp found problems in the form.', channelAccountId: metaAccount });
    expect(f!.validationErrors).toEqual([{ message: 'INVALID_PROPERTY_VALUE: label' }]);
    const draftFlow = f!.flowId!;
    expect(calls).toEqual(['create:SIGN_UP']);

    // The next attempt updates that draft and publishes it.
    const p1 = await publishForm(pool, as(), id, deps);
    expect(p1).toEqual({ flowId: draftFlow, changed: true });
    expect(calls.slice(1)).toEqual([`update:${draftFlow}`, `publish:${draftFlow}`]);
    f = await getForm(pool, as(), id);
    expect(f).toMatchObject({ status: 'published', edited: false, lastError: null, validationErrors: [] });
    expect(await publishForm(pool, as(), id, deps)).toEqual({ flowId: draftFlow, changed: false });
    expect((await publishedForms(pool, as())).map((x) => x.flowId)).toEqual([draftFlow]);

    // Edit after publishing: shown as edited, and publishing makes a new Flow and retires the old.
    const edited = { ...f!.definition, submitLabel: 'Join the list' };
    await saveForm(pool, as(), id, { name: f!.name, category: f!.category, definition: edited, messageBody: f!.messageBody, messageCta: f!.messageCta, addTag: f!.addTag, thankYou: f!.thankYou });
    expect((await getForm(pool, as(), id))!.edited).toBe(true);
    calls.length = 0;
    failPublish = true;
    await expect(publishForm(pool, as(), id, deps)).rejects.toBeInstanceOf(ProviderError);
    failPublish = false;
    // The live version is untouched by the failed attempt.
    expect((await getForm(pool, as(), id))!).toMatchObject({ status: 'published', flowId: draftFlow });
    calls.length = 0;
    const p2 = await publishForm(pool, as(), id, deps);
    expect(p2.flowId).not.toBe(draftFlow);
    expect(calls).toEqual(['create:SIGN_UP', `publish:${p2.flowId}`, `deprecate:${draftFlow}`]);
    f = await getForm(pool, as(), id);
    expect(f).toMatchObject({ status: 'published', edited: false, flowId: p2.flowId });
    expect(f!.publishedDefinition!.submitLabel).toBe('Join the list');
  });

  it('sends a form in an open chat and stores the answers on the contact', async () => {
    const id = (await listForms(pool, as())).find((f) => f.name === 'VIP list')!.id;
    await expect(sendFormInChat(pool, as('support'), contactId, id)).rejects.toMatchObject({ code: 'window_closed' });
    await ingest(inbound(`wamid.hi${run}`, { type: 'text', text: { body: 'Hi there' } }));
    expect((await processWhatsAppEvents(pool, ws.workspaceId, 200, { hasher })).failed).toBe(0);
    const { messageId } = await sendFormInChat(pool, as('support'), contactId, id);
    const sent = await withWorkspace(pool, { workspaceId: ws.workspaceId, actorType: 'system' }, async (db) => {
      await db.query(`update messages set provider_message_id = $2, status = 'sent' where id = $1`, [messageId, `wamid.form${run}`]);
      return (await db.query<{ rendered: Record<string, any> }>(`select rendered from messages where id = $1`, [messageId])).rows[0]!.rendered;
    });
    expect(sent.form_id).toBe(id);
    expect(sent.interactive).toMatchObject({ kind: 'flow', flowCta: 'Join now', screen: 'PAGE_A', formName: 'VIP list' });
    expect(sent.interactive.flowToken).toMatch(new RegExp(`^nf1\\.${id}\\.[0-9a-f]{12}$`));
    expect(sent.text).toBe('Join us!\n[📝 Join now]');

    const responseJson = JSON.stringify({
      flow_token: sent.interactive.flowToken, first_name: 'Asha', email: 'Asha@Example.com', birthday: '1994-08-15', offers: true,
    });
    const nfm = { type: 'interactive', context: { id: `wamid.form${run}` }, interactive: { type: 'nfm_reply', nfm_reply: { name: 'flow', body: 'Sent', response_json: responseJson } } };
    await ingest(inbound(`wamid.sub${run}`, nfm));
    await ingest(inbound(`wamid.sub${run}`, nfm)); // Meta retries: stored once
    expect((await processWhatsAppEvents(pool, ws.workspaceId, 200, { hasher })).failed).toBe(0);

    const rows = await listFormResponses(pool, as(), id);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.answers.map((a) => `${a.label}=${a.text}`)).toEqual([
      'First name=Asha', 'Email=Asha@Example.com', 'Birthday (for a treat)=1994-08-15',
      'Send me offers and new arrivals on WhatsApp. I can reply STOP anytime.=Yes',
    ]);
    expect(rows[0]!.saved).toEqual({ first_name: 'Asha', email: 'asha@example.com', attributes: { birthday: '1994-08-15' }, tag: 'vip', opt_in: true });
    await expect(listFormResponses(pool, as('analyst'), id)).rejects.toThrow();

    const state = await withWorkspace(pool, { workspaceId: ws.workspaceId, actorType: 'system' }, async (db) => ({
      contact: (await db.query(`select first_name, email::text, tags, attributes->>'birthday' as birthday from contacts where id = $1`, [contactId])).rows[0],
      identity: (await db.query(`select count(*)::int as n from contact_identities where contact_id = $1 and type = 'email'`, [contactId])).rows[0].n,
      consent: (await db.query(`select status::text from consents where contact_id = $1 and channel = 'whatsapp' and purpose = 'marketing'`, [contactId])).rows[0]?.status,
      source: (await db.query(`select source, evidence->>'form_id' as form_id from consent_events where contact_id = $1 order by occurred_at desc limit 1`, [contactId])).rows[0],
      inbox: (await db.query(`select body, payload->>'form_id' as form_id, intent::text from inbound_messages where provider_message_id = $1`, [`wamid.sub${run}`])).rows[0],
      thanks: (await db.query(`select rendered->>'text' as text from messages where idempotency_key like 'auto:form:%' and contact_id = $1`, [contactId])).rows,
      event: (await db.query(`select payload from domain_events where event_type = 'inbound.form_submitted' and contact_id = $1`, [contactId])).rows,
      ai: (await db.query(`select count(*)::int as n from ai_tasks where contact_id = $1`, [contactId]).catch(() => ({ rows: [{ n: 0 }] }))).rows[0].n,
    }));
    expect(state.contact).toEqual({ first_name: 'Asha', email: 'asha@example.com', tags: ['vip'], birthday: '1994-08-15' });
    expect(state.identity).toBe(1);
    expect(state.consent).toBe('granted');
    expect(state.source).toEqual({ source: 'optin_form', form_id: id });
    expect(state.inbox.form_id).toBe(id);
    expect(state.inbox.body).toContain('📝 VIP list\nFirst name: Asha');
    expect(state.thanks).toEqual([{ text: 'Thanks, you are in!' }]);
    expect(state.event).toHaveLength(1);
    expect(state.event[0].payload.form_id).toBe(id);
    expect(state.ai).toBe(0);
    expect((await contactFormResponses(pool, as(), contactId))[0]).toMatchObject({ formId: id, formName: 'VIP list' });

    const csv = await formResponsesCsv(pool, as(), id);
    expect(csv!.filename).toBe('vip-list-responses.csv');
    expect(csv!.csv.split('\r\n')[0]).toBe('"Submitted at","Name","Phone","First name","Email","Birthday (for a treat)","Send me offers and new arrivals on WhatsApp. I can reply STOP anytime."');
    expect(csv!.csv).toContain(`"Asha","${custPhone}","Asha","Asha@Example.com","1994-08-15","Yes"`);
  });

  it('recognises a reply to a template button by its token, and follows Flow status webhooks', async () => {
    const f = (await listForms(pool, as())).find((x) => x.name === 'VIP list')!;
    const detail = (await getForm(pool, as(), f.id))!;
    const responseJson = JSON.stringify({ flow_token: flowToken(f.id, 'tpl'), first_name: 'Someone else', '=cmd': 'x' });
    const r = await processInboundMessage(pool, ws.workspaceId, {
      channelAccountId: metaAccount, providerMessageId: `wamid.tpl${run}`, from: custPhone, type: 'flow', text: 'Sent',
      flowReply: { responseJson }, receivedAt: new Date(),
    });
    expect(r.form).toMatchObject({ formId: f.id, optedIn: false, thankYouQueued: true });
    // The name was already set, so it is not overwritten.
    const rows = await listFormResponses(pool, as(), f.id);
    expect(rows[0]!.saved).toEqual({ tag: 'vip' });
    // An unknown token is just a message.
    const none = await processInboundMessage(pool, ws.workspaceId, {
      channelAccountId: metaAccount, providerMessageId: `wamid.x${run}`, from: custPhone, type: 'flow', text: 'Sent',
      flowReply: { responseJson: JSON.stringify({ flow_token: 'unused' }) }, receivedAt: new Date(),
    });
    expect(none.form).toBeNull();

    await ingest(change('flows', { event: 'FLOW_STATUS_CHANGE', flow_id: detail.flowId, old_status: 'PUBLISHED', new_status: 'THROTTLED', message: 'Too many errors' }));
    await ingest(change('flows', { event: 'FLOW_STATUS_CHANGE', flow_id: '1', old_status: 'DRAFT', new_status: 'PUBLISHED' }));
    const sum = await processWhatsAppEvents(pool, ws.workspaceId, 200, { hasher });
    expect(sum).toMatchObject({ failed: 0, ignored: 1 });
    expect(await getForm(pool, as(), f.id)).toMatchObject({ status: 'throttled', lastError: 'WhatsApp: Too many errors' });
  });

  it('simulates a submission on the test number and archives forms', async () => {
    const sbx = (await addSandboxWhatsApp(pool, as())).id;
    const id = await createForm(pool, as(), { starterKey: 'feedback' });
    await publishForm(pool, as(), id, deps, { channelAccountId: sbx });
    const phone = `+91977${digits.slice(-7)}`;
    await processInboundMessage(pool, ws.workspaceId, { channelAccountId: sbx, providerMessageId: `sbx.in.${run}`, from: phone, type: 'text', text: 'hello', receivedAt: new Date() }, { hasher });
    const cid = await withWorkspace(pool, { workspaceId: ws.workspaceId, actorType: 'system' }, async (db) =>
      (await db.query<{ id: string }>(`select id from contacts where phone_e164 = $1`, [phone])).rows[0]?.id,
    );
    // A chat from an unknown number creates no contact; add one, then send the form.
    const contact = cid ?? (await upsertContact(pool, hasher, as(), { phone, source: 'manual' })).contactId!;
    await processInboundMessage(pool, ws.workspaceId, { channelAccountId: sbx, providerMessageId: `sbx.in2.${run}`, from: phone, type: 'text', text: 'hello again', receivedAt: new Date() }, { hasher });
    await sendFormInChat(pool, as(), contact, id);
    const r = await simulateFormSubmission(pool, as(), { phone, values: { rating: '4 – Good', better: 'Faster delivery', junk: 'x' } }, { hasher });
    expect(r.form?.formId).toBe(id);
    const rows = await listFormResponses(pool, as(), id);
    expect(rows[0]!.answers.map((a) => a.text)).toEqual(['4 – Good', 'Faster delivery']);
    expect(rows[0]!.saved).toEqual({ attributes: { last_rating: '4 – Good' } });

    calls.length = 0;
    await archiveForm(pool, as(), id, deps);
    expect(calls).toEqual([expect.stringMatching(/^deprecate:/)]);
    expect((await listForms(pool, as())).some((x) => x.id === id)).toBe(false);
    expect((await listForms(pool, as(), { archived: true })).find((x) => x.id === id)).toMatchObject({ archived: true, status: 'deprecated' });
    // Answers keep their link to the archived form.
    expect(await listFormResponses(pool, as(), id)).toHaveLength(1);
  });

  it('publishes a live form with an endpoint key and serves its first screen to ingress', async () => {
    const id = await createForm(pool, as(), { starterKey: 'product_finder' });
    const form = (await getForm(pool, as(), id))!;
    const definition: FormDefinition = {
      ...form.definition,
      prefill: true,
      pages: [
        {
          title: 'Pick a product',
          fields: [
            { id: 'first_name', kind: 'short_text', label: 'First name', required: true, saveTo: 'first_name' },
            { id: 'product', kind: 'dropdown', label: 'Product', required: true, optionsFrom: 'catalog' },
          ],
        },
      ],
    };
    await saveForm(pool, as(), id, { name: 'Live finder', category: form.category, definition, messageBody: 'Pick one', messageCta: 'Choose', addTag: null, thankYou: null });
    // Without the server settings a live form cannot be published.
    await expect(publishForm(pool, as(), id, deps, { channelAccountId: metaAccount })).rejects.toMatchObject({ code: 'invalid' });

    calls.length = 0;
    const liveDeps = { ...deps, live: { endpointUrl: (a: string) => `https://in.example.test/flows/${a}`, secret: flowSecret } };
    await publishForm(pool, as(), id, liveDeps, { channelAccountId: metaAccount });
    expect(calls[0]).toBe('key');
    expect(calls[1]).toBe(`create:${form.category}@https://in.example.test/flows/${metaAccount}`);
    expect(lastFlowJson).toMatchObject({ data_api_version: '3.0', routing_model: { PAGE_A: [] } });
    expect(lastFlowJson.screens[0].data).toHaveProperty('product_options');
    expect(uploadedKey).toMatch(/^-----BEGIN PUBLIC KEY-----/);
    // A second publish reuses the uploaded key.
    calls.length = 0;
    await saveForm(pool, as(), id, { name: 'Live finder', category: form.category, definition: { ...definition, submitLabel: 'Done' }, messageBody: 'Pick one', messageCta: 'Choose', addTag: null, thankYou: null });
    await publishForm(pool, as(), id, liveDeps, { channelAccountId: metaAccount });
    expect(calls.filter((c) => c === 'key')).toHaveLength(0);
    expect((await flowEndpointStatus(pool, as()))[0]).toMatchObject({ channelAccountId: metaAccount });

    const { messageId } = await sendFormInChat(pool, as('support'), contactId, id);
    const sent = await withWorkspace(pool, { workspaceId: ws.workspaceId, actorType: 'system' }, async (db) => {
      await db.query(
        `insert into catalog_products (workspace_id, channel_account_id, retailer_id, name, price_text, availability)
         values ($1, $2, 'sku-a', 'Aloe gel', '₹299', 'in stock'), ($1, $2, 'sku-b', 'Old soap', null, 'out of stock')`,
        [ws.workspaceId, metaAccount],
      );
      return (await db.query<{ rendered: Record<string, any> }>(`select rendered from messages where id = $1`, [messageId])).rows[0]!.rendered;
    });
    expect(sent.interactive).toMatchObject({ kind: 'flow', live: true });
    expect(sent.interactive.screen).toBeUndefined();

    const [key, init, unknown] = await withRole(pool, 'app_ingress', async (db) => [
      (await db.query<{ workspace_id: string; sealed: Buffer }>('select * from app.flow_endpoint_key($1)', [metaAccount])).rows[0],
      (await db.query<{ r: any }>('select app.flow_endpoint_init($1, $2) as r', [metaAccount, sent.interactive.flowToken])).rows[0]!.r,
      (await db.query<{ r: any }>('select app.flow_endpoint_init($1, $2) as r', [metaAccount, flowToken(randomUUID(), 'tpl')])).rows[0]!.r,
    ]);
    expect(key!.workspace_id).toBe(ws.workspaceId);
    expect(() => openFlowPrivateKey(flowSecret, metaAccount, key!.sealed)).not.toThrow();
    expect(init.firstName).toBe('Asha');
    expect(init.products).toEqual([{ id: 'sku-a', name: 'Aloe gel', price: '₹299' }]);
    expect(init.definition.prefill).toBe(true);
    expect(unknown).toBeNull();
    // The template token (no contact) still gets the products, without a name.
    const tpl = await withRole(pool, 'app_ingress', async (db) =>
      (await db.query<{ r: any }>('select app.flow_endpoint_init($1, $2) as r', [metaAccount, flowToken(id, 'tpl')])).rows[0]!.r,
    );
    expect(tpl).toMatchObject({ firstName: null, products: [{ id: 'sku-a' }] });
  });
});
