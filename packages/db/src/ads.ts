import { AD_ATTRIBUTION_DAYS, adConversionEvent, assertCan, type WorkspaceRole } from '@nudgely/core';
import { ProviderError, type AdReferral, type AdapterContext } from '@nudgely/core/ports';
import { prepareContact, upsertPrepared, type PreparedContact } from './contacts';
import type { CredentialVault } from './credentials';
import type { IdentityHasher } from './identity-hasher';
import { metaAccountContext } from './marketing-messages';
import { sendAccount } from './whatsapp';
import { withRole, withWorkspace, type Pool, type Queryable } from './with-workspace';

/**
 * Click-to-WhatsApp ads (BUILD-PLAN B2). A chat that starts from a Meta ad is kept as an ad
 * click on the contact. Orders and WhatsApp opt-ins within 7 days of the click count for that ad
 * (the Ads report), and, when a number has it switched on, go to Meta's Conversions API for
 * business messaging as Purchase and LeadSubmitted events with the click id.
 */
interface Actor {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
}

export class AdsError extends Error {
  constructor(
    public readonly code: 'not_found' | 'invalid',
    message: string,
  ) {
    super(message);
    this.name = 'AdsError';
  }
}

export const AD_CONTACT_TAG = 'whatsapp-ad';
const MAX_ATTEMPTS = 5;
const isUuid = (v: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
const userCtx = (a: Actor) => ({ workspaceId: a.workspaceId, userId: a.userId, actorType: 'user' as const });
const sys = (workspaceId: string) => ({ workspaceId, actorType: 'system' as const });

/** Hash the sender's phone before the inbound transaction, so a new customer from an ad gets a contact. */
export async function prepareAdContact(
  hasher: IdentityHasher | undefined,
  workspaceId: string,
  msg: { from: string | null; profileName?: string | null; referral?: AdReferral | null },
): Promise<Extract<PreparedContact, { ok: true }> | null> {
  if (!hasher || !msg.from || !msg.referral) return null;
  const p = await prepareContact(hasher, workspaceId, {
    phone: msg.from,
    firstName: msg.profileName?.split(/\s+/)[0] ?? null,
    lastName: msg.profileName?.split(/\s+/).slice(1).join(' ') || null,
    source: 'whatsapp_ad',
  });
  return p.ok ? p : null;
}

/**
 * Inside the inbound transaction: create the contact if new (no consent: writing to a business
 * from an ad is not a marketing opt-in), tag them, and keep the ad click.
 */
export async function recordAdClick(
  db: Queryable,
  workspaceId: string,
  m: {
    contactId: string | null;
    prepared: Extract<PreparedContact, { ok: true }> | null;
    channelAccountId: string;
    inboundId: string;
    referral: AdReferral;
    receivedAt: Date;
  },
): Promise<{ contactId: string | null; created: boolean }> {
  let contactId = m.contactId;
  let created = false;
  if (!contactId && m.prepared) {
    const up = await upsertPrepared(db, workspaceId, { ...m.prepared, input: { ...m.prepared.input, tags: [AD_CONTACT_TAG] } });
    contactId = up.contactId;
    created = up.created;
  } else if (contactId) {
    await db.query(
      `update contacts set tags = (select array(select distinct unnest(tags || array[$2::text]))), updated_at = now()
        where id = $1 and not ($2 = any(tags))`,
      [contactId, AD_CONTACT_TAG],
    );
  }
  const r = m.referral;
  await db.query(
    `insert into ad_clicks (workspace_id, contact_id, channel_account_id, inbound_message_id, ad_id, source_type, source_url,
                            headline, body, media_type, media_url, ctwa_clid, clicked_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
     on conflict (workspace_id, inbound_message_id) do nothing`,
    [workspaceId, contactId, m.channelAccountId, m.inboundId, r.adId, r.sourceType, r.sourceUrl ?? null, r.headline ?? null, r.body ?? null,
     r.mediaType ?? null, r.mediaUrl ?? null, r.ctwaClid ?? null, m.receivedAt],
  );
  await db.query(
    `update inbound_messages set contact_id = coalesce(contact_id, $2),
            payload = payload || jsonb_build_object('ad_id', $3::text, 'ad_headline', $4::text, 'ad_new_contact', $5::boolean)
      where id = $1`,
    [m.inboundId, contactId, r.adId, r.headline ?? null, created],
  );
  return { contactId, created };
}

/** Worker: workspaces with recent ad clicks or events to send, on numbers that send them. */
export async function adConversionsDue(pool: Pool, limit = 500): Promise<string[]> {
  return withRole(pool, 'app_user', async (db) =>
    (await db.query<{ workspace_id: string }>(`select workspace_id from app.ad_conversions_due($1)`, [limit])).rows.map((r) => r.workspace_id),
  );
}

/**
 * Queue Purchase events for orders (prepaid, or COD once confirmed) and LeadSubmitted events for
 * WhatsApp marketing opt-ins, each within 7 days after an ad click that has a click id, on
 * numbers that send events. One event per order or opt-in.
 */
async function queueAdConversions(db: Queryable, workspaceId: string): Promise<number> {
  const days = `${AD_ATTRIBUTION_DAYS} days`;
  const purchases = await db.query(
    `insert into ad_conversions (workspace_id, ad_click_id, channel_account_id, event_name, source_type, source_id, value, currency, event_time)
     select $1, c.id, c.channel_account_id, 'Purchase', 'order', o.id, o.total, o.currency, o.placed_at
       from orders o
       join lateral (select c.id, c.channel_account_id from ad_clicks c
                      where c.contact_id = o.contact_id and c.ctwa_clid is not null
                        and c.clicked_at <= o.placed_at and c.clicked_at > o.placed_at - $2::interval
                      order by c.clicked_at desc limit 1) c on true
       join channel_accounts a on a.id = c.channel_account_id and a.ads_conversions_enabled and a.status <> 'disconnected'
      where o.contact_id is not null and o.placed_at > now() - $2::interval and o.cancelled_at is null
        and o.cod_status in ('not_applicable', 'confirmed', 'converted_to_prepaid')
     on conflict (workspace_id, event_name, source_id) do nothing`,
    [workspaceId, days],
  );
  const leads = await db.query(
    `insert into ad_conversions (workspace_id, ad_click_id, channel_account_id, event_name, source_type, source_id, event_time)
     select $1, c.id, c.channel_account_id, 'LeadSubmitted', 'consent', e.id, e.occurred_at
       from consent_events e
       join lateral (select c.id, c.channel_account_id from ad_clicks c
                      where c.contact_id = e.contact_id and c.ctwa_clid is not null
                        and c.clicked_at <= e.occurred_at and c.clicked_at > e.occurred_at - $2::interval
                      order by c.clicked_at desc limit 1) c on true
       join channel_accounts a on a.id = c.channel_account_id and a.ads_conversions_enabled and a.status <> 'disconnected'
      where e.channel = 'whatsapp' and e.purpose = 'marketing' and e.action = 'grant' and e.occurred_at > now() - $2::interval
     on conflict (workspace_id, event_name, source_id) do nothing`,
    [workspaceId, days],
  );
  return (purchases.rowCount ?? 0) + (leads.rowCount ?? 0);
}

export interface AdConversionsMeta {
  adsDataset(ctx: AdapterContext): Promise<string>;
  sendAdConversions(ctx: AdapterContext, datasetId: string, events: Array<Record<string, unknown>>): Promise<number>;
}

function metaError(err: unknown): string {
  if (err instanceof ProviderError) {
    if (err.kind === 'auth_expired' || err.providerCode === '10' || err.providerCode === '200')
      return 'Meta refused: the connection needs the whatsapp_business_manage_events permission. Reconnect the number with Connect with Facebook.';
    return `Meta error ${err.providerCode ?? err.kind}`;
  }
  return 'Could not reach Meta';
}

/** Queue new events, then send what is pending (worker task `ad-conversions`). */
export async function runAdConversions(
  pool: Pool,
  vault: CredentialVault,
  workspaceId: string,
  meta: AdConversionsMeta,
): Promise<{ queued: number; sent: number; failed: number; skipped: number }> {
  const queued = await withWorkspace(pool, sys(workspaceId), (db) => queueAdConversions(db, workspaceId));
  const out = { queued, sent: 0, failed: 0, skipped: 0 };
  const accounts = await withWorkspace(pool, sys(workspaceId), async (db) => {
    // Meta takes events up to 7 days old; older ones are not sent.
    const old = await db.query(
      `update ad_conversions set status = 'skipped', last_error = 'Older than 7 days' where status = 'pending' and event_time < now() - interval '7 days'`,
    );
    out.skipped += old.rowCount ?? 0;
    return (
      await db.query<{ id: string; ads_dataset_id: string | null }>(
        `select distinct a.id, a.ads_dataset_id from ad_conversions v join channel_accounts a on a.id = v.channel_account_id
          where v.status = 'pending' and a.ads_conversions_enabled and a.status <> 'disconnected' and a.provider = 'meta_cloud'`,
      )
    ).rows;
  });
  for (const acc of accounts) {
    const a = await sendAccount(pool, vault, workspaceId, acc.id);
    if (!a?.token || !a.wabaId) continue;
    const ctx = metaAccountContext(workspaceId, a);
    const batch = await withWorkspace(pool, sys(workspaceId), async (db) =>
      (
        await db.query<{ id: string; event_name: 'Purchase' | 'LeadSubmitted'; event_time: Date; value: string | null; currency: string | null; ctwa_clid: string }>(
          `select v.id, v.event_name, v.event_time, v.value, v.currency, c.ctwa_clid
             from ad_conversions v join ad_clicks c on c.id = v.ad_click_id
            where v.channel_account_id = $1 and v.status = 'pending' and c.ctwa_clid is not null
            order by v.created_at limit 500`,
          [acc.id],
        )
      ).rows,
    );
    if (!batch.length) continue;
    try {
      const dataset = acc.ads_dataset_id ?? (await meta.adsDataset(ctx));
      const events = batch.map((e) =>
        adConversionEvent({
          eventName: e.event_name,
          eventTime: e.event_time,
          wabaId: a.wabaId!,
          ctwaClid: e.ctwa_clid,
          value: e.value === null ? null : Number(e.value),
          currency: e.currency,
        }),
      );
      await meta.sendAdConversions(ctx, dataset, events);
      await withWorkspace(pool, sys(workspaceId), async (db) => {
        await db.query(`update ad_conversions set status = 'sent', sent_at = now(), attempts = attempts + 1, last_error = null where id = any($1::uuid[])`, [
          batch.map((e) => e.id),
        ]);
        await db.query(`update channel_accounts set ads_dataset_id = $2, ads_last_error = null, updated_at = now() where id = $1`, [acc.id, dataset]);
      });
      out.sent += batch.length;
    } catch (err) {
      const msg = metaError(err).slice(0, 300);
      const r = await withWorkspace(pool, sys(workspaceId), async (db) => {
        await db.query(`update channel_accounts set ads_last_error = $2, updated_at = now() where id = $1`, [acc.id, msg]);
        return db.query<{ status: string }>(
          `update ad_conversions set attempts = attempts + 1, last_error = $2,
                  status = case when attempts + 1 >= $3 then 'failed' else 'pending' end
            where id = any($1::uuid[]) returning status`,
          [batch.map((e) => e.id), msg, MAX_ATTEMPTS],
        );
      });
      out.failed += r.rows.filter((x) => x.status === 'failed').length;
    }
  }
  return out;
}

/** Owner/admin: send this number's ad purchases and opt-ins to Meta, or stop. */
export async function setAdConversions(pool: Pool, actor: Actor, accountId: string, enabled: boolean): Promise<void> {
  assertCan(actor.role, 'channels.manage');
  if (!isUuid(accountId)) throw new AdsError('not_found', 'Number not found.');
  await withWorkspace(pool, userCtx(actor), async (db) => {
    const r = await db.query(
      `update channel_accounts set ads_conversions_enabled = $2, ads_last_error = case when $2 then ads_last_error else null end, updated_at = now()
        where id = $1 and provider = 'meta_cloud' and status <> 'disconnected' and ads_conversions_enabled is distinct from $2`,
      [accountId, enabled],
    );
    if (!r.rowCount) {
      const exists = await db.query(`select 1 from channel_accounts where id = $1 and provider = 'meta_cloud' and status <> 'disconnected'`, [accountId]);
      if (!exists.rowCount) throw new AdsError('not_found', 'Number not found.');
      return;
    }
    await db.query(
      `insert into audit_logs (workspace_id, actor_type, actor_id, actor_label, action, target_type, target_id, after)
       values ($1, 'user', $2, (select email::text from users where id = $2), $3, 'channel_accounts', $4, '{}')`,
      [actor.workspaceId, actor.userId, enabled ? 'channel.ad_conversions_on' : 'channel.ad_conversions_off', accountId],
    );
  });
}

export interface AdRow {
  adId: string;
  headline: string | null;
  sourceUrl: string | null;
  mediaUrl: string | null;
  chats: number;
  newContacts: number;
  optIns: number;
  orders: number;
  revenue: number;
  currency: string;
  eventsSent: number;
  lastClickAt: Date;
}

export interface AdsReport {
  days: number;
  totals: { chats: number; newContacts: number; optIns: number; orders: number; revenue: number; eventsSent: number; eventsPending: number; eventsFailed: number };
  ads: AdRow[];
  numbers: Array<{ id: string; name: string; enabled: boolean; lastError: string | null; datasetId: string | null }>;
}

/**
 * Ads report: chats started from each ad in the last `days`, and the orders and opt-ins within
 * 7 days after each click (counted once, for the latest click before them).
 */
export async function adsReport(pool: Pool, actor: Actor, opts: { days?: number } = {}): Promise<AdsReport> {
  assertCan(actor.role, 'analytics.read');
  const days = Math.min(Math.max(Math.trunc(opts.days ?? 30), 1), 365);
  return withWorkspace(pool, userCtx(actor), async (db) => {
    const ads = await db.query<{
      ad_id: string; headline: string | null; source_url: string | null; media_url: string | null; chats: number; new_contacts: number;
      opt_ins: number; orders: number; revenue: string; currency: string | null; events_sent: number; last_click_at: Date;
    }>(
      `with clicks as (
         select * from ad_clicks where clicked_at > now() - make_interval(days => $1)
       ), attributed_orders as (
         select distinct on (o.id) o.id, o.total, o.currency, c.ad_id
           from orders o join ad_clicks c on c.contact_id = o.contact_id
            and c.clicked_at <= o.placed_at and c.clicked_at > o.placed_at - make_interval(days => $2)
          where o.cancelled_at is null and o.placed_at > now() - make_interval(days => $1 + $2)
            and c.clicked_at > now() - make_interval(days => $1)
          order by o.id, c.clicked_at desc
       ), attributed_optins as (
         select distinct on (e.id) e.id, c.ad_id
           from consent_events e join ad_clicks c on c.contact_id = e.contact_id
            and c.clicked_at <= e.occurred_at and c.clicked_at > e.occurred_at - make_interval(days => $2)
          where e.channel = 'whatsapp' and e.purpose = 'marketing' and e.action = 'grant'
            and c.clicked_at > now() - make_interval(days => $1)
          order by e.id, c.clicked_at desc
       )
       select k.ad_id,
              (array_agg(k.headline order by k.clicked_at desc) filter (where k.headline is not null))[1] as headline,
              (array_agg(k.source_url order by k.clicked_at desc) filter (where k.source_url is not null))[1] as source_url,
              (array_agg(k.media_url order by k.clicked_at desc) filter (where k.media_url is not null))[1] as media_url,
              count(*)::int as chats,
              count(*) filter (where (i.payload->>'ad_new_contact')::boolean)::int as new_contacts,
              (select count(*)::int from attributed_optins x where x.ad_id = k.ad_id) as opt_ins,
              (select count(*)::int from attributed_orders x where x.ad_id = k.ad_id) as orders,
              (select coalesce(sum(x.total), 0) from attributed_orders x where x.ad_id = k.ad_id) as revenue,
              (select min(x.currency) from attributed_orders x where x.ad_id = k.ad_id) as currency,
              (select count(*)::int from ad_conversions v join ad_clicks c2 on c2.id = v.ad_click_id where c2.ad_id = k.ad_id and v.status = 'sent'
                  and c2.clicked_at > now() - make_interval(days => $1)) as events_sent,
              max(k.clicked_at) as last_click_at
         from clicks k left join inbound_messages i on i.id = k.inbound_message_id
        group by k.ad_id
        order by revenue desc, chats desc
        limit 200`,
      [days, AD_ATTRIBUTION_DAYS],
    );
    const ev = await db.query<{ status: string; n: number }>(
      `select v.status, count(*)::int as n from ad_conversions v join ad_clicks c on c.id = v.ad_click_id
        where c.clicked_at > now() - make_interval(days => $1) group by v.status`,
      [days],
    );
    const nums = await db.query<{ id: string; name: string; enabled: boolean; last_error: string | null; dataset: string | null }>(
      `select id, display_name as name, ads_conversions_enabled as enabled,
              ads_last_error as last_error, ads_dataset_id as dataset
         from channel_accounts where channel = 'whatsapp' and provider = 'meta_cloud' and status <> 'disconnected' order by created_at`,
    );
    const rows: AdRow[] = ads.rows.map((r) => ({
      adId: r.ad_id,
      headline: r.headline,
      sourceUrl: r.source_url,
      mediaUrl: r.media_url,
      chats: r.chats,
      newContacts: r.new_contacts,
      optIns: r.opt_ins,
      orders: r.orders,
      revenue: Number(r.revenue),
      currency: r.currency ?? 'INR',
      eventsSent: r.events_sent,
      lastClickAt: r.last_click_at,
    }));
    const count = (s: string) => ev.rows.find((x) => x.status === s)?.n ?? 0;
    const sum = (k: 'chats' | 'newContacts' | 'optIns' | 'orders' | 'revenue') => rows.reduce((t, r) => t + r[k], 0);
    return {
      days,
      totals: {
        chats: sum('chats'),
        newContacts: sum('newContacts'),
        optIns: sum('optIns'),
        orders: sum('orders'),
        revenue: Math.round(sum('revenue') * 100) / 100,
        eventsSent: count('sent'),
        eventsPending: count('pending'),
        eventsFailed: count('failed'),
      },
      ads: rows,
      numbers: nums.rows.map((n) => ({ id: n.id, name: n.name, enabled: n.enabled, lastError: n.last_error, datasetId: n.dataset })),
    };
  });
}

/** The latest ad a contact came from (inbox and contact page). */
export async function latestAdForContact(
  pool: Pool,
  actor: Actor,
  contactId: string,
): Promise<{ adId: string; headline: string | null; sourceUrl: string | null; clickedAt: Date } | null> {
  assertCan(actor.role, 'contacts.read');
  if (!isUuid(contactId)) return null;
  return withWorkspace(pool, userCtx(actor), async (db) => {
    const r = await db.query<{ ad_id: string; headline: string | null; source_url: string | null; clicked_at: Date }>(
      `select ad_id, headline, source_url, clicked_at from ad_clicks where contact_id = $1 order by clicked_at desc limit 1`,
      [contactId],
    );
    const x = r.rows[0];
    return x ? { adId: x.ad_id, headline: x.headline, sourceUrl: x.source_url, clickedAt: x.clicked_at } : null;
  });
}
