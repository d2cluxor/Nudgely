import { randomBytes, randomUUID } from 'node:crypto';
import {
  IdentityHasher,
  createPool,
  createWorkspace,
  upsertContact,
  withWorkspace,
  type Membership,
} from '@nudgely/db';
import { LocalKeyProvider } from '@nudgely/crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ScheduleContext, TaskContext } from '../task';
import { dpdpMailPacing, dpdpMailSend, dpdpSweep } from './dpdp';

const url = process.env.DATABASE_URL_TEST;

describe.skipIf(!url)('dpdp sweep and emails against Postgres', () => {
  const pool = createPool(url ?? '');
  const hasher = new IdentityHasher(new LocalKeyProvider(randomBytes(32).toString('base64')));
  const run = randomUUID().slice(0, 8);
  const owner = { id: randomUUID(), email: `dpj-owner-${run}@example.test` };
  let ws: Membership;
  let contactId = '';
  const mails: { to: string; subject: string; text: string }[] = [];
  const queued: string[] = [];
  let failFor: string | null = null;

  const services = {
    systemMail: async (m: { to: string; subject: string; text: string; html: string }) => {
      if (m.to === failFor) throw new Error('http_500');
      mails.push(m);
    },
  };

  beforeAll(async () => {
    dpdpMailPacing.gapMs = 0;
    await pool.query('insert into users (id, email, email_verified) values ($1, $2, true)', [
      owner.id,
      owner.email,
    ]);
    ws = await createWorkspace(pool, owner.id, { name: `DPJ ${run}`, slug: `dpj-${run}` });
    contactId = (
      await upsertContact(
        pool,
        hasher,
        { workspaceId: ws.workspaceId, userId: owner.id, role: 'owner' },
        {
          firstName: 'Meera',
          phone: '9876511111',
          source: 'manual',
        },
      )
    ).contactId;
  });
  afterAll(() => pool.end());

  it('turns expired marketing consent into a recorded expiry and queues the email batch', async () => {
    await withWorkspace(pool, { workspaceId: ws.workspaceId, actorType: 'system' }, (db) =>
      db.query(
        `insert into consent_events (workspace_id, contact_id, channel, purpose, action, notice_version, source, actor_type, expires_at)
         values ($1, $2, 'whatsapp', 'marketing', 'grant', 'manual', 'api', 'system', now() - interval '1 minute')`,
        [ws.workspaceId, contactId],
      ),
    );
    await dpdpSweep.run({
      pool,
      log: () => {},
      enqueue: (t: { name: string }) => queued.push(t.name),
      slot: new Date('2026-12-30T10:00:00Z'),
    } as unknown as ScheduleContext);
    const k = await pool.query(
      `select status, source from consents where contact_id = $1 and channel = 'whatsapp' and purpose = 'marketing'`,
      [contactId],
    );
    expect(k.rows[0]).toEqual({ status: 'withdrawn', source: 'consent_expired' });
    expect(queued).toContain('dpdp-mail-send');
  });

  it('sends each outbox email once and records failures', async () => {
    const ok = `dpj-ok-${run}@example.test`;
    const bad = `dpj-bad-${run}@example.test`;
    for (const [to, key] of [
      [ok, `dpj-${run}-1`],
      [bad, `dpj-${run}-2`],
    ])
      await pool.query(
        `insert into dpdp_mail_outbox (kind, brand_id, to_email, payload, dedupe_key)
         values ('subprocessor_notice', $1, $2, $3, $4)`,
        [
          ws.workspaceId,
          to,
          JSON.stringify({
            brand: 'DPJ',
            name: 'Vendor',
            change: 'added',
            summary: 'Test',
            effectiveAt: '2027-02-01T00:00:00Z',
          }),
          key,
        ],
      );
    failFor = bad;
    const ctx = {
      pool,
      log: () => {},
      enqueue: () => {},
      attempt: 1,
      services,
    } as unknown as TaskContext;
    for (let i = 0; i < 5; i++) await dpdpMailSend.run({}, ctx);
    expect(mails.filter((m) => m.to === ok)).toHaveLength(1);
    expect(mails.find((m) => m.to === ok)?.subject).toMatch(/sub-processor/i);
    const rows = await pool.query(
      `select to_email, status, reason from dpdp_mail_outbox where dedupe_key like $1 order by dedupe_key`,
      [`dpj-${run}-%`],
    );
    expect(rows.rows).toEqual([
      { to_email: ok, status: 'sent', reason: null },
      { to_email: bad, status: 'failed', reason: 'http_500' },
    ]);
  });
});
