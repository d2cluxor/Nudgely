import {
  assertCan,
  can,
  isStarterPlaybook,
  setupState,
  starterNoticeText,
  starterOrderNoticeText,
  STARTER_PLAYBOOKS,
  type SetupFacts,
  type SetupStepKey,
  type StarterPlaybookKey,
  type StepState,
  type WorkspaceRole,
} from '@nudgely/core';
import { liveNotice, publishNotice, saveNoticeDraft, setDeriveTransactional } from './compliance';
import { activateReadyJourneys } from './journeys';
import type { TemplateStatus } from './templates';
import { withWorkspace, type Pool } from './with-workspace';

/**
 * Guided setup (BUILD-PLAN A6). One read for the whole wizard, plus the two actions only the
 * wizard has: publish the starter consent notice, and arm a journey so it switches itself on
 * when Meta approves its templates. Connecting the store and number, creating templates and
 * installing the playbook reuse the normal functions.
 */

interface Actor {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
}
const ctx = (a: Actor) => ({ workspaceId: a.workspaceId, userId: a.userId, actorType: 'user' as const });

export class OnboardingError extends Error {
  constructor(
    readonly code: 'invalid' | 'not_found',
    message: string,
  ) {
    super(message);
    this.name = 'OnboardingError';
  }
}

export interface OnboardingView {
  brand: string;
  current: SetupStepKey;
  states: Record<SetupStepKey, StepState>;
  doneCount: number;
  facts: SetupFacts;
  store: { shopDomain: string; name: string | null; status: string; test: boolean } | null;
  whatsapp: {
    id: string;
    name: string;
    phone: string | null;
    status: string;
    sandbox: boolean;
    qualityRating: string | null;
    messagingLimitTier: string | null;
    lastCheckAt: Date | null;
    lastError: string | null;
  } | null;
  notice: { version: number; text: string } | null;
  starterNotice: string;
  /** Whether an order counts as agreement to order updates (Settings → Compliance). */
  orderUpdatesFromOrders: boolean;
  journey: {
    id: string;
    name: string;
    status: string;
    autoActivate: boolean;
    playbookKey: string | null;
    templates: Array<{ id: string; name: string; status: TemplateStatus; rejectionReason: string | null }>;
  } | null;
  starters: Array<{ key: StarterPlaybookKey; name: string; description: string; pitch: string; needsStore: boolean; installed: boolean }>;
  firstDelivery: Date | null;
  sentCount: number;
  can: { store: boolean; channels: boolean; notice: boolean; journeys: boolean };
}

export async function getOnboarding(pool: Pool, actor: Actor, chosenStep?: unknown): Promise<OnboardingView> {
  return withWorkspace(pool, ctx(actor), async (db) => {
    const w = await db.query<{ name: string }>(`select name from workspaces where id = $1`, [actor.workspaceId]);
    const brand = w.rows[0]?.name ?? '';
    const st = await db.query<{ shop_domain: string; display_name: string | null; status: string; external_shop_id: string }>(
      `select shop_domain::text, display_name, status, external_shop_id from stores
        where uninstalled_at is null order by (status = 'active') desc, created_at desc limit 1`,
    );
    const ch = await db.query<{
      id: string; display_name: string; phone_e164: string | null; status: string; provider: string; quality_rating: string | null;
      messaging_limit_tier: string | null; last_health_check_at: Date | null; last_error: string | null;
    }>(
      `select id, display_name, phone_e164, status, provider::text, quality_rating, messaging_limit_tier,
              last_health_check_at, config->>'last_error' as last_error
         from channel_accounts where channel = 'whatsapp' and status <> 'disconnected'
        order by (status = 'active') desc, (provider::text = 'sandbox') asc, created_at desc limit 1`,
    );
    const notice = await liveNotice(db, 'whatsapp', 'marketing');
    // The wizard's journey: one armed from setup, else the newest live one, else the newest draft.
    const j = await db.query<{ id: string; name: string; status: string; auto_activate: boolean; playbook_key: string | null; definition: unknown }>(
      `select j.id, j.name, j.status::text, j.auto_activate, j.playbook_key, v.definition
         from journeys j
         left join lateral (select definition from journey_versions where journey_id = j.id order by version desc limit 1) v on true
        where j.status <> 'archived'
        order by j.auto_activate desc, (j.status = 'active') desc, j.created_at desc limit 1`,
    );
    const journeyRow = j.rows[0];
    const templateIds = journeyRow ? templateIdsOf(journeyRow.definition) : [];
    const tpl = templateIds.length
      ? await db.query<{ id: string; name: string; status: TemplateStatus; rejection_reason: string | null }>(
          `select id, name, status, rejection_reason from templates where id = any($1::uuid[]) order by name`,
          [templateIds],
        )
      : { rows: [] };
    const pb = await db.query<{ key: string; name: string; description: string; installed: boolean }>(
      `select p.key, p.name, p.description,
              exists (select 1 from journeys x where x.playbook_key = p.key and x.status <> 'archived') as installed
         from playbooks p where p.key = any($1::text[])`,
      [STARTER_PLAYBOOKS.map((s) => s.key)],
    );
    const derive = await db.query<{ on: boolean }>(`select derive_transactional_consent as on from workspace_settings limit 1`);
    const sent = await db.query<{ first: Date | null; n: number }>(
      `select min(coalesce(delivered_at, read_at)) as first, count(*)::int as n from messages where delivered_at is not null or read_at is not null`,
    );
    const store = st.rows[0];
    const acc = ch.rows[0];
    const facts: SetupFacts = {
      store: store?.status === 'active',
      whatsapp: acc?.status === 'active',
      notice: !!notice,
      journey: !!journeyRow,
      live: journeyRow?.status === 'active',
      delivered: !!sent.rows[0]?.first,
    };
    const s = setupState(facts, chosenStep);
    return {
      brand,
      current: s.current,
      states: s.states,
      doneCount: s.done,
      facts,
      store: store
        ? { shopDomain: store.shop_domain, name: store.display_name, status: store.status, test: store.external_shop_id.startsWith('test:') }
        : null,
      whatsapp: acc
        ? {
            id: acc.id, name: acc.display_name, phone: acc.phone_e164, status: acc.status, sandbox: acc.provider === 'sandbox',
            qualityRating: acc.quality_rating, messagingLimitTier: acc.messaging_limit_tier, lastCheckAt: acc.last_health_check_at, lastError: acc.last_error,
          }
        : null,
      notice,
      starterNotice: starterNoticeText(brand),
      orderUpdatesFromOrders: derive.rows[0]?.on ?? false,
      journey: journeyRow
        ? {
            id: journeyRow.id, name: journeyRow.name, status: journeyRow.status, autoActivate: journeyRow.auto_activate, playbookKey: journeyRow.playbook_key,
            templates: tpl.rows.map((t) => ({ id: t.id, name: t.name, status: t.status, rejectionReason: t.rejection_reason })),
          }
        : null,
      starters: STARTER_PLAYBOOKS.flatMap((sp) => {
        const row = pb.rows.find((r) => r.key === sp.key);
        return row ? [{ key: sp.key, name: row.name, description: row.description, pitch: sp.pitch, needsStore: sp.needsStore, installed: row.installed }] : [];
      }),
      firstDelivery: sent.rows[0]?.first ?? null,
      sentCount: sent.rows[0]?.n ?? 0,
      can: {
        store: can(actor.role, 'stores.manage'),
        channels: can(actor.role, 'channels.manage'),
        notice: can(actor.role, 'workspace.settings.edit'),
        journeys: can(actor.role, 'playbooks.install') && can(actor.role, 'journeys.publish'),
      },
    };
  });
}

function templateIdsOf(def: unknown): string[] {
  const nodes = (def as { nodes?: Array<{ config?: Record<string, unknown> }> } | null)?.nodes ?? [];
  const ids = nodes.map((n) => n.config?.template_id).filter((v): v is string => typeof v === 'string' && /^[0-9a-f-]{36}$/i.test(v));
  return [...new Set(ids)];
}

/** Publish the standard WhatsApp marketing notice with the brand's name (no-op if one is live). */
export async function publishStarterNotice(pool: Pool, actor: Actor, text?: string): Promise<{ version: number; created: boolean }> {
  assertCan(actor.role, 'workspace.settings.edit');
  const live = await withWorkspace(pool, ctx(actor), (db) => liveNotice(db, 'whatsapp', 'marketing'));
  if (live) return { version: live.version, created: false };
  const brand = await withWorkspace(pool, ctx(actor), async (db) =>
    (await db.query<{ name: string }>(`select name from workspaces where id = $1`, [actor.workspaceId])).rows[0]?.name ?? '',
  );
  const draft = await saveNoticeDraft(pool, actor, { channel: 'whatsapp', purpose: 'marketing', text: text?.trim() || starterNoticeText(brand) });
  const r = await publishNotice(pool, actor, draft.id);
  await withWorkspace(pool, ctx(actor), (db) =>
    db.query(
      `insert into audit_logs (workspace_id, actor_type, actor_id, actor_label, action, target_type, target_id, after)
       values ($1, 'user', $2, (select email::text from users where id = $2), 'consent_notice.published', 'consent_notices', $3, $4)`,
      [actor.workspaceId, actor.userId, draft.id, { version: r.version, via: 'setup' }],
    ),
  );
  return { version: r.version, created: true };
}

/**
 * Arm a draft journey: it switches on by itself once Meta approves all its templates (now, if
 * they already are). Returns whether it is live.
 */
export async function armJourney(pool: Pool, actor: Actor, journeyId: string): Promise<{ live: boolean }> {
  assertCan(actor.role, 'journeys.publish');
  if (!/^[0-9a-f-]{36}$/i.test(journeyId)) throw new OnboardingError('not_found', 'Journey not found.');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{ status: string }>(`update journeys set auto_activate = (status = 'draft') where id = $1 and status <> 'archived' returning status::text`, [journeyId]);
    if (!r.rowCount) throw new OnboardingError('not_found', 'Journey not found.');
    if (r.rows[0]!.status === 'active') return { live: true };
    await activateReadyJourneys(db, actor.workspaceId);
    const after = await db.query<{ status: string }>(`select status::text from journeys where id = $1`, [journeyId]);
    return { live: after.rows[0]?.status === 'active' };
  });
}

/**
 * The merchant's explicit choice to count an order as agreement to order updates: publishes the
 * standard order-updates notice (if none is live) and turns the setting on. Legal status: doc 07 §8.4.
 */
export async function enableOrderUpdatesFromOrders(pool: Pool, actor: Actor): Promise<void> {
  assertCan(actor.role, 'workspace.settings.edit');
  const live = await withWorkspace(pool, ctx(actor), async (db) => ({
    notice: (await liveNotice(db, 'whatsapp', 'transactional')) ?? (await liveNotice(db, 'email', 'transactional')),
    brand: (await db.query<{ name: string }>(`select name from workspaces where id = $1`, [actor.workspaceId])).rows[0]?.name ?? '',
  }));
  if (!live.notice) {
    const draft = await saveNoticeDraft(pool, actor, { channel: 'whatsapp', purpose: 'transactional', text: starterOrderNoticeText(live.brand) });
    await publishNotice(pool, actor, draft.id);
  }
  await setDeriveTransactional(pool, actor, true);
}

export function starterNeedsStore(key: string): boolean {
  return isStarterPlaybook(key) && STARTER_PLAYBOOKS.find((p) => p.key === key)!.needsStore;
}
