import { can, type Permission, type WorkspaceRole } from '@nudgely/core';
import { withWorkspace, type Pool } from './with-workspace';

/**
 * The top-bar health pill (doc 09 §4.1): what can stop messages going out, each with where to
 * fix it. Only problems that need someone: a webhook a team member paused on purpose, or a
 * template that was submitted an hour ago, is not an issue. Wallet balance is not built yet.
 */
interface Actor {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
}

export type HealthSeverity = 'danger' | 'warning';
export interface HealthIssue {
  key: string;
  severity: HealthSeverity;
  title: string;
  detail: string;
  /** Path inside the workspace (starts with '/'); null when there is nothing to open. */
  href: string | null;
  /** False when this member's role cannot make the fix; the UI then says who can. */
  canFix: boolean;
}

/** Templates waiting longer than this for Meta's decision are worth a look. */
export const TEMPLATE_WAIT_HOURS = 24;

export async function getHealth(pool: Pool, actor: Actor): Promise<HealthIssue[]> {
  return withWorkspace(pool, { workspaceId: actor.workspaceId, userId: actor.userId, actorType: 'user' }, async (db) => {
    const r = await db.query<{
      ws_status: string;
      wa_active: number;
      wa_broken: number;
      wa_red: number;
      wa_yellow: number;
      templates_waiting: number;
      stores_active: number;
      stores_error: number;
      stores_uninstalled: number;
      hooks_paused: number;
      hooks_gone: number;
    }>(
      `select
         (select status::text from workspaces where id = $1) as ws_status,
         (select count(*)::int from channel_accounts where channel = 'whatsapp' and status = 'active') as wa_active,
         (select count(*)::int from channel_accounts where channel = 'whatsapp' and status in ('restricted', 'error', 'disconnected')) as wa_broken,
         (select count(*)::int from channel_accounts where channel = 'whatsapp' and status = 'active' and upper(quality_rating) = 'RED') as wa_red,
         (select count(*)::int from channel_accounts where channel = 'whatsapp' and status = 'active' and upper(quality_rating) = 'YELLOW') as wa_yellow,
         (select count(*)::int from templates t where t.status = 'submitted'
             and (select max(v.submitted_at) from template_versions v where v.template_id = t.id) < now() - make_interval(hours => $2)) as templates_waiting,
         (select count(*)::int from stores where status = 'active') as stores_active,
         (select count(*)::int from stores where status = 'error') as stores_error,
         (select count(*)::int from stores where status = 'uninstalled') as stores_uninstalled,
         (select count(*)::int from webhook_endpoints where status = 'paused_auto') as hooks_paused,
         (select count(*)::int from webhook_endpoints where status = 'disabled' and paused_reason is distinct from 'Removed') as hooks_gone`,
      [actor.workspaceId, TEMPLATE_WAIT_HOURS],
    );
    const h = r.rows[0]!;
    const issues: HealthIssue[] = [];
    const add = (i: Omit<HealthIssue, 'canFix'>, perm: Permission | null) =>
      issues.push({ ...i, canFix: perm ? can(actor.role, perm) : false });
    const n = (k: number, one: string, many: string) => (k === 1 ? one : many.replace('#', String(k)));

    if (h.ws_status === 'suspended')
      add({ key: 'workspace_suspended', severity: 'danger', title: 'Workspace suspended', detail: 'No messages are sent until the account is back in good standing. Contact support.', href: null }, null);
    else if (h.ws_status === 'past_due')
      add({ key: 'workspace_past_due', severity: 'warning', title: 'Payment overdue', detail: 'Sending stops if the payment stays overdue.', href: null }, null);

    if (h.wa_broken)
      add(
        {
          key: 'whatsapp_broken',
          severity: 'danger',
          title: n(h.wa_broken, 'WhatsApp number not working', '# WhatsApp numbers not working'),
          detail: 'Meta restricted or disconnected it, or it reported an error. Messages from it are not sent.',
          href: '/settings/channels',
        },
        'channels.manage',
      );
    else if (!h.wa_active)
      add(
        { key: 'whatsapp_missing', severity: 'warning', title: 'No WhatsApp number connected', detail: 'Campaigns and journeys cannot send on WhatsApp yet.', href: '/settings/channels' },
        'channels.manage',
      );
    if (h.wa_red)
      add(
        {
          key: 'whatsapp_quality_red',
          severity: 'danger',
          title: 'WhatsApp quality is low',
          detail: 'Meta rates recent messages poorly and may lower your sending limit. Send fewer offers and check opt-outs.',
          href: '/settings/channels',
        },
        'channels.manage',
      );
    else if (h.wa_yellow)
      add(
        { key: 'whatsapp_quality_yellow', severity: 'warning', title: 'WhatsApp quality is dropping', detail: 'Meta’s rating fell to medium. Ease off offers for a few days.', href: '/settings/channels' },
        'channels.manage',
      );
    if (h.templates_waiting)
      add(
        {
          key: 'templates_waiting',
          severity: 'warning',
          title: n(h.templates_waiting, 'A template is waiting for approval', '# templates waiting for approval'),
          detail: `Meta has not decided in over ${TEMPLATE_WAIT_HOURS} hours. Messages that use them cannot be sent yet.`,
          href: '/templates',
        },
        'templates.write',
      );
    if (h.stores_error)
      add(
        { key: 'store_error', severity: 'danger', title: 'Store connection has a problem', detail: 'Orders and checkouts may not be arriving, so journeys may not start.', href: '/settings/store' },
        'stores.manage',
      );
    else if (h.stores_uninstalled && !h.stores_active)
      add(
        {
          key: 'store_uninstalled',
          severity: 'danger',
          title: 'Shopify app uninstalled',
          detail: 'No orders or checkouts arrive, so order journeys stopped. Reinstall to resume.',
          href: '/settings/store',
        },
        'stores.manage',
      );
    if (h.hooks_paused || h.hooks_gone)
      add(
        {
          key: 'webhooks_failing',
          severity: 'danger',
          title: n(h.hooks_paused + h.hooks_gone, 'A webhook endpoint stopped', '# webhook endpoints stopped'),
          detail: 'Events are not reaching your systems. Fix the receiver, then resume the endpoint.',
          href: '/settings/webhooks',
        },
        'webhooks.manage',
      );
    return issues.sort((a, b) => (a.severity === b.severity ? 0 : a.severity === 'danger' ? -1 : 1));
  });
}
