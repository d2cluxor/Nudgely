import { assertCan, can, type WorkspaceRole } from '@nudgely/core';
import { withWorkspace, type Pool } from './with-workspace';

/**
 * Workspace audit log (sprint item S1-4). Rows are written by triggers (db/migrations/010) and
 * are append-only. Owners and admins see everything; developers see developer events only
 * (doc 02 §2.2). Secret columns are already redacted by the trigger.
 */
export interface AuditEntry {
  id: string;
  occurredAt: Date;
  actorType: string;
  actorEmail: string | null;
  action: string;
  targetType: string | null;
  targetId: string | null;
  summary: string;
}

const DEVELOPER_TARGETS = ['api_keys', 'webhook_endpoints', 'webhook_deliveries', 'oauth_grants'];

export async function listAuditLogs(
  pool: Pool,
  actor: { userId: string; workspaceId: string; role: WorkspaceRole },
  opts: { before?: { occurredAt: Date; id: string }; limit?: number } = {},
): Promise<{ entries: AuditEntry[]; next?: { occurredAt: Date; id: string } }> {
  const full = can(actor.role, 'audit.read');
  if (!full) assertCan(actor.role, 'audit.read_developer');
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);

  return withWorkspace(pool, { workspaceId: actor.workspaceId, userId: actor.userId, actorType: 'user' }, async (db) => {
    const r = await db.query<{
      id: string;
      occurred_at: Date;
      actor_type: string;
      actor_email: string | null;
      action: string;
      target_type: string | null;
      target_id: string | null;
      before: Record<string, unknown> | null;
      after: Record<string, unknown> | null;
    }>(
      `select a.id, a.occurred_at, a.actor_type, coalesce(a.actor_label, u.email::text) as actor_email, a.action, a.target_type, a.target_id, a.before, a.after
         from audit_logs a
         left join users u on u.id = a.actor_id
        where ($1::boolean or a.target_type = any($2))
          and ($3::timestamptz is null or (a.occurred_at, a.id) < ($3, $4::uuid))
        order by a.occurred_at desc, a.id desc
        limit $5`,
      [full, DEVELOPER_TARGETS, opts.before?.occurredAt ?? null, opts.before?.id ?? null, limit + 1],
    );
    const rows = r.rows.slice(0, limit);
    const last = rows.at(-1);
    return {
      entries: rows.map((x) => ({
        id: x.id,
        occurredAt: x.occurred_at,
        actorType: x.actor_type,
        actorEmail: x.actor_email,
        action: x.action,
        targetType: x.target_type,
        targetId: x.target_id,
        summary: summarise(x.action, x.before, x.after),
      })),
      next: r.rows.length > limit && last ? { occurredAt: last.occurred_at, id: last.id } : undefined,
    };
  });
}

/**
 * True for a raw row-level trigger entry ("stores: insert") that summarise() has no wording for.
 * Home's short feed skips these; the full audit log still shows them.
 */
export function isRawTableChange(e: Pick<AuditEntry, 'action' | 'summary'>): boolean {
  return /^[a-z_]+\.(insert|update|delete)$/.test(e.action) && e.summary === summarise(e.action, null, null) && !KNOWN_TABLE_ACTIONS.has(e.action);
}

const KNOWN_TABLE_ACTIONS = new Set([
  'workspace_members.insert',
  'workspace_members.update',
  'workspace_members.delete',
  'invitations.insert',
  'invitations.update',
  'subscriptions.insert',
  'provider_credentials.insert',
  'provider_credentials.update',
]);

const istTime = new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Kolkata' });

/** Plain-English one-liners for the common actions; anything else falls back to the action name. */
export function summarise(action: string, before: Record<string, unknown> | null, after: Record<string, unknown> | null): string {
  const b = before ?? {};
  const a = after ?? {};
  switch (action) {
    case 'workspace_members.insert':
      return `Member added as ${a.role}`;
    case 'workspace_members.update':
      return b.role !== a.role ? `Role changed from ${b.role} to ${a.role}` : 'Membership updated';
    case 'workspace_members.delete':
      return `Member removed (was ${b.role})`;
    case 'invitations.insert':
      return `Invited ${a.email} as ${a.role}`;
    case 'invitations.update':
      if (!b.accepted_at && a.accepted_at) return `Invitation for ${a.email} accepted`;
      if (!b.revoked_at && a.revoked_at) return `Invitation for ${a.email} revoked`;
      return `Invitation for ${a.email} updated`;
    case 'consent.manual_change':
      return `Consent ${a.action === 'withdraw' ? 'withdrawn' : 'granted'} by hand: ${a.channel} ${a.purpose}`;
    case 'contacts.import': {
      const ch = Array.isArray(a.channels) && a.channels.length ? `; marketing consent declared for ${a.channels.join(' and ')}` : '';
      return `Imported ${a.file_name}: ${a.created} new, ${a.updated} updated, ${a.skipped} skipped${ch}`;
    }
    case 'segment.created':
      return `Segment “${a.name}” created (${a.kind}, ${a.members} contacts)`;
    case 'segment.updated':
      return `Segment “${a.name}” ${a.previous_name ? `(was “${a.previous_name}”) ` : ''}${a.rules_changed ? `rules changed, now ${a.members} contacts` : 'details edited'}`;
    case 'segment.archived':
      return `Segment “${a.name}” deleted`;
    case 'template.created':
      return `Template ${a.name} (${a.language}) created${a.copied ? ' as a translation' : ''}`;
    case 'template.deleted':
      return `Template ${a.name} (${a.language}) deleted`;
    case 'template.submitted':
      return `Template ${a.name} (${a.language}) submitted to WhatsApp as ${a.category}`;
    case 'channel.sandbox_added':
      return 'Test WhatsApp number added (sends nothing)';
    case 'oauth.app_connected':
      return `Connected ${a.client_name} to Nudgely through MCP`;
    case 'oauth.app_updated':
      return `Changed what ${a.client_name} may do through MCP`;
    case 'oauth.app_revoked': {
      const why: Record<string, string> = { member: 'disconnected', client: 'disconnected by the app', refresh_reuse: 'disconnected: a used sign-in token came back (possible copy)', code_reuse: 'disconnected: a used sign-in code came back (possible copy)' };
      return `${a.client_name ?? 'An app'} ${why[String(a.reason)] ?? 'disconnected'}`;
    }
    case 'campaign.created':
      return `Campaign “${a.name}” created${a.copied_from ? ' as a copy' : ''}`;
    case 'campaign.scheduled': {
      const when = typeof a.scheduled_at === 'string' ? istTime.format(new Date(a.scheduled_at)) : 'now';
      return `Campaign “${a.name}” scheduled for ${when} to about ${a.sendable} people${a.deferred ? ' (after quiet hours)' : ''}${a.quiet_hours_override ? ', quiet hours overridden' : ''}`;
    }
    case 'campaign.unscheduled':
      return `Campaign “${a.name}” unscheduled`;
    case 'campaign.paused':
      return `Campaign “${a.name}” paused`;
    case 'campaign.resumed':
      return `Campaign “${a.name}” resumed`;
    case 'campaign.cancelled':
      return `Campaign “${a.name}” cancelled; ${a.messages_cancelled ?? 0} messages not sent`;
    case 'campaign.deleted':
      return `Campaign “${a.name}” deleted`;
    case 'cod.confirmed':
      return `COD order ${a.order_number ?? ''} confirmed by hand`;
    case 'cod.cancelled':
      return `COD order ${a.order_number ?? ''} marked cancelled`;
    case 'journey.installed':
      return `Journey “${a.name}” set up from a playbook`;
    case 'journey.activated':
      return `Journey “${a.name}” turned on`;
    case 'journey.paused':
      return `Journey “${a.name}” paused`;
    case 'journey.playbook_updated':
      return `Journey “${a.name}” updated to playbook version ${a.to_version ?? ''}`;
    case 'keyword.added':
      return `Keyword “${a.pattern}” added (${String(a.action).replace(/_/g, ' ')})`;
    case 'keyword.removed':
      return `Keyword “${a.pattern}” removed`;
    case 'auto_replies.updated':
      return a.enabled === false ? 'Confirmation replies turned off' : 'Confirmation replies updated';
    case 'store.test_connected':
      return `Test store connected (${a.shop_domain})`;
    case 'store.test_disconnected':
      return 'Test store disconnected';
    case 'store.uninstalled':
      return `Shopify app uninstalled: ${a.paused_campaigns ?? 0} running campaign(s) paused, ${a.unscheduled_campaigns ?? 0} scheduled campaign(s) moved back to draft`;
    case 'erasure.requested':
      return a.origin === 'shopify_shop_redact' ? 'Shopify asked to erase all shop data' : 'Shopify asked to erase a customer’s data';
    case 'privacy.data_requested':
      return 'Shopify forwarded a customer’s request for their data';
    case 'subscriptions.insert':
      return `Subscription started (${a.status})`;
    case 'provider_credentials.insert':
      return `Credential stored for ${a.provider}`;
    case 'provider_credentials.update':
      return a.revoked_at && !b.revoked_at ? `Credential revoked for ${a.provider}` : `Credential updated for ${a.provider}`;
    case 'support_view.started':
      return `Nudgely support viewed your workspace (${a.mode === 'write' ? 'could make changes' : 'view only'}): ${a.reason ?? ''}${a.ticket ? ` (ticket #${a.ticket})` : ''}`;
    case 'support_view.ended': {
      const why: Record<string, string> = { ended: 'ended', expired: 'ran out of time', ended_by_brand: 'ended by your team', staff_removed: 'ended' };
      return `Nudgely support session ${why[String(a.end_reason)] ?? 'ended'} (${a.page_views ?? 0} pages, ${a.writes ?? 0} changes)`;
    }
    case 'support_view.page':
      return `Nudgely support opened ${a.path ?? 'a page'}`;
    case 'support_view.action':
      return `Nudgely support used an action on ${a.path ?? 'a page'}`;
    case 'support_view.change':
      return `Nudgely support changed ${String(a.table ?? 'data').replace(/_/g, ' ')} (${a.op ?? 'change'})`;
    case 'support_access.changed':
      return a.allow_changes ? 'Allowed Nudgely support to make changes' : 'Stopped Nudgely support making changes';
    default:
      return action.replace(/_/g, ' ').replace('.', ': ');
  }
}
