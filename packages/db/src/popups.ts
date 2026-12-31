import { randomBytes } from 'node:crypto';
import {
  assertCan,
  buildSendComponents,
  defaultPopup,
  isDoubleOptInYes,
  parsePopupDefinition,
  popupReport,
  publicPopup,
  validatePopup,
  POPUP_KINDS,
  POPUP_KIND_LABELS,
  type ConsentRecord,
  type PopupArmReport,
  type PopupArmStats,
  type PopupDefinition,
  type PopupKind,
  type PopupStatus,
  type PublicPopup,
  type WorkspaceRole,
} from '@nudgely/core';
import { approvedTemplate } from './campaigns';
import { prepareContact, upsertPrepared } from './contacts';
import { assignDiscountCode } from './discount-pools';
import type { IdentityHasher } from './identity-hasher';
import { ProductAlertError, saveProductAlert } from './product-journeys';
import { viewAsModeIn } from './view-as';
import { withRole, withWorkspace, type Pool, type Queryable } from './with-workspace';

/**
 * Sign-up pop-ups (G7, migration 096). Rules live in packages/core/src/popups.ts; ingress
 * stores sign-ups through app.popup_submit; this file is the builder's storage, the report,
 * and the worker step that turns sign-ups into contacts, consent, tags and back-in-stock
 * requests (with an optional WhatsApp double opt-in).
 */

export class PopupError extends Error {
  constructor(
    readonly code: 'invalid' | 'not_found',
    message: string,
    readonly details: string[] = [],
  ) {
    super(message);
    this.name = 'PopupError';
  }
}

interface Actor {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
}
const ctx = (a: Actor) => ({ workspaceId: a.workspaceId, userId: a.userId, actorType: 'user' as const });
const sys = (workspaceId: string) => ({ workspaceId, actorType: 'system' as const });
const isUuid = (v: unknown): v is string =>
  typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);

async function audit(db: Queryable, actor: Actor, action: string, targetId: string | null, after: Record<string, unknown>) {
  await db.query(
    `insert into audit_logs (workspace_id, actor_type, actor_id, actor_label, action, target_type, target_id, after)
     values ($1, 'user', $2, (select email::text from users where id = $2), $3, 'popups', $4, $5)`,
    [actor.workspaceId, actor.userId, action, targetId, after],
  );
}

const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
function newToken(): string {
  let out = '';
  while (out.length < 24) for (const b of randomBytes(32)) if (b < 248 && out.length < 24) out += ALNUM[b % 62];
  return out;
}

// ---------------------------------------------------------------------------
// Site settings (script token, double opt-in)
// ---------------------------------------------------------------------------

export interface PopupSiteView {
  token: string;
  enabled: boolean;
  channelAccountId: string | null;
  doiTemplateId: string | null;
  numbers: Array<{ id: string; name: string; phone: string | null }>;
  /** Approved WhatsApp templates that could confirm a sign-up. */
  templates: Array<{ id: string; name: string; category: string }>;
  canEdit: boolean;
}

export async function getPopupSite(pool: Pool, actor: Actor): Promise<PopupSiteView> {
  assertCan(actor.role, 'workspace.settings.read');
  return withWorkspace(pool, ctx(actor), async (db) => {
    // Staff viewing the brand (migration 109) never create the row on a page view.
    const viewing = await viewAsModeIn(db);
    if (!viewing)
      await db.query(`insert into popup_sites (workspace_id, public_token) values ($1, $2) on conflict (workspace_id) do nothing`, [
        actor.workspaceId,
        newToken(),
      ]);
    const s = await db.query<{ public_token: string; enabled: boolean; channel_account_id: string | null; doi_template_id: string | null }>(
      `select public_token, enabled, channel_account_id, doi_template_id from popup_sites`,
    );
    if (!s.rows.length) s.rows.push({ public_token: '', enabled: false, channel_account_id: null, doi_template_id: null });
    const n = await db.query<{ id: string; display_name: string; phone_e164: string | null }>(
      `select id, display_name, phone_e164 from channel_accounts where channel = 'whatsapp' and status <> 'disconnected' order by created_at`,
    );
    const t = await db.query<{ id: string; name: string; category: string }>(
      `select id, name, category::text from templates where channel = 'whatsapp' and status = 'approved' order by name limit 200`,
    );
    const row = s.rows[0]!;
    return {
      token: row.public_token,
      enabled: row.enabled,
      channelAccountId: row.channel_account_id,
      doiTemplateId: row.doi_template_id,
      numbers: n.rows.map((x) => ({ id: x.id, name: x.display_name, phone: x.phone_e164 })),
      templates: t.rows,
      canEdit: ['owner', 'admin', 'marketer'].includes(actor.role),
    };
  });
}

export async function savePopupSite(
  pool: Pool,
  actor: Actor,
  input: { enabled: boolean; channelAccountId: string | null; doiTemplateId: string | null },
): Promise<void> {
  assertCan(actor.role, 'templates.write');
  await getPopupSite(pool, actor);
  await withWorkspace(pool, ctx(actor), async (db) => {
    const acc = input.channelAccountId && isUuid(input.channelAccountId) ? input.channelAccountId : null;
    if (acc) {
      const a = await db.query(`select 1 from channel_accounts where id = $1 and channel = 'whatsapp'`, [acc]);
      if (!a.rowCount) throw new PopupError('invalid', 'Choose one of your WhatsApp numbers.');
    }
    const tpl = input.doiTemplateId && isUuid(input.doiTemplateId) ? input.doiTemplateId : null;
    if (tpl) {
      const t = await approvedTemplate(db, tpl);
      if (!t?.approved) throw new PopupError('invalid', 'The confirmation template must be approved by WhatsApp.');
      if (!t.approved.draft.buttons.some((b) => b.type === 'quick_reply'))
        throw new PopupError('invalid', 'The confirmation template needs a quick-reply button (for example “Yes, subscribe”).');
    }
    await db.query(
      `update popup_sites set enabled = $1, channel_account_id = $2, doi_template_id = $3, updated_by = $4, updated_at = now()`,
      [input.enabled, acc, tpl, actor.userId],
    );
    await audit(db, actor, 'popup_site.updated', null, { enabled: input.enabled, double_opt_in: Boolean(tpl) });
  });
}

// ---------------------------------------------------------------------------
// Pop-ups
// ---------------------------------------------------------------------------

export interface PopupRow {
  id: string;
  name: string;
  kind: PopupKind;
  kindLabel: string;
  status: PopupStatus;
  version: number;
  priority: number;
  updatedAt: Date;
  views30d: number;
  signups30d: number;
}

export interface PopupDetail extends PopupRow {
  definition: PopupDefinition;
  quizId: string | null;
  problems: string[];
  /** What the script will get (for the live preview). */
  preview: PublicPopup;
}

export async function listPopups(pool: Pool, actor: Actor, opts: { archived?: boolean } = {}): Promise<PopupRow[]> {
  assertCan(actor.role, 'workspace.settings.read');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{ id: string; name: string; kind: PopupKind; status: PopupStatus; version: number; priority: number; updated_at: Date; views: number; signups: number }>(
      `select p.id, p.name, p.kind, p.status, p.version, p.priority, p.updated_at,
              coalesce(sum(d.views) filter (where d.arm <> 'void'), 0)::int as views, coalesce(sum(d.signups), 0)::int as signups
         from popups p left join popup_stats_daily d on d.popup_id = p.id and d.day > current_date - 30
        where ($1 or p.status <> 'archived')
        group by p.id order by (p.status = 'live') desc, p.priority, p.updated_at desc`,
      [opts.archived === true],
    );
    return r.rows.map((x) => ({
      id: x.id, name: x.name, kind: x.kind, kindLabel: POPUP_KIND_LABELS[x.kind], status: x.status, version: x.version,
      priority: x.priority, updatedAt: x.updated_at, views30d: x.views, signups30d: x.signups,
    }));
  });
}

export async function getPopup(pool: Pool, actor: Actor, id: string): Promise<PopupDetail | null> {
  assertCan(actor.role, 'workspace.settings.read');
  if (!isUuid(id)) return null;
  const rows = await listPopups(pool, actor, { archived: true });
  const row = rows.find((r) => r.id === id);
  if (!row) return null;
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{ definition: unknown; quiz_id: string | null }>(`select definition, quiz_id from popups where id = $1`, [id]);
    const def = parsePopupDefinition(r.rows[0]?.definition);
    return { ...row, definition: def, quizId: r.rows[0]?.quiz_id ?? null, problems: validatePopup(def), preview: publicPopup(id, row.version, def) };
  });
}

export async function createPopup(pool: Pool, actor: Actor, input: { kind: string; name?: string | null }): Promise<string> {
  assertCan(actor.role, 'templates.write');
  if (!(POPUP_KINDS as readonly string[]).includes(input.kind)) throw new PopupError('invalid', 'Choose a kind of pop-up.');
  const kind = input.kind as PopupKind;
  const name = (input.name?.trim() || POPUP_KIND_LABELS[kind]).slice(0, 80);
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{ id: string }>(
      `insert into popups (workspace_id, name, kind, definition, created_by) values ($1, $2, $3, $4, $5) returning id`,
      [actor.workspaceId, name, kind, defaultPopup(kind), actor.userId],
    );
    const id = r.rows[0]!.id;
    await audit(db, actor, 'popup.created', id, { name, kind });
    return id;
  });
}

/** Save the builder. Content problems are reported (going live checks them), shape is cleaned. */
export async function savePopup(
  pool: Pool,
  actor: Actor,
  id: string,
  input: { name: string; definition: unknown; priority?: number; quizId?: string | null },
): Promise<{ problems: string[]; version: number }> {
  assertCan(actor.role, 'templates.write');
  if (!isUuid(id)) throw new PopupError('not_found', 'Pop-up not found.');
  const name = input.name.trim().slice(0, 80);
  if (!name) throw new PopupError('invalid', 'Give the pop-up a name.');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const cur = await db.query<{ kind: PopupKind; status: PopupStatus }>(`select kind, status from popups where id = $1`, [id]);
    const row = cur.rows[0];
    if (!row || row.status === 'archived') throw new PopupError('not_found', 'Pop-up not found.');
    const def = parsePopupDefinition({ ...(input.definition as object), kind: row.kind });
    const problems = validatePopup(def);
    if (row.status === 'live' && problems.length)
      throw new PopupError('invalid', `Fix this before saving a live pop-up: ${problems[0]}`, problems);
    const quiz = input.quizId && isUuid(input.quizId) ? input.quizId : null;
    if (quiz) {
      const q = await db.query(`select 1 from product_quizzes where id = $1 and status <> 'archived'`, [quiz]);
      if (!q.rowCount) throw new PopupError('invalid', 'Choose a quiz that is not archived.');
    }
    const priority = Math.min(Math.max(Math.round(input.priority ?? 100), 0), 1000);
    const r = await db.query<{ version: number }>(
      `update popups set name = $2, definition = $3, priority = $4, quiz_id = $5, version = version + 1, updated_at = now()
        where id = $1 returning version`,
      [id, name, def, priority, quiz],
    );
    await audit(db, actor, 'popup.saved', id, { name, version: r.rows[0]!.version, variants: def.variants.length, holdout: def.holdoutPercent });
    return { problems, version: r.rows[0]!.version };
  });
}

export async function setPopupStatus(pool: Pool, actor: Actor, id: string, status: PopupStatus): Promise<void> {
  assertCan(actor.role, 'templates.write');
  if (!isUuid(id)) throw new PopupError('not_found', 'Pop-up not found.');
  await withWorkspace(pool, ctx(actor), async (db) => {
    const cur = await db.query<{ definition: unknown; status: PopupStatus }>(`select definition, status from popups where id = $1`, [id]);
    const row = cur.rows[0];
    if (!row) throw new PopupError('not_found', 'Pop-up not found.');
    if (row.status === 'archived' && status !== 'archived') throw new PopupError('invalid', 'An archived pop-up cannot come back. Make a new one.');
    if (status === 'live') {
      const problems = validatePopup(parsePopupDefinition(row.definition));
      if (problems.length) throw new PopupError('invalid', problems[0]!, problems);
    }
    await db.query(`update popups set status = $2, updated_at = now() where id = $1`, [id, status]);
    await audit(db, actor, `popup.${status}`, id, { from: row.status, to: status });
  });
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

export interface PopupReportView {
  arms: PopupArmReport[];
  total: PopupArmStats;
  days: number;
  statuses: Record<string, number>;
  prizes: Array<{ label: string; count: number }>;
  daily: Array<{ day: string; views: number; signups: number }>;
}

/** Views, sign-ups, conversion and revenue per version. Revenue: orders by people who signed up, within 30 days. */
export async function popupReportFor(pool: Pool, actor: Actor, id: string, days = 30): Promise<PopupReportView | null> {
  assertCan(actor.role, 'workspace.settings.read');
  if (!isUuid(id)) return null;
  const d = Math.min(Math.max(Math.round(days), 1), 365);
  return withWorkspace(pool, ctx(actor), async (db) => {
    const p = await db.query(`select 1 from popups where id = $1`, [id]);
    if (!p.rowCount) return null;
    const stats = await db.query<{ arm: PopupArmStats['arm']; views: number; signups: number }>(
      `select arm, sum(views)::int as views, sum(signups)::int as signups from popup_stats_daily
        where popup_id = $1 and day > current_date - $2::int group by arm`,
      [id, d],
    );
    const rev = await db.query<{ arm: PopupArmStats['arm']; orders: number; revenue: string }>(
      `with s as (select arm, contact_id, created_at from popup_signups
                   where popup_id = $1 and contact_id is not null and created_at > now() - make_interval(days => $2))
       select s.arm, count(distinct o.id)::int as orders, coalesce(sum(o.total), 0)::text as revenue
         from s join orders o on o.contact_id = s.contact_id and o.placed_at >= s.created_at
                              and o.placed_at < s.created_at + interval '30 days' and o.cancelled_at is null
        group by s.arm`,
      [id, d],
    );
    const byArm = new Map(rev.rows.map((r) => [r.arm, r]));
    const rows: PopupArmStats[] = stats.rows.map((s) => ({
      arm: s.arm, views: s.views, signups: s.signups, orders: byArm.get(s.arm)?.orders ?? 0, revenue: Number(byArm.get(s.arm)?.revenue ?? 0),
    }));
    const st = await db.query<{ status: string; n: number }>(`select status, count(*)::int as n from popup_signups where popup_id = $1 group by status`, [id]);
    const pz = await db.query<{ label: string; n: number }>(
      `select prize->>'label' as label, count(*)::int as n from popup_signups where popup_id = $1 and prize is not null group by 1 order by 2 desc`,
      [id],
    );
    const daily = await db.query<{ day: string; views: number; signups: number }>(
      `select day::text, sum(views) filter (where arm <> 'void')::int as views, sum(signups)::int as signups
         from popup_stats_daily where popup_id = $1 and day > current_date - $2::int group by day order by day`,
      [id, d],
    );
    return {
      ...popupReport(rows),
      days: d,
      statuses: Object.fromEntries(st.rows.map((x) => [x.status, x.n])),
      prizes: pz.rows.map((x) => ({ label: x.label, count: x.n })),
      daily: daily.rows.map((x) => ({ day: x.day, views: x.views ?? 0, signups: x.signups ?? 0 })),
    };
  });
}

// ---------------------------------------------------------------------------
// Worker: sign-ups → contacts, consent, tags, back-in-stock requests
// ---------------------------------------------------------------------------

export async function workspacesWithPendingPopupSignups(pool: Pool, limit = 500): Promise<string[]> {
  return withRole(pool, 'app_user', async (db) =>
    (await db.query<{ out_workspace_id: string }>(`select out_workspace_id from app.workspaces_with_pending_popup_signups($1)`, [limit])).rows.map(
      (x) => x.out_workspace_id,
    ),
  );
}

export interface ApplySignupsOptions {
  /** G2 coupon pools: take one unique code for a prize. Null when the pool is empty or unknown. */
  takeCode?: (db: Queryable, workspaceId: string, pool: string, contactId: string) => Promise<string | null>;
  limit?: number;
}

type Prize = { index: number; label: string; won: boolean; code: string | null; pool?: string | null };

async function grantConsent(
  db: Queryable,
  workspaceId: string,
  contactId: string,
  rec: ConsentRecord,
  s: { id: string; popup_id: string; popup_version: number; arm: string; page_url: string | null; evidence: Record<string, unknown>; created_at: Date },
  extra: Record<string, unknown> = {},
  at: Date = s.created_at,
): Promise<boolean> {
  const cur = await db.query<{ status: string }>(`select status::text from consents where contact_id = $1 and channel = $2 and purpose = 'marketing'`, [
    contactId,
    rec.channel,
  ]);
  if (cur.rows[0]?.status === 'granted') return false;
  await db.query(
    `insert into consent_events (workspace_id, contact_id, channel, purpose, action, notice_version, source, actor_type, actor_id,
                                 evidence, occurred_at, notice_text)
     values ($1, $2, $3, 'marketing', 'grant', $4, 'optin_popup', 'contact', $2, $5, $6, $7)`,
    [
      workspaceId, contactId, rec.channel, `popup:${s.popup_id.slice(0, 8)}:v${s.popup_version}:${s.arm}`,
      { popup_id: s.popup_id, signup_id: s.id, variant: s.arm, version: s.popup_version, page_url: s.page_url, ...s.evidence, ...extra },
      at, rec.text.slice(0, 2000),
    ],
  );
  return true;
}

/**
 * Applies waiting sign-ups: creates or finds the contact, adds the pop-up's tag, records the
 * consent for each ticked box (WhatsApp waits for the double opt-in reply when one is set up),
 * asks to hear about a restock, and clears the phone and email from the sign-up row.
 */
export async function applyPopupSignups(
  pool: Pool,
  hasher: IdentityHasher,
  workspaceId: string,
  opts: ApplySignupsOptions = {},
): Promise<{ applied: number; awaiting: number; failed: number }> {
  const pending = await withWorkspace(pool, sys(workspaceId), async (db) =>
    (
      await db.query<{ id: string; phone_e164: string | null; email: string | null }>(
        `select id, phone_e164, email from popup_signups where status = 'pending' order by created_at limit $1`,
        [Math.min(Math.max(opts.limit ?? 200, 1), 1000)],
      )
    ).rows,
  );
  const out = { applied: 0, awaiting: 0, failed: 0 };
  for (const p of pending) {
    const prepared = await prepareContact(hasher, workspaceId, { phone: p.phone_e164, email: p.email, source: 'popup' });
    await withWorkspace(pool, sys(workspaceId), async (db) => {
      const r = await db.query<{
        id: string; popup_id: string; popup_version: number; arm: string; consent: ConsentRecord[]; prize: Prize | null;
        product: { product_id?: string; variant_id?: string } | null; page_url: string | null; evidence: Record<string, unknown>; created_at: Date;
        definition: unknown; kind: string;
      }>(
        `select g.id, g.popup_id, g.popup_version, g.arm, g.consent, g.prize, g.product, g.page_url, g.evidence, g.created_at, p.definition, p.kind
           from popup_signups g join popups p on p.id = g.popup_id
          where g.id = $1 and g.status = 'pending' for update of g skip locked`,
        [p.id],
      );
      const s = r.rows[0];
      if (!s) return;
      if (!prepared.ok) {
        await db.query(`update popup_signups set status = 'failed', error = 'invalid phone', phone_e164 = null, email = null, applied_at = now() where id = $1`, [s.id]);
        out.failed++;
        return;
      }
      const def = parsePopupDefinition(s.definition);
      const prize = s.prize;
      const up = await upsertPrepared(db, workspaceId, {
        ...prepared,
        input: {
          ...prepared.input,
          tags: def.tag ? [def.tag] : [],
          attributes: { popup_last: s.popup_id, ...(prize?.won ? { popup_prize: prize.label } : {}) },
        },
      });
      const contactId = up.contactId;
      let note: string | null = null;
      // A prize from a coupon pool: take a unique code now (G2), when the pool is wired up.
      if (prize?.won && !prize.code && prize.pool) {
        const take =
          opts.takeCode ??
          (async (d: Queryable, _ws: string, poolId: string, cid: string) => {
            const a = await assignDiscountCode(d, poolId, cid, { type: 'other', id: s.id });
            return a.ok ? a.code : null;
          });
        const code = await take(db, workspaceId, prize.pool, contactId);
        if (code) prize.code = code;
        else note = 'code pool empty or ended';
      }
      if (prize?.code)
        await db.query(`update contacts set attributes = attributes || jsonb_build_object('popup_prize_code', $2::text) where id = $1`, [contactId, prize.code]);

      let status: 'applied' | 'awaiting_confirmation' = 'applied';
      let doiMessageId: string | null = null;
      const consents = Array.isArray(s.consent) ? s.consent : [];
      for (const rec of consents) {
        if (rec.channel === 'whatsapp') {
          const doi = await queueDoubleOptIn(db, workspaceId, { contactId, signupId: s.id, to: prepared.phone, prizeCode: prize?.code ?? null });
          if (doi.messageId) {
            status = 'awaiting_confirmation';
            doiMessageId = doi.messageId;
            continue;
          }
          await grantConsent(db, workspaceId, contactId, rec, s, doi.skipped ? { double_opt_in_skipped: doi.skipped } : {});
        } else if (rec.channel === 'email' && prepared.email) {
          await grantConsent(db, workspaceId, contactId, rec, s);
        }
      }
      if (s.kind === 'back_in_stock' && s.product?.product_id) {
        try {
          await saveProductAlert(db, workspaceId, { contactId, productExternalId: String(s.product.product_id), kind: 'back_in_stock', source: 'popup' });
        } catch (err) {
          if (!(err instanceof ProductAlertError)) throw err;
          note = err.code === 'product_not_found' ? 'product not synced' : err.code;
        }
      }
      await db.query(
        `update popup_signups set status = $2, contact_id = $3, doi_message_id = $4, prize = $5, error = $6,
                phone_e164 = null, email = null, applied_at = now()
          where id = $1`,
        [s.id, status, contactId, doiMessageId, prize, note],
      );
      if (status === 'awaiting_confirmation') out.awaiting++;
      else out.applied++;
    });
  }
  return out;
}

/** Queues the brand's confirmation template (double opt-in), when one is set up and sendable. */
async function queueDoubleOptIn(
  db: Queryable,
  workspaceId: string,
  m: { contactId: string; signupId: string; to: string | null; prizeCode: string | null },
): Promise<{ messageId: string | null; skipped?: string }> {
  const s = await db.query<{ doi_template_id: string | null; channel_account_id: string | null; brand: string }>(
    `select s.doi_template_id, s.channel_account_id, w.name as brand from popup_sites s join workspaces w on w.id = s.workspace_id`,
  );
  const site = s.rows[0];
  if (!site?.doi_template_id) return { messageId: null };
  if (!m.to) return { messageId: null, skipped: 'no phone' };
  const t = await approvedTemplate(db, site.doi_template_id);
  if (!t?.approved) return { messageId: null, skipped: 'template not approved' };
  const a = t.approved;
  const acc = await db.query<{ id: string }>(
    `select id from channel_accounts where channel = 'whatsapp' and status = 'active' and id = coalesce($1, $2, id)
      order by (id = $1) desc nulls last, created_at limit 1`,
    [site.channel_account_id, a.channelAccountId],
  );
  const accountId = acc.rows[0]?.id;
  if (!accountId) return { messageId: null, skipped: 'no active number' };
  const c = await db.query<{ first_name: string | null }>(`select first_name from contacts where id = $1`, [m.contactId]);
  const { components, missing } = buildSendComponents(a.draft, { firstName: c.rows[0]?.first_name ?? null, shopName: site.brand, welcomeCode: m.prizeCode });
  if (missing.length) return { messageId: null, skipped: `template needs ${missing.join(', ')}` };
  const r = await db.query<{ id: string }>(
    `insert into messages (workspace_id, channel, channel_account_id, contact_id, to_address, purpose, template_id, template_version_id,
                           idempotency_key, status, rendered)
     select $1, 'whatsapp', $2, $3, $4, 'transactional', $5, $6, $7, 'queued', $8
      where not exists (select 1 from messages where idempotency_key = $7)
     returning id`,
    [workspaceId, accountId, m.contactId, m.to, a.templateId, a.versionId, `auto:popup_doi:${m.signupId}`,
     { kind: 'template', template_name: a.name, language: a.language, components, category: a.category, popup_signup_id: m.signupId,
       text: `✅ ${a.name} (confirm WhatsApp sign-up)` }],
  );
  return { messageId: r.rows[0]?.id ?? null };
}

/**
 * Called from processInboundMessage: a reply to a double opt-in message confirms the sign-up
 * ("Yes", or a tapped quick-reply button). Records the WhatsApp consent with the text the visitor
 * ticked on the website, and the reply as extra evidence.
 */
export async function confirmPopupOptIn(
  db: Queryable,
  workspaceId: string,
  m: { contactId: string; contextProviderMessageId: string; text: string | null; tapped: boolean; inboundId: string; providerMessageId: string; receivedAt: Date },
): Promise<boolean> {
  const r = await db.query<{
    id: string; popup_id: string; popup_version: number; arm: string; consent: ConsentRecord[]; page_url: string | null; evidence: Record<string, unknown>; created_at: Date;
  }>(
    `select g.id, g.popup_id, g.popup_version, g.arm, g.consent, g.page_url, g.evidence, g.created_at
       from popup_signups g join messages m on m.id = g.doi_message_id
      where g.status = 'awaiting_confirmation' and g.contact_id = $1 and m.provider_message_id = $2
      limit 1 for update of g`,
    [m.contactId, m.contextProviderMessageId],
  );
  const s = r.rows[0];
  if (!s || !isDoubleOptInYes(m.text, m.tapped)) return false;
  const rec = (Array.isArray(s.consent) ? s.consent : []).find((c) => c.channel === 'whatsapp');
  if (!rec) return false;
  const granted = await grantConsent(
    db, workspaceId, m.contactId, rec, s,
    { double_opt_in: true, confirmation_inbound_id: m.inboundId, confirmation_provider_message_id: m.providerMessageId },
    m.receivedAt,
  );
  await db.query(`update popup_signups set status = 'confirmed', confirmed_at = $2 where id = $1`, [s.id, m.receivedAt]);
  return granted;
}

/** Public config for the script, by token (ingress uses the same SQL function directly). */
export async function popupSiteConfig(pool: Pool, token: string): Promise<Record<string, unknown> | null> {
  if (!/^[A-Za-z0-9]{24}$/.test(token)) return null;
  const r = await pool.query<{ c: Record<string, unknown> | null }>(`select app.popup_site_config($1) as c`, [token]);
  return r.rows[0]?.c ?? null;
}
