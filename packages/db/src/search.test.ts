import { randomBytes, randomUUID } from 'node:crypto';
import { LocalKeyProvider } from '@nudgely/crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { IdentityHasher, createPool, createWorkspace, searchWorkspace, upsertContact, type Membership } from './index';

const url = process.env.DATABASE_URL_TEST;

describe.skipIf(!url)('command palette search against Postgres', () => {
  const pool = createPool(url ?? '');
  const hasher = new IdentityHasher(new LocalKeyProvider(randomBytes(32).toString('base64')));
  const run = randomUUID().slice(0, 8);
  const owner = { id: randomUUID(), email: `sr-owner-${run}@example.test` };
  let ws: Membership;
  let other: Membership;
  const as = (role: Membership['role'] = 'owner', w = () => ws) => ({ workspaceId: w().workspaceId, userId: owner.id, role });
  const sql = (q: string, p: unknown[] = []) => pool.query(q, [ws.workspaceId, ...p]);

  beforeAll(async () => {
    await pool.query('insert into users (id, email) values ($1, $2)', [owner.id, owner.email]);
    ws = await createWorkspace(pool, owner.id, { name: 'Search Co', slug: `sr-${run}` });
    other = await createWorkspace(pool, owner.id, { name: 'Other Co', slug: `sr2-${run}` });
    await upsertContact(pool, hasher, as(), { firstName: 'Diwali', lastName: 'Kumar', phone: '9876543210', email: 'dk@example.com', source: 'manual' });
    await upsertContact(pool, hasher, as('owner', () => other), { firstName: 'Diwali', lastName: 'Elsewhere', phone: '9876500000', source: 'manual' });
    await sql(`insert into campaigns (workspace_id, name, channel) values ($1, 'Diwali sale 50%', 'whatsapp')`);
    await sql(`insert into segments (workspace_id, name, kind, definition) values ($1, 'Diwali buyers', 'dynamic', '{}'), ($1, 'Diwali old', 'dynamic', '{}')`);
    await sql(`update segments set archived_at = now() where workspace_id = $1 and name = 'Diwali old'`);
  });
  afterAll(() => pool.end());

  it('finds contacts and records by name, in this workspace only', async () => {
    const hits = await searchWorkspace(pool, as(), '  diwali ');
    expect(hits.map((h) => [h.kind, h.title])).toEqual([
      ['contact', 'Diwali Kumar'],
      ['campaign', 'Diwali sale 50%'],
      ['segment', 'Diwali buyers'],
    ]);
    expect(hits[0]).toMatchObject({ detail: '+919876543210 · dk@example.com', href: `/audience/${hits[0]!.id}` });
    expect(hits[1]).toMatchObject({ detail: 'draft', href: `/campaigns/${hits[1]!.id}` });
  });

  it('matches phones the Audience way and masks them for roles without PII', async () => {
    expect((await searchWorkspace(pool, as(), '98765 43210')).map((h) => h.title)).toEqual(['Diwali Kumar']);
    const [masked] = await searchWorkspace(pool, as('analyst'), 'Kumar');
    expect(masked!.detail).not.toContain('9876543210');
    expect(masked!.detail).not.toContain('dk@example.com');
  });

  it('treats % and _ literally, needs two characters, and hides groups the role cannot read', async () => {
    expect((await searchWorkspace(pool, as(), '50%')).map((h) => h.kind)).toEqual(['campaign']);
    expect(await searchWorkspace(pool, as(), '%%')).toEqual([]);
    expect(await searchWorkspace(pool, as(), 'd')).toEqual([]);
    // Developers see contacts masked; support cannot read campaigns.
    const dev = await searchWorkspace(pool, as('developer'), 'diwali');
    expect(dev.map((h) => h.kind)).toEqual(['contact', 'campaign', 'segment']);
    const support = await searchWorkspace(pool, as('support'), 'diwali');
    expect(support.map((h) => h.kind)).toEqual(['contact', 'segment']); // no campaigns.read
  });
});
