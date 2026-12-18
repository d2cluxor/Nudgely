import { can, type WorkspaceRole } from '@nudgely/core';
import { getHealth } from './health';
import { withWorkspace, type Pool } from './with-workspace';

/**
 * Home (doc 09 H1, §7): the setup checklist to M1 "armed" and M2 "first message delivered",
 * then a daily summary with headline numbers, what needs attention and recent changes.
 * "Today" is the India calendar day.
 */
interface Actor {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
}

export type SetupStepKey = 'store' | 'whatsapp' | 'notice' | 'journey' | 'templates' | 'delivered' | 'team';
export interface SetupStep {
  key: SetupStepKey;
  label: string;
  detail: string;
  done: boolean;
  /** Path inside the workspace. */
  href: string;
  optional: boolean;
}
export interface SetupProgress {
  steps: SetupStep[];
  armed: boolean; // M1
  delivered: boolean; // M2
}

export async function getSetupProgress(pool: Pool, actor: Actor): Promise<SetupProgress> {
  return withWorkspace(pool, { workspaceId: actor.workspaceId, userId: actor.userId, actorType: 'user' }, async (db) => {
    const r = await db.query<{
      store: boolean; whatsapp: boolean; notice: boolean; journey: boolean; templates: boolean; delivered: boolean; team: boolean;
    }>(
      `select
         exists (select 1 from stores where status = 'active') as store,
         exists (select 1 from channel_accounts where channel = 'whatsapp' and status = 'active') as whatsapp,
         exists (select 1 from consent_notices where channel = 'whatsapp' and published_at is not null and retired_at is null) as notice,
         exists (select 1 from journeys where status = 'active') as journey,
         exists (select 1 from templates where channel = 'whatsapp' and status in ('submitted', 'approved')) as templates,
         exists (select 1 from messages where delivered_at is not null or read_at is not null) as delivered,
         (select count(*) from workspace_members) > 1
           or exists (select 1 from invitations where accepted_at is null and revoked_at is null and expires_at > now()) as team`,
    );
    const s = r.rows[0]!;
    const steps: SetupStep[] = [
      { key: 'store', label: 'Connect your Shopify store', detail: 'Orders and checkouts start your journeys.', done: s.store, href: '/settings/store', optional: false },
      { key: 'whatsapp', label: 'Connect your WhatsApp number', detail: 'The number your customers get messages from.', done: s.whatsapp, href: '/settings/channels', optional: false },
      {
        key: 'notice',
        label: 'Publish your WhatsApp consent notice',
        detail: 'The words customers agree to, kept as proof of consent.',
        done: s.notice,
        href: '/settings/compliance',
        optional: false,
      },
      { key: 'journey', label: 'Turn on your first journey', detail: 'Abandoned cart recovery or COD confirmation is a good start.', done: s.journey, href: '/journeys/new', optional: false },
      { key: 'templates', label: 'Submit its templates to Meta', detail: 'Meta reviews each WhatsApp template before it can be sent.', done: s.templates, href: '/templates', optional: false },
      {
        key: 'delivered',
        label: 'First message delivered',
        detail: 'Happens on its own once a template is approved and a shopper triggers the journey.',
        done: s.delivered,
        href: '/analytics?view=delivery',
        optional: false,
      },
      { key: 'team', label: 'Invite your team', detail: 'Marketers, support and developers each get their own role.', done: s.team, href: '/settings/team', optional: true },
    ];
    const armed = s.store && s.whatsapp && s.notice && s.journey && s.templates;
    return { steps, armed, delivered: s.delivered };
  });
}

export interface HomeTile {
  key: 'revenue' | 'sent' | 'recovery' | 'journeys';
  label: string;
  value: string;
  detail: string;
  href: string;
}
export interface AttentionItem {
  key: string;
  severity: 'danger' | 'warning' | 'info';
  title: string;
  detail: string | null;
  href: string | null;
}
export interface HomeSummary {
  tiles: HomeTile[];
  attention: AttentionItem[];
}

const inr = (v: string | number) => `₹${Math.round(Number(v)).toLocaleString('en-IN')}`;
const num = (v: number) => v.toLocaleString('en-IN');

export async function getHomeSummary(pool: Pool, actor: Actor): Promise<HomeSummary> {
  const analytics = can(actor.role, 'analytics.read');
  const health = await getHealth(pool, actor);
  return withWorkspace(pool, { workspaceId: actor.workspaceId, userId: actor.userId, actorType: 'user' }, async (db) => {
    const r = await db.query<{
      revenue: string; orders: number; sent: number; delivered: number; abandoned: number; recovered: number; journeys: number;
      erasures: number; erasures_overdue: number; cod_waiting: number; rejected: number; paused: number;
    }>(
      `with day as (select (date_trunc('day', now() at time zone 'Asia/Kolkata') at time zone 'Asia/Kolkata') as start)
       select
         (select coalesce(sum(revenue), 0)::text from conversions, day where converted_at >= day.start) as revenue,
         (select count(*)::int from conversions, day where converted_at >= day.start) as orders,
         (select count(*)::int from messages, day where sent_at >= day.start and status in ('sent', 'delivered', 'read')) as sent,
         (select count(*)::int from messages, day where sent_at >= day.start and (delivered_at is not null or read_at is not null)) as delivered,
         (select count(*)::int from checkouts where abandoned_at > now() - interval '7 days') as abandoned,
         (select count(*)::int from checkouts where abandoned_at > now() - interval '7 days' and status = 'recovered') as recovered,
         (select count(*)::int from journeys where status = 'active') as journeys,
         (select count(*)::int from erasure_requests where status in ('received', 'verifying')) as erasures,
         (select count(*)::int from erasure_requests where status in ('received', 'verifying', 'approved', 'in_progress') and due_at < now()) as erasures_overdue,
         (select count(*)::int from orders where cod_status = 'pending_confirmation' and cancelled_at is null and not is_test) as cod_waiting,
         (select count(*)::int from templates where status = 'rejected') as rejected,
         (select count(*)::int from campaigns where status = 'paused') as paused`,
    );
    const h = r.rows[0]!;
    const tiles: HomeTile[] = [];
    if (analytics)
      tiles.push({
        key: 'revenue',
        label: 'Revenue from messages today',
        value: inr(h.revenue),
        detail: h.orders === 1 ? '1 order credited' : `${num(h.orders)} orders credited`,
        href: '/analytics',
      });
    tiles.push({
      key: 'sent',
      label: 'Messages sent today',
      value: num(h.sent),
      detail: h.sent ? `${Math.round((h.delivered / h.sent) * 100)}% delivered so far` : 'None yet today',
      href: '/analytics?view=delivery',
    });
    tiles.push({
      key: 'recovery',
      label: 'Carts recovered, last 7 days',
      value: h.abandoned ? `${Math.round((h.recovered / h.abandoned) * 100)}%` : '—',
      detail: h.abandoned ? `${num(h.recovered)} of ${num(h.abandoned)} abandoned checkouts` : 'No abandoned checkouts yet',
      href: '/journeys',
    });
    tiles.push({
      key: 'journeys',
      label: 'Active journeys',
      value: num(h.journeys),
      detail: h.journeys ? 'Running for new triggers' : 'Turn one on to start sending',
      href: '/journeys',
    });

    const attention: AttentionItem[] = health.map((i) => ({ key: i.key, severity: i.severity, title: i.title, detail: i.detail, href: i.canFix ? i.href : null }));
    if (h.erasures && can(actor.role, 'erasure.execute'))
      attention.push({
        key: 'erasures',
        severity: h.erasures_overdue ? 'danger' : 'warning',
        title: h.erasures === 1 ? 'An erasure request needs approval' : `${num(h.erasures)} erasure requests need approval`,
        detail: h.erasures_overdue ? `${num(h.erasures_overdue)} past the due date.` : 'Each must be done within 7 days.',
        href: '/settings/compliance#erasure-title',
      });
    if (h.cod_waiting && can(actor.role, 'cod.read'))
      attention.push({
        key: 'cod',
        severity: 'info',
        title: h.cod_waiting === 1 ? 'A COD order is waiting for confirmation' : `${num(h.cod_waiting)} COD orders waiting for confirmation`,
        detail: 'Unconfirmed orders are more likely to be refused at the door.',
        href: '/cod',
      });
    if (h.rejected && can(actor.role, 'templates.read'))
      attention.push({
        key: 'templates_rejected',
        severity: 'warning',
        title: h.rejected === 1 ? 'Meta rejected a template' : `Meta rejected ${num(h.rejected)} templates`,
        detail: 'See the reason, edit and submit again.',
        href: '/templates',
      });
    if (h.paused && can(actor.role, 'campaigns.read'))
      attention.push({
        key: 'campaigns_paused',
        severity: 'warning',
        title: h.paused === 1 ? 'A campaign is paused' : `${num(h.paused)} campaigns are paused`,
        detail: 'Paused campaigns send nothing until resumed.',
        href: '/campaigns',
      });
    const order = { danger: 0, warning: 1, info: 2 } as const;
    attention.sort((a, b) => order[a.severity] - order[b.severity]);
    return { tiles, attention };
  });
}
