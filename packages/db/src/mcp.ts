import {
  MCP_RATE_LIMIT,
  maskEmailAddress,
  maskName,
  maskPhoneE164,
  normalizeEmail,
  normalizePhone,
  notFound,
  redactContactDetails,
} from '@nudgely/core';
import { apiCtx, requireScope, type ApiPrincipal } from './api-keys';
import { hitRateLimit, type RateLimitResult } from './rate-limit';
import { withWorkspace, type Pool, type Queryable } from './with-workspace';

/**
 * Data for the MCP server (A3) that the REST API does not already offer in the right shape:
 * contact search, a one-contact summary and the recent inbox. Everything else the MCP tools do
 * goes through the API v1 functions with a principal marked via 'mcp' (audit: "via MCP").
 * Every function checks scopes and runs as the key ('api_key') under RLS.
 */
type Json = Record<string, unknown>;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);
const money = (v: string | number | null | undefined) => Number(v ?? 0).toFixed(2);
const read = <T>(pool: Pool, p: ApiPrincipal, rid: string, fn: (db: Queryable) => Promise<T>) => withWorkspace(pool, apiCtx(p, rid), fn);

/** The same key, marked as calling through MCP. */
export function mcpPrincipal(p: ApiPrincipal): ApiPrincipal {
  return { ...p, via: 'mcp' };
}

/** Per-key limit for MCP tool calls (shared Postgres window, so every web process agrees). */
export async function consumeMcpRateLimit(pool: Pool, p: ApiPrincipal): Promise<RateLimitResult> {
  return hitRateLimit(pool, 'mcp', p.apiKeyId, MCP_RATE_LIMIT);
}

/** Personal data is shown in full only to keys that may read contacts. */
const canSeePii = (p: ApiPrincipal) => p.scopes.includes('contacts:read');

interface ContactHit {
  id: string; first_name: string | null; last_name: string | null; phone_e164: string | null; email: string | null; tags: string[];
  total_orders: number; total_spent: string | null; wa_marketing: string | null; wa_transactional: string | null; created_at: Date;
}

function contactOut(c: ContactHit, pii: boolean) {
  const name = [c.first_name, c.last_name].filter(Boolean).join(' ') || null;
  return {
    id: c.id,
    name: pii ? name : maskName(name),
    phone: pii ? c.phone_e164 : maskPhoneE164(c.phone_e164),
    email: pii ? c.email : maskEmailAddress(c.email),
    tags: c.tags ?? [],
    orders: c.total_orders ?? 0,
    spent_inr: money(c.total_spent),
    whatsapp_consent: { marketing: c.wa_marketing ?? 'unknown', order_updates: c.wa_transactional ?? 'unknown' },
    created_at: iso(c.created_at),
  };
}

const HIT_COLS = `c.id, c.first_name, c.last_name, c.phone_e164, c.email::text, c.tags, c.total_orders, c.total_spent::text, c.created_at,
  (select k.status::text from consents k where k.contact_id = c.id and k.channel = 'whatsapp' and k.purpose = 'marketing') as wa_marketing,
  (select k.status::text from consents k where k.contact_id = c.id and k.channel = 'whatsapp' and k.purpose = 'transactional') as wa_transactional`;

/** Contacts by a free-text query (name, phone or email) and/or a tag; newest first. */
export async function mcpFindContacts(pool: Pool, p: ApiPrincipal, rid: string, q: { query?: string | null; tag?: string | null; limit?: number }) {
  requireScope(p, 'contacts:read');
  const limit = Math.min(Math.max(q.limit ?? 10, 1), 25);
  const text = (q.query ?? '').trim().slice(0, 100);
  const phone = text && /\d{6,}/.test(text.replace(/\D/g, '')) ? normalizePhone(text) : null;
  const email = text.includes('@') ? normalizeEmail(text) : null;
  const name = !phone?.ok && !email && text ? text.toLowerCase() : null;
  const tag = q.tag?.trim().slice(0, 60) || null;
  return read(pool, p, rid, async (db) => {
    const r = await db.query<ContactHit>(
      `select ${HIT_COLS} from contacts c
        where c.deleted_at is null and c.pseudonymised_at is null
          and ($1::text is null or c.phone_e164 = $1) and ($2::text is null or c.email = $2::citext)
          and ($3::text is null or lower(coalesce(c.first_name, '') || ' ' || coalesce(c.last_name, '')) like '%' || $3 || '%')
          and ($4::text is null or $4 = any(c.tags))
        order by c.created_at desc, c.id desc limit $5`,
      [phone?.ok ? phone.e164 : null, email, name?.replace(/[%_\\]/g, (m) => `\\${m}`) ?? null, tag, limit + 1],
    );
    return {
      contacts: r.rows.slice(0, limit).map((c) => contactOut(c, true)),
      more: r.rows.length > limit,
      ...(text && !phone?.ok && !email && !name ? { note: 'Search by a name, a full phone number or an email.' } : {}),
    };
  });
}

/** One contact: consent, totals, latest orders and messages (each only with its scope). */
export async function mcpContactSummary(pool: Pool, p: ApiPrincipal, rid: string, id: string) {
  requireScope(p, 'contacts:read');
  if (!UUID.test(id)) throw notFound('Contact');
  return read(pool, p, rid, async (db) => {
    const c = (await db.query<ContactHit>(`select ${HIT_COLS} from contacts c where c.id = $1 and c.deleted_at is null and c.pseudonymised_at is null`, [id])).rows[0];
    if (!c) throw notFound('Contact');
    const out: Json = { contact: contactOut(c, true) };
    if (p.scopes.includes('orders:read')) {
      const o = await db.query<{ id: string; order_number: string | null; total: string | null; payment_method: string | null; cod_status: string | null; placed_at: Date | null; financial_status: string | null }>(
        `select id, order_number, total::text, payment_method::text, cod_status::text, placed_at, financial_status::text from orders
          where contact_id = $1 and not is_test order by placed_at desc nulls last limit 5`,
        [id],
      );
      out.recent_orders = o.rows.map((x) => ({
        id: x.id, number: x.order_number, total_inr: money(x.total), payment: x.payment_method, cod_status: x.cod_status, status: x.financial_status, placed_at: iso(x.placed_at),
      }));
    }
    if (p.scopes.includes('messages:read')) {
      const m = await db.query<{ id: string; created_at: Date; channel: string; status: string; template: string | null; skip_reason: string | null; campaign: string | null }>(
        `select m.id, m.created_at, m.channel::text, m.status::text, coalesce(t.name, m.rendered->>'template_name') as template, m.skip_reason, c.name as campaign
           from messages m left join templates t on t.id = m.template_id left join campaigns c on c.id = m.campaign_id
          where m.contact_id = $1 and m.created_at > now() - interval '180 days' order by m.created_at desc limit 5`,
        [id],
      );
      out.recent_messages = m.rows.map((x) => ({ id: x.id, at: iso(x.created_at), channel: x.channel, status: x.status, template: x.template, skip_reason: x.skip_reason, campaign: x.campaign }));
    }
    return out;
  });
}

/**
 * The latest WhatsApp chats (like the inbox list). Needs messages:read. Without contacts:read,
 * names and numbers are masked, typed customer text is hidden and contact details in any text
 * are removed.
 */
export async function mcpInboxRecent(pool: Pool, p: ApiPrincipal, rid: string, q: { limit?: number; waitingOnly?: boolean }) {
  requireScope(p, 'messages:read');
  const pii = canSeePii(p);
  const limit = Math.min(Math.max(q.limit ?? 10, 1), 25);
  return read(pool, p, rid, async (db) => {
    const r = await db.query<{
      contact_id: string; first_name: string | null; last_name: string | null; phone_e164: string | null;
      in_at: Date | null; in_body: string | null; in_intent: string | null; out_at: Date | null; out_text: string | null;
      unread: number; handed_over: boolean; handoff_reason: string | null; closed: boolean;
    }>(
      `with li as (
         select distinct on (i.contact_id) i.contact_id, i.received_at, i.body, i.intent::text as intent
           from inbound_messages i join channel_accounts ca on ca.id = i.channel_account_id
          where i.contact_id is not null and ca.channel = 'whatsapp' and i.received_at > now() - interval '30 days'
          order by i.contact_id, i.received_at desc),
       lo as (
         select distinct on (m.contact_id) m.contact_id, coalesce(m.sent_at, m.created_at) as at, coalesce(m.rendered->>'text', t.name) as text
           from messages m left join templates t on t.id = m.template_id
          where m.contact_id in (select contact_id from li) and m.channel = 'whatsapp' and m.created_at > now() - interval '30 days'
          order by m.contact_id, m.created_at desc)
       select c.id as contact_id, c.first_name, c.last_name, c.phone_e164, li.received_at as in_at, li.body as in_body, li.intent as in_intent,
              lo.at as out_at, lo.text as out_text,
              (select count(*) from inbound_messages i where i.contact_id = c.id and i.received_at > coalesce(lo.at, '-infinity'))::int as unread,
              (s.handoff_at is not null and s.paused_until > now()) as handed_over, s.handoff_reason,
              (cs.closed_at is not null and cs.closed_at >= li.received_at) as closed
         from li join contacts c on c.id = li.contact_id and c.deleted_at is null
         left join lo on lo.contact_id = c.id
         left join ai_chat_state s on s.contact_id = c.id
         left join conversation_states cs on cs.contact_id = c.id
        where (not $2 or (li.received_at > coalesce(lo.at, '-infinity') and not coalesce(cs.closed_at >= li.received_at, false)))
        order by greatest(li.received_at, coalesce(lo.at, '-infinity')) desc
        limit $1`,
      [limit, q.waitingOnly === true],
    );
    const clean = (t: string | null) => (t === null ? null : pii ? t.slice(0, 500) : redactContactDetails(t).slice(0, 500));
    return {
      pii_masked: !pii,
      conversations: r.rows.map((x) => {
        const name = [x.first_name, x.last_name].filter(Boolean).join(' ') || null;
        const fromUs = (x.out_at?.getTime() ?? -Infinity) >= (x.in_at?.getTime() ?? -Infinity);
        const typed = x.in_intent === 'free_text' || x.in_intent === 'other';
        const customerText = typed && !pii ? '(message hidden: needs contacts:read)' : clean(x.in_body);
        return {
          contact_id: x.contact_id,
          name: pii ? name : maskName(name),
          phone: pii ? x.phone_e164 : maskPhoneE164(x.phone_e164),
          last_message: { from: fromUs ? 'us' : 'customer', text: fromUs ? clean(x.out_text) : customerText, at: iso(fromUs ? x.out_at : x.in_at) },
          waiting_for_reply: !fromUs && !x.closed,
          unread: x.unread,
          handed_to_agent: x.handed_over,
          handoff_reason: x.handed_over ? clean(x.handoff_reason) : null,
          closed: x.closed,
        };
      }),
    };
  });
}

