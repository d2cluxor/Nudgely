import { createHmac, generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import { DpdpError } from '@nudgely/core';
import { LocalKeyProvider } from '@nudgely/crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CredentialVault,
  IdentityHasher,
  acceptDpa,
  acknowledgeBreachNotice,
  addConsentManager,
  announceSubprocessor,
  breachConsole,
  changeConsentManually,
  checkSendable,
  claimDpdpMail,
  contactConsentHistory,
  createRightsRequest,
  createWorkspace,
  createPool,
  dpaConsole,
  dpaStatus,
  draftBreachNotices,
  eraseForRightsRequest,
  erasureCertificateValid,
  expireConsents,
  exportConsentRegister,
  exportRightsData,
  getErasureCertificate,
  getRightsRequest,
  linkRightsContact,
  listBreachNotices,
  listRightsRequests,
  publicRightsBrand,
  publicSubprocessors,
  publishDpaVersion,
  receiveConsentArtefacts,
  recordDpdpMail,
  savePrivacySettings,
  sendBreachNotices,
  setStaff,
  submitPublicRightsRequest,
  updateRightsStatus,
  upsertContact,
  verifyConsentManagerRequest,
  verifyPublicRightsRequest,
  withWorkspace,
  workspacesWithExpiredConsents,
  type Membership,
} from './index';

describe('verifyConsentManagerRequest (no database)', () => {
  const body = JSON.stringify({ artefact_id: 'a1', status: 'granted' });
  const now = new Date('2026-12-27T10:00:00Z');
  const ts = String(Math.floor(now.getTime() / 1000));
  const secret = 'shared-secret-for-tests';
  const hdr = (h: Record<string, string>) => ({ get: (n: string) => h[n.toLowerCase()] ?? null });
  const hmac = (t: string, b: string) => `v1=${createHmac('sha256', secret).update(`${t}.${b}`).digest('hex')}`;

  it('accepts a good HMAC and refuses a wrong one, a stale timestamp or a changed body', () => {
    const cfg = { algorithm: 'hmac-sha256' as const, secret };
    expect(verifyConsentManagerRequest(cfg, { rawBody: body, headers: hdr({ 'x-nudgely-cm-timestamp': ts, 'x-nudgely-cm-signature': hmac(ts, body) }) }, now)).toMatchObject({ artefact_id: 'a1' });
    const bad = (h: Record<string, string>, b = body) => () => verifyConsentManagerRequest(cfg, { rawBody: b, headers: hdr(h) }, now);
    expect(bad({ 'x-nudgely-cm-timestamp': ts, 'x-nudgely-cm-signature': hmac(ts, body + ' ') })).toThrow(DpdpError);
    expect(bad({ 'x-nudgely-cm-timestamp': ts, 'x-nudgely-cm-signature': hmac(ts, body) }, body.replace('a1', 'a2'))).toThrow('Signature');
    const old = String(Number(ts) - 600);
    expect(bad({ 'x-nudgely-cm-timestamp': old, 'x-nudgely-cm-signature': hmac(old, body) })).toThrow(DpdpError);
    expect(bad({ 'x-nudgely-cm-timestamp': ts })).toThrow(DpdpError);
  });

  const jws = (alg: string, key: Parameters<typeof sign>[2], payload: object, kid?: string, algo: string | null = 'sha256') => {
    const h = Buffer.from(JSON.stringify({ alg, ...(kid ? { kid } : {}) })).toString('base64url');
    const p = Buffer.from(JSON.stringify(payload)).toString('base64url');
    return `${h}.${p}.${sign(algo, Buffer.from(`${h}.${p}`), key).toString('base64url')}`;
  };

  it('verifies ES256, RS256 and EdDSA JWS with the configured public key and key id', () => {
    const ec = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const ecPem = ec.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const good = jws('ES256', { key: ec.privateKey, dsaEncoding: 'ieee-p1363' }, { artefacts: [] }, 'k1');
    expect(verifyConsentManagerRequest({ algorithm: 'jws-es256', publicKeyPem: ecPem, keyId: 'k1' }, { rawBody: good, headers: hdr({}) })).toEqual({ artefacts: [] });
    // Wrong key id, wrong alg, tampered payload.
    expect(() => verifyConsentManagerRequest({ algorithm: 'jws-es256', publicKeyPem: ecPem, keyId: 'k2' }, { rawBody: good, headers: hdr({}) })).toThrow(DpdpError);
    expect(() => verifyConsentManagerRequest({ algorithm: 'jws-rs256', publicKeyPem: ecPem }, { rawBody: good, headers: hdr({}) })).toThrow(DpdpError);
    const [h, , s] = good.split('.');
    const forged = `${h}.${Buffer.from('{"artefacts":[1]}').toString('base64url')}.${s}`;
    expect(() => verifyConsentManagerRequest({ algorithm: 'jws-es256', publicKeyPem: ecPem }, { rawBody: forged, headers: hdr({}) })).toThrow(DpdpError);

    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const rsaPem = rsa.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    expect(verifyConsentManagerRequest({ algorithm: 'jws-rs256', publicKeyPem: rsaPem }, { rawBody: jws('RS256', rsa.privateKey, { x: 1 }), headers: hdr({}) })).toEqual({ x: 1 });

    const ed = generateKeyPairSync('ed25519');
    const edPem = ed.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    expect(verifyConsentManagerRequest({ algorithm: 'jws-eddsa', publicKeyPem: edPem }, { rawBody: jws('EdDSA', ed.privateKey, { y: 2 }, undefined, null), headers: hdr({}) })).toEqual({ y: 2 });
    // alg "none" is never accepted.
    const none = `${Buffer.from('{"alg":"none"}').toString('base64url')}.${Buffer.from('{}').toString('base64url')}.`;
    expect(() => verifyConsentManagerRequest({ algorithm: 'jws-eddsa', publicKeyPem: edPem }, { rawBody: none, headers: hdr({}) })).toThrow(DpdpError);
  });
});

const url = process.env.DATABASE_URL_TEST;

describe.skipIf(!url)('DPDP + TRAI pack against Postgres', () => {
  const pool = createPool(url ?? '');
  const keys = new LocalKeyProvider(randomBytes(32).toString('base64'));
  const hasher = new IdentityHasher(keys);
  const vault = new CredentialVault(keys);
  const run = randomUUID().slice(0, 8);
  const people = ['owner', 'admin', 'marketer', 'ownerB', 'staff', 'sales'] as const;
  const u = Object.fromEntries(people.map((k) => [k, { id: randomUUID(), email: `dpdp-${k.toLowerCase()}-${run}@example.test` }])) as Record<
    (typeof people)[number],
    { id: string; email: string }
  >;
  let A: Membership;
  let B: Membership;
  const as = (role: Membership['role'] = 'owner', who = u.owner.id) => ({ workspaceId: A.workspaceId, userId: who, role });
  const asB = () => ({ workspaceId: B.workspaceId, userId: u.ownerB.id, role: 'owner' as const });
  const sys = (ws: string) => ({ workspaceId: ws, actorType: 'system' as const });
  const gate = (contactId: string, channel: 'whatsapp' | 'email' = 'whatsapp', ws = () => A.workspaceId) =>
    withWorkspace(pool, sys(ws()), (db) => checkSendable(db, hasher, ws(), contactId, channel, 'marketing'));
  const settings = (over: Partial<Parameters<typeof savePrivacySettings>[2]> = {}) => ({
    expiry: {}, rightsDueDays: 30, grievanceName: 'Priya Shah', grievanceEmail: 'grievance@brand.test', grievancePhone: '', publicRequests: false, ...over,
  });
  let asha = '';
  let ravi = '';

  beforeAll(async () => {
    for (const x of Object.values(u)) await pool.query('insert into users (id, email, email_verified) values ($1, $2, true)', [x.id, x.email]);
    await pool.query(`insert into admin_users (user_id, level) values ($1, 'owner')`, [u.staff.id]);
    await setStaff(pool, u.staff.id, u.sales.email, 'sales');
    A = await createWorkspace(pool, u.owner.id, { name: `DPDP A ${run}`, slug: `dpdp-a-${run}` });
    B = await createWorkspace(pool, u.ownerB.id, { name: `DPDP B ${run}`, slug: `dpdp-b-${run}` });
    for (const [who, role] of [[u.admin.id, 'admin'], [u.marketer.id, 'marketer']] as const)
      await pool.query(`insert into workspace_members (workspace_id, user_id, role, status) values ($1, $2, $3, 'active')`, [A.workspaceId, who, role]);
    asha = (await upsertContact(pool, hasher, as(), { firstName: 'Asha', phone: '9876500001', email: `asha-${run}@example.com`, source: 'manual' })).contactId;
    ravi = (await upsertContact(pool, hasher, as(), { firstName: 'Ravi', phone: '9876500002', email: `ravi-${run}@example.com`, source: 'manual' })).contactId;
  });
  afterAll(() => pool.end());

  // ---------------------------------------------------------------------------------------
  it('applies the brand default expiry to new marketing consent and the gate stops expired consent', async () => {
    await savePrivacySettings(pool, as(), settings({ expiry: { whatsapp: 30, sms: '180' } }));
    await changeConsentManually(pool, as(), asha, { channel: 'whatsapp', purpose: 'marketing', action: 'grant', note: 'Ticked the box at checkout' });
    const k = (await pool.query(`select expires_at, captured_at from consents where contact_id = $1 and channel = 'whatsapp' and purpose = 'marketing'`, [asha])).rows[0];
    expect(Math.round((k.expires_at.getTime() - k.captured_at.getTime()) / 86_400_000)).toBe(30);
    await expect(gate(asha)).resolves.toEqual({ allowed: true });

    // A grant whose expiry is already past (e.g. a Consent Manager artefact) is stopped at once.
    await withWorkspace(pool, sys(A.workspaceId), (db) =>
      db.query(
        `insert into consent_events (workspace_id, contact_id, channel, purpose, action, notice_version, source, actor_type, expires_at)
         values ($1, $2, 'whatsapp', 'marketing', 'grant', 'manual', 'api', 'system', now() - interval '1 second')`,
        [A.workspaceId, asha],
      ),
    );
    await expect(gate(asha)).resolves.toEqual({ allowed: false, reason: 'consent_expired' });
    expect(await workspacesWithExpiredConsents(pool, 1000)).toContain(A.workspaceId);
    expect(await expireConsents(pool, A.workspaceId)).toBeGreaterThanOrEqual(1);
    const after = (await pool.query(`select status, expires_at, source from consents where contact_id = $1 and channel = 'whatsapp' and purpose = 'marketing'`, [asha])).rows[0];
    expect(after).toMatchObject({ status: 'withdrawn', expires_at: null, source: 'consent_expired' });
    await expect(gate(asha)).resolves.toEqual({ allowed: false, reason: 'consent_withdrawn' });
    const hist = await contactConsentHistory(pool, as(), asha);
    expect(hist[0]).toMatchObject({ action: 'expire', source: 'consent_expired' });
    // Bad settings are refused; transactional consent never gets the default expiry.
    await expect(savePrivacySettings(pool, as(), settings({ expiry: { sms: 0.5 } }))).rejects.toMatchObject({ code: 'invalid' });
    await expect(savePrivacySettings(pool, as('marketer', u.marketer.id), settings())).rejects.toThrow();
  });

  it('withdrawal wins over expiry and the notice text is stored with the event', async () => {
    await pool.query(
      `insert into consent_notices (workspace_id, version, channel, purpose, text, published_at) values ($1, 1, 'whatsapp', 'marketing', $2, now())`,
      [A.workspaceId, `Yes, send me offers on WhatsApp (${run}).`],
    );
    await withWorkspace(pool, sys(A.workspaceId), (db) =>
      db.query(
        `insert into consent_events (workspace_id, contact_id, channel, purpose, action, notice_version, source, actor_type)
         values ($1, $2, 'whatsapp', 'marketing', 'grant', '1', 'optin_widget', 'system')`,
        [A.workspaceId, ravi],
      ),
    );
    const ev = (await pool.query(`select notice_text, expires_at from consent_events where contact_id = $1 order by occurred_at desc limit 1`, [ravi])).rows[0];
    expect(ev.notice_text).toContain(run);
    expect(ev.expires_at).not.toBeNull();
    await changeConsentManually(pool, as(), ravi, { channel: 'whatsapp', purpose: 'marketing', action: 'withdraw', note: 'asked' });
    const k = (await pool.query(`select status, expires_at from consents where contact_id = $1 and channel = 'whatsapp' and purpose = 'marketing'`, [ravi])).rows[0];
    expect(k).toEqual({ status: 'withdrawn', expires_at: null });
    await expect(gate(ravi)).resolves.toEqual({ allowed: false, reason: 'consent_withdrawn' });
  });

  it('exports the consent register as CSV, masked for roles without export rights', async () => {
    const full = await exportConsentRegister(pool, as(), { contactId: ravi });
    expect(full.csv.split('\r\n')[0]).toContain('Notice text');
    expect(full.csv).toContain('+919876500002');
    expect(full.csv).toContain('form');
    const masked = await exportConsentRegister(pool, as('marketer', u.marketer.id), { contactId: ravi });
    expect(masked.csv).not.toContain('+919876500002');
    // Brand B sees nothing of brand A.
    const other = await exportConsentRegister(pool, asB(), { contactId: ravi });
    expect(other.rows).toBe(0);
  });

  // ---------------------------------------------------------------------------------------
  it('takes Consent Manager artefacts: signed grants apply, withdrawals take effect at once', async () => {
    const cm = await addConsentManager(pool, vault, as(), { name: 'Test CM', registrationNo: 'CM-1', algorithm: 'hmac-sha256', publicKeyPem: '', keyId: '', channels: ['whatsapp', 'sms'] });
    expect(cm.secret).toMatch(/^[A-Za-z0-9_-]{40,}$/);
    const post = (payload: object, secret = cm.secret!) => {
      const rawBody = JSON.stringify(payload);
      const ts = String(Math.floor(Date.now() / 1000));
      const h: Record<string, string> = { 'x-nudgely-cm-timestamp': ts, 'x-nudgely-cm-signature': `v1=${createHmac('sha256', secret).update(`${ts}.${rawBody}`).digest('hex')}` };
      return receiveConsentArtefacts(pool, { vault, hasher }, cm.id, { rawBody, headers: { get: (n) => h[n] ?? null } });
    };
    const issued = new Date(Date.now() - 60_000).toISOString();
    const g = await post({ artefacts: [
      { artefact_id: `art-${run}`, status: 'granted', principal: { type: 'phone', value: '+91 98765 00002' }, purposes: ['promotional'], issued_at: issued },
      { artefact_id: `nobody-${run}`, status: 'granted', principal: { type: 'email', value: 'nobody@example.com' }, purposes: ['marketing'], issued_at: issued },
      { artefact_id: 'bad', status: 'maybe' },
    ] });
    expect(g.results.map((r) => r.outcome)).toEqual(['applied', 'unmatched', 'invalid']);
    expect(g.results[0]!.eventsWritten).toBe(2);
    await expect(gate(ravi)).resolves.toEqual({ allowed: true });
    // Replays are ignored; an older artefact than one already seen is stale.
    expect((await post({ artefact_id: `art-${run}`, status: 'granted', principal: { type: 'phone', value: '+919876500002' }, purposes: ['marketing'], issued_at: issued })).results[0]!.outcome).toBe('duplicate');
    // Withdrawal by hash of the phone number.
    const hash = (await import('node:crypto')).createHash('sha256').update('+919876500002').digest('hex');
    const w = await post({ artefact_id: `art-${run}`, status: 'withdrawn', principal: { type: 'phone', sha256: hash }, purposes: ['marketing'], issued_at: new Date().toISOString() });
    expect(w.results[0]).toMatchObject({ outcome: 'applied', eventsWritten: 2 });
    await expect(gate(ravi)).resolves.toEqual({ allowed: false, reason: 'consent_withdrawn' });
    const stale = await post({ artefact_id: `art-${run}`, status: 'granted', principal: { type: 'phone', value: '+919876500002' }, purposes: ['marketing'], issued_at: new Date(Date.now() - 3_600_000).toISOString() });
    expect(stale.results[0]!.outcome).toBe('stale');
    await expect(gate(ravi)).resolves.toEqual({ allowed: false, reason: 'consent_withdrawn' });
    // A wrong secret is refused before anything is read.
    await expect(post({ artefact_id: 'x' }, 'wrong-secret')).rejects.toMatchObject({ code: 'signature' });
    // Brand B cannot see A's artefacts (RLS).
    const seen = await withWorkspace(pool, sys(B.workspaceId), (db) => db.query('select 1 from consent_artefacts where consent_manager_id = $1', [cm.id]));
    expect(seen.rowCount).toBe(0);
  });

  // ---------------------------------------------------------------------------------------
  it('rights requests: due dates, lifecycle, export, correction and erasure with a certificate', async () => {
    await savePrivacySettings(pool, as(), settings({ rightsDueDays: 15 }));
    await expect(createRightsRequest(pool, as(), { kind: 'access', name: '', email: '', phone: '', details: '', verification: 'Called from her number' })).rejects.toMatchObject({ code: 'invalid' });
    const r = await createRightsRequest(pool, as(), { kind: 'erasure', name: 'Ravi', email: '', phone: '98765 00002', details: 'Delete me', verification: 'Called from the number on file' });
    expect(Math.round((r.dueAt.getTime() - Date.now()) / 86_400_000)).toBe(15);
    const d = await getRightsRequest(pool, as(), r.id);
    expect(d!.candidates.map((c) => c.id)).toContain(ravi);
    await expect(updateRightsStatus(pool, as(), r.id, { status: 'completed', note: 'done' })).rejects.toThrow();
    await linkRightsContact(pool, as(), r.id, ravi);
    const json = await exportRightsData(pool, as(), r.id, 'json');
    expect(JSON.parse(json!.body).contact.phone).toBe('+919876500002');
    const csv = await exportRightsData(pool, as(), r.id, 'csv');
    expect(csv!.body.split('\r\n')[0]).toBe('Section,Item,Field,Value');
    await expect(exportRightsData(pool, as('marketer', u.marketer.id), r.id, 'json')).rejects.toThrow();
    // Erasure requests cannot be closed as done before the erasure.
    await expect(updateRightsStatus(pool, as(), r.id, { status: 'completed', note: 'Deleted everything' })).rejects.toMatchObject({ code: 'invalid' });
    const er = await eraseForRightsRequest(pool, as(), r.id);
    await updateRightsStatus(pool, as(), r.id, { status: 'completed', note: 'Erased; certificate sent to the customer' });
    await expect(updateRightsStatus(pool, as(), r.id, { status: 'in_progress', note: '' })).rejects.toMatchObject({ code: 'conflict' });
    const cert = await getErasureCertificate(pool, as(), er);
    expect(cert).not.toBeNull();
    expect(erasureCertificateValid(cert!)).toBe(true);
    expect(cert!.payload).toMatchObject({ certificate: 'erasure', requestId: er, scope: 'one_customer' });
    expect(cert!.payloadText).not.toContain('9876500002');
    expect(erasureCertificateValid({ ...cert!, payloadText: cert!.payloadText.replace('erasure', 'erasurf') })).toBe(false);
    // Brand B sees neither the request nor the certificate.
    expect(await getErasureCertificate(pool, asB(), er)).toBeNull();
    expect((await listRightsRequests(pool, asB())).find((x) => x.id === r.id)).toBeUndefined();
    // Overdue flag.
    const late = await createRightsRequest(pool, as(), { kind: 'grievance', name: '', email: 'late@example.com', phone: '', details: 'x', verification: 'Email from the address on file' });
    await pool.query(`update privacy_requests set due_at = now() - interval '1 day' where id = $1`, [late.id]);
    expect((await listRightsRequests(pool, as())).find((x) => x.id === late.id)!.overdue).toBe(true);
  });

  it('public request form: same answer for anyone, email link verification, then a request with a due date', async () => {
    const off = await submitPublicRightsRequest(pool, { formToken: 'x'.repeat(30), kind: 'access', email: 'a@example.com', phone: '', name: '', details: '' }, 'https://app.test');
    expect(off).toBe(false);
    await expect(savePrivacySettings(pool, as(), settings({ grievanceEmail: '', publicRequests: true }))).rejects.toMatchObject({ code: 'invalid' });
    await savePrivacySettings(pool, as(), settings({ publicRequests: true, rightsDueDays: 20 }));
    const tokenRow = (await pool.query('select public_token from dpdp_settings where workspace_id = $1', [A.workspaceId])).rows[0];
    const brand = await publicRightsBrand(pool, tokenRow.public_token);
    expect(brand).toMatchObject({ name: `DPDP A ${run}`, grievanceEmail: 'grievance@brand.test', dueDays: 20 });
    const email = `asha-${run}@example.com`;
    expect(await submitPublicRightsRequest(pool, { formToken: tokenRow.public_token, kind: 'access', email, phone: '', name: 'Asha', details: 'Send my data' }, 'https://app.test')).toBe(true);
    // Not a customer: same answer.
    expect(await submitPublicRightsRequest(pool, { formToken: tokenRow.public_token, kind: 'access', email: `stranger-${run}@example.com`, phone: '', name: '', details: '' }, 'https://app.test')).toBe(true);
    const mails = (await claimDpdpMail(pool, 500)).filter((m) => m.kind === 'rights_verify' && [email, `stranger-${run}@example.com`].includes(m.to));
    expect(mails).toHaveLength(2);
    const link = String(mails.find((m) => m.to === email)!.payload.link);
    expect(link).toMatch(/^https:\/\/app\.test\/privacy-request\/verify\/[A-Za-z0-9_-]{43}$/);
    await recordDpdpMail(pool, mails.map((m) => ({ id: m.id, status: 'sent' as const })));
    expect((await pool.query('select payload from dpdp_mail_outbox where id = $1', [mails[0]!.id])).rows[0].payload.link).toBeUndefined();
    const t = link.split('/').pop()!;
    expect(await verifyPublicRightsRequest(pool, 'z'.repeat(43))).toBeNull();
    const v = await verifyPublicRightsRequest(pool, t);
    expect(v).toMatchObject({ kind: 'access', already: false });
    expect(Math.round((new Date(v!.dueAt).getTime() - Date.now()) / 86_400_000)).toBe(20);
    expect((await verifyPublicRightsRequest(pool, t))!.already).toBe(true);
    const req = (await listRightsRequests(pool, as())).find((x) => x.source === 'public_form' && x.requesterEmail === email)!;
    expect(req.contactId).toBe(asha);
    const n = await pool.query(`select count(*)::int as n from notifications where workspace_id = $1 and type = 'privacy_request'`, [A.workspaceId]);
    expect(n.rows[0].n).toBeGreaterThanOrEqual(2); // owner and admin
  });

  // ---------------------------------------------------------------------------------------
  it('DPA: owner accepts the latest version; staff see status; new versions need 30 days notice', async () => {
    const st = await dpaStatus(pool, as());
    expect(st.latest).not.toBeNull();
    await expect(acceptDpa(pool, as('admin', u.admin.id), st.latest!.version)).rejects.toMatchObject({ code: 'forbidden' });
    expect(await acceptDpa(pool, as(), st.latest!.version)).toBe(true);
    expect(await acceptDpa(pool, as(), st.latest!.version)).toBe(false);
    const after = await dpaStatus(pool, as());
    expect(after.upToDate).toBe(true);
    expect(after.acceptances[0]).toMatchObject({ acceptedBy: u.owner.email, role: 'owner' });
    expect(Object.keys(after.acceptances[0]!)).not.toContain('ip');
    const con = await dpaConsole(pool, u.sales.id);
    expect(con.brands.find((b) => b.id === A.workspaceId)!.upToDate).toBe(true);
    expect(con.brands.find((b) => b.id === B.workspaceId)!.upToDate).toBe(false);
    await expect(dpaConsole(pool, u.owner.id)).rejects.toMatchObject({ code: 'forbidden' });

    const soon = new Date(Date.now() + 10 * 86_400_000).toISOString();
    const version = `${2100 + Math.floor(Math.random() * 800)}-0${1 + Math.floor(Math.random() * 9)}-1${Math.floor(Math.random() * 9)}`;
    await expect(publishDpaVersion(pool, u.staff.id, { version, title: 'Second version', summary: 'Adds X', effectiveAt: soon })).rejects.toMatchObject({ code: 'invalid' });
    await expect(publishDpaVersion(pool, u.sales.id, { version, title: 'Second version', summary: 'Adds X', effectiveAt: soon })).rejects.toMatchObject({ code: 'forbidden' });
    const later = new Date(Date.now() + 31 * 86_400_000).toISOString();
    expect(await publishDpaVersion(pool, u.staff.id, { version, title: `Second version ${run}`, summary: 'Adds a new sub-processor clause', effectiveAt: later })).toBeGreaterThanOrEqual(2);
    const now = await dpaStatus(pool, as());
    expect(now).toMatchObject({ upToDate: false, overdue: false });
    expect(now.latest!.version).toBe(version);
    const mail = await pool.query(`select count(*)::int as n from dpdp_mail_outbox where kind = 'dpa_new_version' and brand_id = $1 and payload->>'version' = $2`, [A.workspaceId, version]);
    expect(mail.rows[0].n).toBe(1); // owner only
    expect(await acceptDpa(pool, as(), version)).toBe(true);
  });

  it('sub-processors: public list and 30-day change notices to brand owners', async () => {
    const before = await publicSubprocessors(pool);
    expect(before.current.some((p) => p.name.startsWith('Meta Platforms'))).toBe(true);
    await expect(announceSubprocessor(pool, u.staff.id, { change: 'added', name: `New Vendor ${run}`, purpose: 'Testing', dataCategories: 'None', location: 'India', summary: 'We add a vendor', effectiveAt: new Date(Date.now() + 5 * 86_400_000).toISOString() })).rejects.toMatchObject({ code: 'invalid' });
    const notice = await announceSubprocessor(pool, u.staff.id, { change: 'added', name: `New Vendor ${run}`, purpose: 'Testing notices', dataCategories: 'Phone numbers', location: 'India', summary: 'We add a vendor for tests' });
    const pub = await publicSubprocessors(pool);
    expect(pub.current.some((p) => p.name === `New Vendor ${run}`)).toBe(false);
    expect(pub.changes.find((c) => c.id === notice)).toMatchObject({ upcoming: true, change: 'added' });
    const n = await pool.query(`select count(*)::int as n from notifications where workspace_id = $1 and type = 'subprocessor_notice' and payload->>'noticeId' = $2`, [A.workspaceId, notice]);
    expect(n.rows[0].n).toBe(1);
  });

  // ---------------------------------------------------------------------------------------
  it('breach notices: drafts per brand from a personal-data incident, sent and recorded per brand', async () => {
    const inc = (await pool.query(
      `insert into security_incidents (ref, title, severity, detected_at, summary, personal_data, reported_by)
       values ($1, 'Leaked key', 'sev2', now() - interval '2 hours', 'An API key was exposed in a log.', false,
               (select id from admin_users where user_id = $2)) returning id, ref, detected_at, summary`,
      [`INC-T-${run}`, u.staff.id],
    )).rows[0];
    const incident = { id: inc.id, ref: inc.ref, detectedAt: inc.detected_at, summary: inc.summary, actions: null, personalData: true };
    await pool.query('update security_incidents set personal_data = false where id = $1', [inc.id]);
    await expect(draftBreachNotices(pool, u.staff.id, incident, { brandIds: [A.workspaceId], contactEmail: 'security@nudgely.test' })).rejects.toMatchObject({ code: 'invalid' });
    await pool.query('update security_incidents set personal_data = true where id = $1', [inc.id]);
    expect(await draftBreachNotices(pool, u.staff.id, incident, { brandIds: [A.workspaceId, B.workspaceId], contactEmail: 'security@nudgely.test' })).toBe(2);
    const drafts = await breachConsole(pool, u.staff.id, inc.id);
    expect(drafts.map((d) => d.brand).sort()).toEqual([`DPDP A ${run}`, `DPDP B ${run}`]);
    expect(drafts.find((d) => d.workspaceId === A.workspaceId)!.whatHappened).toContain(`DPDP A ${run}`);
    // Brands see nothing until sent.
    expect(await listBreachNotices(pool, as())).toHaveLength(0);
    expect(await sendBreachNotices(pool, u.staff.id, inc.id, [drafts.find((d) => d.workspaceId === A.workspaceId)!.id])).toBe(1);
    const seen = await listBreachNotices(pool, as());
    expect(seen).toHaveLength(1);
    expect(seen[0]!.incidentRef).toBe(`INC-T-${run}`);
    expect(await listBreachNotices(pool, asB())).toHaveLength(0);
    const nA = await pool.query(`select count(*)::int as n from notifications where workspace_id = $1 and type = 'breach_notice'`, [A.workspaceId]);
    expect(nA.rows[0].n).toBe(2); // owner and admin in-app
    const mA = await pool.query(`select count(*)::int as n from dpdp_mail_outbox where kind = 'breach_notice' and brand_id = $1`, [A.workspaceId]);
    expect(mA.rows[0].n).toBe(1); // owner email
    expect(await sendBreachNotices(pool, u.staff.id, inc.id, null)).toBe(1);
    const i2 = (await pool.query('select brands_affected from security_incidents where id = $1', [inc.id])).rows[0];
    expect(i2.brands_affected).toBe(2);
    expect(await acknowledgeBreachNotice(pool, as(), seen[0]!.id)).toBe(true);
    expect((await breachConsole(pool, u.staff.id, inc.id)).find((d) => d.workspaceId === A.workspaceId)!.acknowledgedAt).not.toBeNull();
  });

  it('keeps new tenant tables isolated by RLS', async () => {
    for (const t of ['dpdp_settings', 'privacy_requests', 'consent_managers', 'dpa_acceptances', 'breach_notices', 'erasure_certificates']) {
      const r = await withWorkspace(pool, sys(B.workspaceId), (db) => db.query(`select count(*)::int as n from ${t} where workspace_id = $1`, [A.workspaceId]));
      expect(r.rows[0].n, t).toBe(0);
    }
    // Platform tables are not readable by the app role directly.
    await expect(withWorkspace(pool, sys(A.workspaceId), (db) => db.query('select * from dpdp_mail_outbox limit 1'))).rejects.toThrow();
  });
});
