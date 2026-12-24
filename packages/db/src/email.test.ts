import { randomBytes, randomUUID } from 'node:crypto';
import { LocalKeyProvider } from '@nudgely/crypto';
import type { EmailProvider } from '@nudgely/core/ports';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  IdentityHasher,
  addEmailDomain,
  addSandboxEmail,
  applyEmailEvents,
  applyEmailUnsubscribes,
  changeConsentManually,
  checkEmailDomain,
  createCampaign,
  createPool,
  createSegment,
  createStarterEmail,
  createWorkspace,
  getEmailTemplate,
  listEmailSenders,
  reviewCampaign,
  saveEmailSettings,
  saveEmailTemplate,
  scheduleCampaign,
  sendEmailRunBatch,
  startCampaign,
  advanceDueEnrollments,
  updateCampaign,
  upsertContact,
  withRole,
  type EmailSendRequest,
  type JourneySender,
  type Membership,
  type SendOutcome,
} from './index';

const url = process.env.DATABASE_URL_TEST;

describe.skipIf(!url)('email against Postgres', () => {
  const pool = createPool(url ?? '');
  const hasher = new IdentityHasher(new LocalKeyProvider(randomBytes(32).toString('base64')));
  const run = randomUUID().slice(0, 8);
  const owner = { id: randomUUID(), email: `e-owner-${run}@example.test` };
  let ws: Membership;
  const as = (role: Membership['role'] = 'owner') => ({ workspaceId: ws.workspaceId, userId: owner.id, role });
  const c: Record<string, string> = {};
  let segmentId = '';
  const sent: EmailSendRequest[] = [];
  const fakeSend = async (req: EmailSendRequest): Promise<SendOutcome> => {
    sent.push(req);
    return { ok: true, providerMessageId: `em_${req.messageId}` };
  };

  beforeAll(async () => {
    await pool.query('insert into users (id, email) values ($1, $2)', [owner.id, owner.email]);
    ws = await createWorkspace(pool, owner.id, { name: 'Chai Co', slug: `eml-${run}` });
    await pool.query(
      `insert into messaging_policies (workspace_id, quiet_hours) values ($1, '{"marketing":{"start":"00:00","end":"00:00"}}')
       on conflict (workspace_id) do update set quiet_hours = excluded.quiet_hours`,
      [ws.workspaceId],
    );
    const add = async (k: string, email: string | null, consent: boolean) => {
      c[k] = (await upsertContact(pool, hasher, as(), { firstName: k, email: email ?? undefined, phone: email ? undefined : '9876500001', tags: ['news'], source: 'manual' })).contactId;
      if (consent && email) await changeConsentManually(pool, as(), c[k]!, { channel: 'email', purpose: 'marketing', action: 'grant', note: 'Newsletter form' });
    };
    await add('asha', 'asha@example.com', true);
    await add('bharat', 'bharat.bounce@example.com', true);
    await add('chitra', 'chitra@example.com', false); // no email consent
    await add('dev', null, false); // phone only
    await add('esha', 'esha.complaint@example.com', true);
    segmentId = (await createSegment(pool, as(), { name: 'Newsletter', kind: 'dynamic', definition: { match: 'all', rules: [{ field: 'tag', op: 'has', value: 'news' }] } })).id;
  });
  afterAll(() => pool.end());

  it('adds a real domain as pending with its DNS records, and makes it active once DKIM, SPF and DMARC are in place', async () => {
    let status = 'pending';
    const provider = {
      id: 'resend',
      createDomain: async () => ({
        providerDomainId: 'dom_1',
        records: [
          { purpose: 'DKIM', type: 'TXT', name: `resend._domainkey.mail.chaico.in`, value: 'p=abc', status: 'pending' },
          { purpose: 'SPF', type: 'TXT', name: `send.mail.chaico.in`, value: 'v=spf1 include:amazonses.com ~all', status: 'pending' },
        ],
      }),
      getDomain: async () => ({
        status,
        records: [
          { purpose: 'DKIM', type: 'TXT', name: `resend._domainkey.mail.chaico.in`, value: 'p=abc', status: status === 'verified' ? 'verified' : 'pending' },
          { purpose: 'SPF', type: 'TXT', name: `send.mail.chaico.in`, value: 'v=spf1 include:amazonses.com ~all', status: status === 'verified' ? 'verified' : 'pending' },
        ],
      }),
      verifyDomain: async () => undefined,
      deleteDomain: async () => undefined,
    } as unknown as EmailProvider;

    await expect(addEmailDomain(pool, as(), { domain: 'gmail.com', fromName: 'Chai', fromLocal: 'hello' }, provider)).rejects.toMatchObject({ code: 'invalid' });
    await expect(addEmailDomain(pool, as(), { domain: 'mail.chaico.in', fromName: 'Chai', fromLocal: 'hello' }, null)).rejects.toMatchObject({ code: 'not_configured' });
    await expect(addEmailDomain(pool, as('marketer'), { domain: 'mail.chaico.in', fromName: 'Chai', fromLocal: 'hello' }, provider)).rejects.toThrow();
    const s = await addEmailDomain(pool, as(), { domain: 'https://Mail.ChaiCo.in/', fromName: 'Chai Co', fromLocal: 'hello', replyTo: 'care@chaico.in' }, provider);
    expect(s).toMatchObject({ status: 'pending', domain: 'mail.chaico.in', fromAddress: 'hello@mail.chaico.in', replyTo: 'care@chaico.in' });
    expect(s.missing).toEqual(['DKIM', 'SPF', 'DMARC']);
    expect(s.suggestedDmarc).toMatchObject({ name: '_dmarc.chaico.in' });

    const noDmarc = async () => [] as string[][];
    let after = await checkEmailDomain(pool, ws.workspaceId, s.id, { provider, resolveTxt: noDmarc });
    expect(after?.status).toBe('pending');
    status = 'verified';
    after = await checkEmailDomain(pool, ws.workspaceId, s.id, { provider, resolveTxt: noDmarc });
    expect(after).toMatchObject({ status: 'pending', missing: ['DMARC'] });
    const withDmarc = async (name: string) => (name === '_dmarc.chaico.in' ? [['v=DMARC1; p=none; rua=mailto:d@chaico.in']] : []);
    after = await checkEmailDomain(pool, ws.workspaceId, s.id, { provider, resolveTxt: withDmarc });
    expect(after).toMatchObject({ status: 'active', missing: [], dmarc: { present: true, policy: 'none' } });
    expect(after?.connectedAt).toBeInstanceOf(Date);
    expect(after?.warmupCap).toBe(500);
    // Losing a record later breaks a sending domain and tells the admins.
    after = await checkEmailDomain(pool, ws.workspaceId, s.id, { provider, resolveTxt: noDmarc });
    expect(after?.status).toBe('error');
    const n = await pool.query(`select count(*)::int as n from notifications where workspace_id = $1 and type = 'email_domain_broken'`, [ws.workspaceId]);
    expect(n.rows[0].n).toBeGreaterThan(0);
    await pool.query(`update channel_accounts set status = 'disconnected' where id = $1`, [s.id]);
  });

  it('saves block emails with plain-word problems, and copies starters once', async () => {
    await expect(saveEmailTemplate(pool, as(), { name: 'x', purpose: 'marketing', subject: '', preheader: '', blocks: [] })).rejects.toMatchObject({ code: 'invalid' });
    const id = await createStarterEmail(pool, as(), 'new_launch');
    expect(await createStarterEmail(pool, as(), 'new_launch')).toBe(id);
    const t = await getEmailTemplate(pool, as(), id);
    expect(t).toMatchObject({ purpose: 'marketing', starterKey: 'new_launch' });
    expect(t!.blocks.length).toBeGreaterThan(1);
  });

  it('reviews and sends an email campaign: gate per contact, tracked links, unsubscribe header and footer', async () => {
    const tplId = await saveEmailTemplate(pool, as(), {
      name: 'Monsoon sale',
      purpose: 'marketing',
      subject: 'Hi {{first_name}}, monsoon sale at {{shop_name}}',
      preheader: '20% off chai',
      blocks: [
        { type: 'heading', text: 'Monsoon sale' },
        { type: 'text', text: 'Hi {{first_name}}, fresh masala chai is 20% off this week.' },
        { type: 'button', text: 'Shop now', url: 'https://chaico.in/sale' },
      ],
    });
    const id = await createCampaign(pool, as(), { name: 'Monsoon email', segmentId, channel: 'email' });
    await updateCampaign(pool, as(), id, { name: 'Monsoon email', segmentId, templateId: null, emailTemplateId: tplId, sendAt: 'now', scheduledAt: null, quietHoursOverride: false });
    let r = await reviewCampaign(pool, as(), id);
    expect(r.channel).toBe('email');
    expect(r.problems.some((p) => /sending domain/.test(p))).toBe(true);

    const sender = await addSandboxEmail(pool, as());
    expect(sender).toMatchObject({ status: 'active', sandbox: true });
    expect((await listEmailSenders(pool, as())).map((s) => s.id)).toContain(sender.id);
    r = await reviewCampaign(pool, as(), id);
    expect(r.problems).toEqual([]);
    expect(r.warnings.some((w) => /business address/.test(w))).toBe(true);
    expect(r).toMatchObject({ audience: 5, sendable: 3, excluded: { noPhone: 1, noConsent: 1, suppressed: 0 }, emailTemplate: { name: 'Monsoon sale' } });
    await saveEmailSettings(pool, as(), { address: 'Chai Co, 12 MG Road, Bengaluru 560001', privacyUrl: 'https://chaico.in/privacy' });

    await scheduleCampaign(pool, as(), id);
    const runId = await startCampaign(pool, ws.workspaceId, id);
    expect(runId).toBeTruthy();
    const b = await sendEmailRunBatch(pool, ws.workspaceId, runId!, fakeSend, { linkBase: 'https://go.example.test' });
    expect(b).toMatchObject({ sent: 3, failed: 0, state: 'done' });
    expect(b.sandboxSent).toHaveLength(3);
    const asha = sent.find((s) => s.to === 'asha@example.com')!;
    expect(asha.subject).toBe('Hi asha, monsoon sale at Chai Co');
    expect(asha.from).toMatch(/<hello@/);
    expect(asha.html).toContain('https://go.example.test/l/');
    expect(asha.html).not.toContain('https://chaico.in/sale');
    expect(asha.html).toContain('12 MG Road');
    expect(asha.headers['List-Unsubscribe']).toMatch(/^<https:\/\/go\.example\.test\/u\/[A-Za-z0-9]{24}>$/);
    expect(asha.headers['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click');
    const link = await pool.query(`select destination_url from short_links l join messages m on m.id = l.message_id where m.id = $1`, [asha.messageId]);
    expect(link.rows[0].destination_url).toMatch(/^https:\/\/chaico\.in\/sale\?utm_source=email/);
    const stored = await pool.query(`select rendered->>'kind' as kind, rendered->>'subject' as subject from messages where id = $1`, [asha.messageId]);
    expect(stored.rows[0]).toEqual({ kind: 'email', subject: 'Hi asha, monsoon sale at Chai Co' });
  });

  it('turns bounces and complaints into suppressions, and complaints into an email opt-out', async () => {
    const msg = async (to: string) => sent.find((s) => s.to === to)!;
    const at = new Date();
    const bharat = await msg('bharat.bounce@example.com');
    const esha = await msg('esha.complaint@example.com');
    const asha = await msg('asha@example.com');
    await applyEmailEvents(pool, ws.workspaceId, [
      { kind: 'email_event', providerMessageId: `em_${asha.messageId}`, type: 'delivered', occurredAt: at },
      { kind: 'email_event', providerMessageId: `em_${asha.messageId}`, type: 'clicked', occurredAt: at },
      { kind: 'email_event', providerMessageId: `em_${bharat.messageId}`, type: 'bounced', bounceType: 'hard', occurredAt: at },
      { kind: 'email_event', providerMessageId: `em_${esha.messageId}`, type: 'delivered', occurredAt: at },
      { kind: 'email_event', providerMessageId: `em_${esha.messageId}`, type: 'complained', occurredAt: at },
    ]);
    const m = await pool.query<{ to_address: string; status: string; error_code: string | null; clicked: boolean }>(
      `select to_address, status::text, error_code, first_clicked_at is not null as clicked from messages where id = any($1::uuid[]) order by to_address`,
      [[asha.messageId, bharat.messageId, esha.messageId]],
    );
    expect(m.rows).toEqual([
      { to_address: 'asha@example.com', status: 'delivered', error_code: null, clicked: true },
      { to_address: 'bharat.bounce@example.com', status: 'failed', error_code: 'hard_bounce', clicked: false },
      { to_address: 'esha.complaint@example.com', status: 'delivered', error_code: null, clicked: false },
    ]);
    const sup = await pool.query(`select reason from suppression_list where workspace_id = $1 and channel = 'email' order by reason`, [ws.workspaceId]);
    expect(sup.rows.map((x) => x.reason)).toEqual(['complaint', 'hard_bounce']);
    const consent = await pool.query(`select status::text from consents where contact_id = $1 and channel = 'email' and purpose = 'marketing'`, [c.esha]);
    expect(consent.rows[0].status).toBe('withdrawn');

    // A second campaign now leaves both out.
    const id = await createCampaign(pool, as(), { name: 'Again', segmentId, channel: 'email' });
    const tpl = (await pool.query(`select id from email_templates where workspace_id = $1 and name = 'Monsoon sale'`, [ws.workspaceId])).rows[0].id;
    await updateCampaign(pool, as(), id, { name: 'Again', segmentId, templateId: null, emailTemplateId: tpl, sendAt: 'now', scheduledAt: null, quietHoursOverride: true });
    const r = await reviewCampaign(pool, as(), id);
    expect(r.excluded).toMatchObject({ suppressed: 2, noConsent: 1 }); // suppression is checked before consent
  });

  it('records a one-click unsubscribe from the public page as an email opt-out', async () => {
    const asha = sent.find((s) => s.to === 'asha@example.com')!;
    const token = asha.headers['List-Unsubscribe']!.match(/\/u\/([A-Za-z0-9]{24})>/)![1]!;
    const info = await withRole(pool, 'app_ingress', (db) => db.query(`select brand, done from app.email_unsubscribe_info($1)`, [token]));
    expect(info.rows[0]).toEqual({ brand: 'Chai Co', done: false });
    const out = await withRole(pool, 'app_ingress', (db) => db.query(`select brand from app.email_unsubscribe($1, 'one_click')`, [token]));
    expect(out.rows[0].brand).toBe('Chai Co');
    // The opt-out holds at once (pending), and is written as a consent event by the worker.
    const r1 = await reviewCampaign(pool, as(), (await createCampaign(pool, as(), { name: 'Check', segmentId, channel: 'email' })));
    expect(r1.audience).toBe(5);
    expect(await applyEmailUnsubscribes(pool, ws.workspaceId)).toBe(1);
    expect(await applyEmailUnsubscribes(pool, ws.workspaceId)).toBe(0);
    const consent = await pool.query(`select status::text from consents where contact_id = $1 and channel = 'email' and purpose = 'marketing'`, [c.asha]);
    expect(consent.rows[0].status).toBe('withdrawn');
    const ev = await pool.query(`select source from consent_events where contact_id = $1 and channel = 'email' order by occurred_at desc limit 1`, [c.asha]);
    expect(ev.rows[0].source).toBe('email_unsubscribe');
  });

  it('sends an email from a journey step, with the order filled in, and skips people without consent', async () => {
    const tplId = await saveEmailTemplate(pool, as(), {
      name: 'Order thanks',
      purpose: 'transactional',
      subject: 'Thanks for order {{order_name}}',
      preheader: '',
      blocks: [{ type: 'text', text: 'Hi {{first_name}}, we got your order {{order_name}} for {{order_total}}.' }],
    });
    const def = {
      schema_version: '1.0',
      trigger: { type: 'order_created' },
      nodes: [
        { id: 'mail', type: 'send_email', config: { email_template_id: tplId } },
        { id: 'end', type: 'exit', config: {} },
      ],
      edges: [{ from: 'trigger', to: 'mail' }, { from: 'mail', to: 'end' }],
    };
    const j = await pool.query<{ id: string }>(
      `insert into journeys (workspace_id, name, status, trigger_type) values ($1, 'Order email', 'active', 'order_created') returning id`,
      [ws.workspaceId],
    );
    const v = await pool.query<{ id: string }>(
      `insert into journey_versions (workspace_id, journey_id, version, definition, checksum, published_at) values ($1, $2, 1, $3, 'x', now()) returning id`,
      [ws.workspaceId, j.rows[0]!.id, def],
    );
    await pool.query(`update journeys set active_version_id = $2 where id = $1`, [j.rows[0]!.id, v.rows[0]!.id]);
    const fresh = (await upsertContact(pool, hasher, as(), { firstName: 'Farah', email: 'farah@example.com', source: 'manual' })).contactId;
    await changeConsentManually(pool, as(), fresh, { channel: 'email', purpose: 'transactional', action: 'grant', note: 'Ticked the box at checkout' });
    for (const [contact, key] of [[fresh, 'a'], [c.chitra!, 'b']] as const)
      await pool.query(
        `insert into journey_enrollments (workspace_id, journey_id, journey_version_id, contact_id, dedupe_key, current_node_id, context, next_run_at)
         values ($1, $2, $3, $4, $5, 'mail', $6, now())`,
        [ws.workspaceId, j.rows[0]!.id, v.rows[0]!.id, contact, `t-${key}`, { order: { name: '#1042', total: '1299.00' } }],
      );
    const mails: EmailSendRequest[] = [];
    const sender: JourneySender = {
      template: async () => ({ ok: false, errorKind: 'unknown' }),
      session: async () => ({ ok: false, errorKind: 'unknown' }),
      email: async (req) => (mails.push(req), { ok: true, providerMessageId: `em_${req.messageId}` }),
    };
    const a = await advanceDueEnrollments(pool, ws.workspaceId, sender);
    expect(mails).toHaveLength(1);
    expect(mails[0]).toMatchObject({ to: 'farah@example.com', subject: 'Thanks for order #1042' });
    expect(mails[0]!.text).toContain('₹1,299');
    expect(mails[0]!.headers['List-Unsubscribe']).toBeUndefined(); // order emails carry no unsubscribe
    expect(a.emailSent).toHaveLength(1);
    const steps = await pool.query<{ outcome: string }>(
      `select s.outcome from journey_step_runs s join journey_enrollments e on e.id = s.enrollment_id where e.journey_id = $1 and s.node_id = 'mail' order by e.dedupe_key`,
      [j.rows[0]!.id],
    );
    expect(steps.rows.map((x) => x.outcome)).toEqual(['sent', 'skipped_no_consent']);
  });
});
