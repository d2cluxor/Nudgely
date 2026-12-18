import { randomBytes, randomUUID } from 'node:crypto';
import { LocalKeyProvider } from '@nudgely/crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CredentialVault, addSandboxWhatsApp, createPool, createWebhookEndpoint, createWorkspace, getHealth, type Membership } from './index';

const url = process.env.DATABASE_URL_TEST;

describe.skipIf(!url)('health pill against Postgres', () => {
  const pool = createPool(url ?? '');
  const vault = new CredentialVault(new LocalKeyProvider(randomBytes(32).toString('base64')));
  const run = randomUUID().slice(0, 8);
  const owner = { id: randomUUID(), email: `hp-owner-${run}@example.test` };
  let ws: Membership;
  const as = (role: Membership['role'] = 'owner') => ({ workspaceId: ws.workspaceId, userId: owner.id, role });
  const keys = async (role: Membership['role'] = 'owner') => (await getHealth(pool, as(role))).map((i) => `${i.severity}:${i.key}`);
  const sql = (q: string, p: unknown[] = []) => pool.query(q, [ws.workspaceId, ...p]);

  beforeAll(async () => {
    await pool.query('insert into users (id, email) values ($1, $2)', [owner.id, owner.email]);
    ws = await createWorkspace(pool, owner.id, { name: 'Health Co', slug: `hp-${run}` });
  });
  afterAll(() => pool.end());

  it('starts with only the missing WhatsApp number', async () => {
    expect(await keys()).toEqual(['warning:whatsapp_missing']);
    const [i] = await getHealth(pool, as('analyst'));
    expect(i).toMatchObject({ href: '/settings/channels', canFix: false });
  });

  it('finds what can stop sending, most serious first, and clears when fixed', async () => {
    const wa = (await addSandboxWhatsApp(pool, as())).id;
    expect(await keys()).toEqual([]);

    await sql(`update channel_accounts set quality_rating = 'YELLOW' where workspace_id = $1 and id = $2`, [wa]);
    expect(await keys()).toEqual(['warning:whatsapp_quality_yellow']);
    await sql(`update channel_accounts set quality_rating = 'RED' where workspace_id = $1 and id = $2`, [wa]);
    expect(await keys()).toEqual(['danger:whatsapp_quality_red']);
    await sql(`update channel_accounts set quality_rating = 'GREEN', status = 'restricted' where workspace_id = $1 and id = $2`, [wa]);
    expect(await keys()).toEqual(['danger:whatsapp_broken']);
    await sql(`update channel_accounts set status = 'active' where workspace_id = $1 and id = $2`, [wa]);

    // A template submitted just now is fine; one waiting over a day is not.
    await sql(`insert into templates (workspace_id, channel_account_id, channel, name, language, category, status) values ($1, $3, 'whatsapp', $2, 'en', 'marketing', 'submitted')`, [`t_${run}`, wa]);
    expect(await keys()).toEqual([]);
    await sql(
      `insert into template_versions (workspace_id, template_id, version, status, submitted_at)
       select $1, id, 1, 'submitted', now() - interval '1 hour' from templates where workspace_id = $1`,
    );
    expect(await keys()).toEqual([]);
    await sql(`update template_versions set submitted_at = now() - interval '25 hours' where workspace_id = $1`);
    const t = (await getHealth(pool, as())).find((i) => i.key === 'templates_waiting')!;
    expect(t).toMatchObject({ title: 'A template is waiting for approval', canFix: true });
    expect((await getHealth(pool, as('analyst'))).find((i) => i.key === 'templates_waiting')!.canFix).toBe(false);
    await sql(`update templates set status = 'approved' where workspace_id = $1`);

    // Store uninstalled; a reinstall (a second, active store) clears it.
    await sql(`insert into stores (workspace_id, platform, external_shop_id, shop_domain, status) values ($1, 'shopify', $2, $3, 'uninstalled')`, [`s-${run}`, `${run}.myshopify.com`]);
    expect(await keys()).toEqual(['danger:store_uninstalled']);
    await sql(`insert into stores (workspace_id, platform, external_shop_id, shop_domain, status) values ($1, 'shopify', $2, $3, 'active')`, [`s2-${run}`, `${run}-2.myshopify.com`]);
    expect(await keys()).toEqual([]);

    // Webhooks: paused by failures or turned off by the receiver count; a manual pause or a removal does not.
    const ep = async (status: string, reason: string | null = null) => {
      const { id } = await createWebhookEndpoint(pool, vault, as(), { url: `https://hooks.example.com/${randomUUID()}`, eventTypes: ['consent.granted'] });
      await sql(`update webhook_endpoints set status = $2, paused_reason = $3 where workspace_id = $1 and id = $4`, [status, reason, id]);
    };
    await ep('paused_manual', 'Paused by a team member');
    await ep('disabled', 'Removed');
    expect(await keys()).toEqual([]);
    await ep('paused_auto', '20 failures');
    await ep('disabled', 'The receiver answered 410 Gone');
    const w = (await getHealth(pool, as('developer'))).find((i) => i.key === 'webhooks_failing')!;
    expect(w).toMatchObject({ title: '2 webhook endpoints stopped', canFix: true });

    await sql(`update workspaces set status = 'past_due' where id = $1`);
    expect(await keys()).toEqual(['danger:webhooks_failing', 'warning:workspace_past_due']);
    await sql(`update workspaces set status = 'suspended' where id = $1`);
    expect((await keys())[0]).toBe('danger:workspace_suspended');
  });
});
