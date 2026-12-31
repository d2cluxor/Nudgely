import { applyCallWebhook } from './calls';
import { applyWaGroupEvents } from './wa-groups';
import { COEXISTENCE_SYNC_HOURS, COEXISTENCE_THROUGHPUT_MPS, assertCan, isGroupSlice, parseGroupSlice, effectiveMarketingRoute, metaTemplateStatus, parseMetaSlice, type WorkspaceRole } from '@nudgely/core';
import type { CredentialVault } from './credentials';
import { recordMessageStatus } from './campaigns';
import { ChannelError, channelAccountById, type ChannelAccount } from './channels';
import { applyCoexistenceSlice } from './embedded-signup';
import { applyFlowStatus } from './forms';
import { applyPaymentWebhook } from './wa-payments';
import { mapLinkEvents, recordLinkActionIn } from './link-events';
import { activateReadyJourneys } from './journeys';
import { requestHealthCheck } from './health-alerts';
import { processInboundMessage, type InboundOptions } from './replies';
import { MAX_INBOUND_ATTEMPTS } from './shopify-sync';
import { withRole, withWorkspace, type Pool, type Queryable } from './with-workspace';

/**
 * Real WhatsApp numbers on the Meta Cloud API (doc 07 §3, FR-WA-001…). A number is connected with
 * its WABA id, phone number id and a long-lived access token; the token goes into the credential
 * vault (provider `meta_cloud`, purpose `system_user_token`) and never leaves the server.
 * Embedded Signup will create the same rows once Meta approves the app.
 *
 * Webhooks: ingress verifies and routes each message/status/update into inbound_events
 * (provider meta_whatsapp); `processWhatsAppEvents` applies them as actor `system`.
 */
interface Actor {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
}

const sys = (workspaceId: string) => ({ workspaceId, actorType: 'system' as const });
const isUuid = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);

export interface ConnectMetaInput {
  wabaId: string;
  phoneNumberId: string;
  accessToken: string;
  /** From the number check (MetaCloudWhatsAppProvider.describeNumber) made before saving. */
  phoneE164: string;
  verifiedName: string;
  qualityRating?: string;
  messagingLimitTier?: string;
  /** Embedded Signup: how it was connected, the two-step PIN set, the business portfolio. */
  method?: 'manual' | 'embedded_signup' | 'coexistence';
  pin?: string;
  businessId?: string | null;
}

const META_ID = /^\d{5,30}$/;

export function validateMetaIds(input: { wabaId: string; phoneNumberId: string; accessToken: string }): string | null {
  if (!META_ID.test(input.wabaId.trim())) return 'The WhatsApp Business Account ID is a long number from Meta Business settings.';
  if (!META_ID.test(input.phoneNumberId.trim())) return 'The phone number ID is a long number shown under WhatsApp → API setup.';
  if (input.wabaId.trim() === input.phoneNumberId.trim()) return 'The account ID and the phone number ID are different numbers. Check both.';
  if (input.accessToken.trim().length < 50 || /\s/.test(input.accessToken.trim())) return 'That access token looks incomplete. Copy the whole token.';
  return null;
}

export async function connectMetaWhatsApp(pool: Pool, vault: CredentialVault, actor: Actor, input: ConnectMetaInput): Promise<ChannelAccount> {
  assertCan(actor.role, 'channels.manage');
  const wabaId = input.wabaId.trim();
  const phoneNumberId = input.phoneNumberId.trim();
  return withWorkspace(pool, { workspaceId: actor.workspaceId, userId: actor.userId, actorType: 'user' }, async (db) => {
    const mine = await db.query(`select 1 from channel_accounts where phone_number_id = $1 and status <> 'disconnected'`, [phoneNumberId]);
    if (mine.rowCount) throw new ChannelError('exists', 'This number is already connected here.');
    const cred = await vault.store(db, actor.workspaceId, { provider: 'meta_cloud', purpose: 'system_user_token', secret: input.accessToken.trim() });
    const pin = input.pin ? await vault.store(db, actor.workspaceId, { provider: 'meta_cloud', purpose: 'two_step_pin', secret: input.pin }) : null;
    const method = input.method ?? 'manual';
    const coex = method === 'coexistence';
    let id: string;
    try {
      const r = await db.query<{ id: string }>(
        `insert into channel_accounts (workspace_id, channel, provider, display_name, status, credential_id, whatsapp_billing_mode,
                                       waba_id, phone_number_id, phone_e164, quality_rating, messaging_limit_tier, throughput_mps,
                                       connected_at, last_health_check_at, config, onboarding_method, coexistence, pin_credential_id,
                                       business_portfolio_id, app_sync_due_at, contacts_sync_status, history_sync_status)
         values ($1, 'whatsapp', 'meta_cloud', $2, 'active', $3, 'merchant_direct_meta', $4, $5, $6, $7, $8, $9, now(), now(), '{}', $10, $11, $12, $13,
                 case when $11 then now() + interval '${COEXISTENCE_SYNC_HOURS} hours' end,
                 case when $11 then 'pending' end, case when $11 then 'pending' end)
         returning id`,
        [actor.workspaceId, (input.verifiedName || input.phoneE164 || 'WhatsApp number').slice(0, 120), cred.id, wabaId, phoneNumberId,
         input.phoneE164 || null, input.qualityRating ?? null, input.messagingLimitTier ?? null, coex ? COEXISTENCE_THROUGHPUT_MPS : 80,
         method, coex, pin?.id ?? null, input.businessId ?? null],
      );
      id = r.rows[0]!.id;
    } catch (err) {
      if ((err as { code?: string }).code === '23505') throw new ChannelError('exists', 'This WhatsApp number is already connected to a workspace.');
      throw err;
    }
    await db.query(
      `insert into audit_logs (workspace_id, actor_type, actor_id, actor_label, action, target_type, target_id, after)
       values ($1, 'user', $2, (select email::text from users where id = $2), 'channel.whatsapp_connected', 'channel_accounts', $3, $4)`,
      [actor.workspaceId, actor.userId, id, { phone: input.phoneE164, waba_id: wabaId, phone_number_id: phoneNumberId, method }],
    );
    const a = await channelAccountById(db, id);
    if (!a) throw new ChannelError('not_found', 'Connection failed.');
    return a;
  });
}

/** Disconnect a number: sending stops, its token is revoked, history stays. */
export async function disconnectChannel(pool: Pool, vault: CredentialVault, actor: Actor, id: string): Promise<void> {
  assertCan(actor.role, 'channels.manage');
  if (!isUuid(id)) throw new ChannelError('not_found', 'Number not found.');
  await withWorkspace(pool, { workspaceId: actor.workspaceId, userId: actor.userId, actorType: 'user' }, async (db) => {
    const r = await db.query<{ credential_id: string | null; pin_credential_id: string | null; phone_e164: string | null; provider: string }>(
      `update channel_accounts set status = 'disconnected', updated_at = now(),
              contacts_sync_status = case when contacts_sync_status = 'pending' then 'expired' else contacts_sync_status end,
              history_sync_status = case when history_sync_status = 'pending' then 'expired' else history_sync_status end
        where id = $1 and status <> 'disconnected'
       returning credential_id, pin_credential_id, phone_e164, provider`,
      [id],
    );
    const row = r.rows[0];
    if (!row) throw new ChannelError('not_found', 'Number not found.');
    if (row.credential_id) await vault.revoke(db, row.credential_id);
    if (row.pin_credential_id) await vault.revoke(db, row.pin_credential_id);
    await db.query(
      `insert into audit_logs (workspace_id, actor_type, actor_id, actor_label, action, target_type, target_id, after)
       values ($1, 'user', $2, (select email::text from users where id = $2), 'channel.disconnected', 'channel_accounts', $3, $4)`,
      [actor.workspaceId, actor.userId, id, { phone: row.phone_e164, provider: row.provider }],
    );
  });
}

export interface WhatsAppSendAccount {
  id: string;
  provider: string;
  wabaId: string | null;
  phoneNumberId: string | null;
  /** Decrypted access token; null for the sandbox. Keep it in memory only for the current run. */
  token: string | null;
  /**
   * Marketing templates: Marketing Messages API (default) or the plain Cloud API. This is the
   * route in force: a stored 'cloud_api' turns into 'mm_api' once Meta no longer allows it for
   * this number (effectiveMarketingRoute).
   */
  marketingRoute: 'mm_api' | 'cloud_api';
}

/** The channel account a queued message goes out through. */
export async function channelAccountForMessage(pool: Pool, workspaceId: string, messageId: string): Promise<string | null> {
  if (!isUuid(messageId)) return null;
  return withWorkspace(pool, sys(workspaceId), async (db) => {
    const r = await db.query<{ channel_account_id: string }>(`select channel_account_id from messages where id = $1 limit 1`, [messageId]);
    return r.rows[0]?.channel_account_id ?? null;
  });
}

/** An account and its token by id (template submission, health checks). */
export async function sendAccount(pool: Pool, vault: CredentialVault, workspaceId: string, accountId: string, now = new Date()): Promise<WhatsAppSendAccount | null> {
  if (!isUuid(accountId)) return null;
  return withWorkspace(pool, sys(workspaceId), (db) => accountWithToken(db, vault, workspaceId, accountId, now));
}

async function accountWithToken(db: Queryable, vault: CredentialVault, workspaceId: string, id: string, now = new Date()): Promise<WhatsAppSendAccount | null> {
  const a = await db.query<{ id: string; provider: string; waba_id: string | null; phone_number_id: string | null; credential_id: string | null; marketing_route: 'mm_api' | 'cloud_api'; since: Date | null }>(
    `select id, provider, waba_id, phone_number_id, credential_id, marketing_route, coalesce(connected_at, created_at) as since
       from channel_accounts where id = $1`,
    [id],
  );
  const acc = a.rows[0];
  if (!acc) return null;
  let token: string | null = null;
  if (acc.credential_id) {
    try {
      token = await vault.use(db, workspaceId, acc.credential_id, async (s) => s.toString('utf8'));
    } catch {
      token = null;
    }
  }
  return { id: acc.id, provider: acc.provider, wabaId: acc.waba_id, phoneNumberId: acc.phone_number_id, token, marketingRoute: effectiveMarketingRoute(acc.marketing_route, acc.since, now) };
}

/** Record a health check result (quality, limit, status). */
export async function recordChannelHealth(
  pool: Pool,
  workspaceId: string,
  accountId: string,
  h:
    | { status: string; qualityRating?: string; messagingLimitTier?: string; throughputMps?: number; billingCurrency?: string }
    | { error: string },
): Promise<void> {
  await withWorkspace(pool, sys(workspaceId), async (db) => {
    if ('error' in h) {
      await db.query(
        `update channel_accounts set status = case when $2 = 'auth_expired' then 'error' else status end,
                config = config || jsonb_build_object('last_error', $2::text), last_health_check_at = now() where id = $1`,
        [accountId, h.error],
      );
      return;
    }
    const restricted = /RESTRICT|FLAGGED|BANNED|DISABLED/i.test(h.status);
    await db.query(
      `update channel_accounts set quality_rating = coalesce($2, quality_rating), messaging_limit_tier = coalesce($3, messaging_limit_tier),
              throughput_mps = coalesce($4, throughput_mps), last_health_check_at = now(),
              status = case when status = 'disconnected' then status when $5 then 'restricted' else 'active' end,
              billing_currency = coalesce($6, billing_currency),
              billing_checked_at = case when $6::text is null then billing_checked_at else now() end,
              config = config - 'last_error'
        where id = $1`,
      [accountId, h.qualityRating ?? null, h.messagingLimitTier ?? null, h.throughputMps ?? null, restricted,
       h.billingCurrency && /^[A-Z]{3}$/.test(h.billingCurrency) ? h.billingCurrency : null],
    );
  });
}

/** Apply template statuses fetched from Meta (sync button, or a periodic pass). */
export async function applyTemplateStatuses(
  pool: Pool,
  workspaceId: string,
  accountId: string,
  items: Array<{ externalTemplateId: string; name: string; language: string; status: string; reason?: string; category?: string }>,
): Promise<number> {
  return withWorkspace(pool, sys(workspaceId), async (db) => {
    let n = 0;
    for (const it of items) {
      const r = await db.query<{ id: string }>(
        `select id from templates where channel_account_id = $1 and (external_template_id = $2 or (name = $3 and language = $4)) limit 1`,
        [accountId, it.externalTemplateId, it.name, it.language],
      );
      const id = r.rows[0]?.id;
      if (id && (await setTemplateStatus(db, id, it.externalTemplateId, it.status, it.reason))) n++;
      // Meta's category decides the route (marketing → Marketing Messages API).
      const cat = it.category?.toLowerCase();
      if (id && cat && ['marketing', 'utility', 'authentication'].includes(cat))
        await db.query(`update templates set category = $2, updated_at = now() where id = $1 and category is distinct from $2`, [id, cat]);
    }
    if (n) await activateReadyJourneys(db, workspaceId);
    return n;
  });
}

async function setTemplateStatus(db: Queryable, templateId: string, externalId: string, metaStatus: string, reason?: string): Promise<boolean> {
  const status = metaTemplateStatus(metaStatus);
  const r = await db.query<{ current_version_id: string | null }>(
    `update templates set status = $2, external_template_id = coalesce(external_template_id, $3),
            rejection_reason = case when $2 = 'rejected' then $4 else null end, last_synced_at = now(), updated_at = now()
      where id = $1 and (status is distinct from $2 or (status = 'rejected' and rejection_reason is distinct from $4))
      returning current_version_id`,
    [templateId, status, externalId, reason ? humanReason(reason) : status === 'rejected' ? 'WhatsApp rejected this template.' : null],
  );
  const row = r.rows[0];
  if (!row) return false;
  if (row.current_version_id && ['approved', 'rejected'].includes(status)) {
    await db.query(
      `update template_versions set status = $2, provider_template_ref = coalesce(provider_template_ref, $3),
              category = coalesce(category, requested_category), decided_at = coalesce(decided_at, now())
        where id = $1 and status = 'submitted'`,
      [row.current_version_id, status, externalId],
    );
  }
  return true;
}

const REASONS: Record<string, string> = {
  INVALID_FORMAT: 'WhatsApp said the format is not valid (check variables and buttons).',
  ABUSIVE_CONTENT: 'WhatsApp flagged the content as not allowed.',
  INCORRECT_CATEGORY: 'WhatsApp thinks the category is wrong (for example, a promotion marked as utility).',
  PROMOTIONAL: 'WhatsApp found promotional content in a non-marketing template.',
  TAG_CONTENT_MISMATCH: 'The content does not match the category chosen.',
  SCAM: 'WhatsApp flagged the content as possibly misleading.',
};
const humanReason = (r: string) => REASONS[r.toUpperCase()] ?? `WhatsApp rejected this template (${r.toLowerCase().replace(/_/g, ' ')}).`;

// ---------------------------------------------------------------------------
// Webhook processing
// ---------------------------------------------------------------------------

export interface WhatsAppProcessSummary {
  processed: number;
  ignored: number;
  failed: number;
}

const PENDING = `provider = 'meta_whatsapp' and (status = 'received' or (status = 'failed' and attempts < ${MAX_INBOUND_ATTEMPTS}
  and coalesce(processed_at, received_at) <= now() - make_interval(mins => attempts * attempts)))`;

/**
 * Process pending Meta webhook slices of one workspace, oldest first. Each handler is idempotent
 * (statuses only move forward, inbound messages dedupe on the provider id), so an event that is
 * applied but not marked (worker died) is safely applied again.
 */
export async function processWhatsAppEvents(pool: Pool, workspaceId: string, limit = 200, opts: InboundOptions = {}): Promise<WhatsAppProcessSummary> {
  const sum: WhatsAppProcessSummary = { processed: 0, ignored: 0, failed: 0 };
  let linkEvents = 0;
  const events = await withWorkspace(pool, sys(workspaceId), (db) =>
    db.query<{ id: string; topic: string; external_account_id: string; payload: unknown; attempts: number }>(
      // Call webhooks are applied by the inbox's own poll within seconds; the worker takes what is left.
      `select id, topic, external_account_id, payload, attempts from inbound_events where ${PENDING}
          and not (topic = 'calls' and received_at > now() - interval '5 seconds') order by received_at, id limit $1`,
      [Math.min(Math.max(limit, 1), 1000)],
    ),
  );
  for (const ev of events.rows) {
    let status: 'processed' | 'ignored' | 'failed' = 'processed';
    let note: string | null = null;
    try {
      const parsed = parseMetaSlice(ev.payload);
      if (!parsed.length && isGroupSlice(ev.payload)) {
        // WhatsApp Groups (H3): lifecycle, participants, settings, group messages and statuses.
        const r = await applyWaGroupEvents(pool, workspaceId, ev.external_account_id, parseGroupSlice(ev.payload));
        if (r === 'retry') {
          status = 'failed';
          note = 'group post not stored yet';
        } else if (r === 'ignored') status = 'ignored';
      } else if (!parsed.length) {
        // Coexistence: messages typed in the WhatsApp Business app, chat history, app contacts.
        const coex = await applyCoexistenceSlice(pool, workspaceId, ev.external_account_id, ev.payload, opts.hasher ? { hasher: opts.hasher } : {});
        if (coex.ignored) status = 'ignored';
      }
      for (const p of parsed) {
        if (p.kind === 'message_status') {
          await recordMessageStatus(pool, workspaceId, p);
        } else if (p.kind === 'inbound_message') {
          const acc = await accountByPhoneNumberId(pool, workspaceId, ev.external_account_id);
          if (!acc) {
            status = 'ignored';
            note = 'no connected number';
            continue;
          }
          await processInboundMessage(pool, workspaceId, {
            channelAccountId: acc,
            providerMessageId: p.providerMessageId,
            from: p.from,
            bsuid: p.bsuid ?? null,
            profileName: p.profileName ?? null,
            type: p.type,
            text: p.text ?? null,
            payload: p.buttonPayload ?? null,
            contextProviderMessageId: p.contextProviderMessageId ?? null,
            referral: p.referral ?? null,
            receivedAt: p.occurredAt,
            media: p.media ?? null,
            order: p.order ?? null,
            flowReply: p.flowReply ?? null,
          }, opts);
        } else if (p.kind === 'call_event' || p.kind === 'call_status' || p.kind === 'call_permission_reply') {
          const acc = await accountByPhoneNumberId(pool, workspaceId, ev.external_account_id);
          const hit = await applyCallWebhook(pool, workspaceId, acc, p);
          if (hit === 'retry') {
            status = 'failed';
            note = 'call not stored yet';
          } else if (!hit && status === 'processed') {
            status = 'ignored';
            note = 'call not found';
          }
        } else if (p.kind === 'template_status') {
          await withWorkspace(pool, sys(workspaceId), async (db) => {
            const t = await db.query<{ id: string }>(`select id from templates where external_template_id = $1`, [p.externalTemplateId]);
            let changed = false;
            for (const row of t.rows) changed = (await setTemplateStatus(db, row.id, p.externalTemplateId, p.status, p.reason)) || changed;
            // A journey from the setup wizard switches on once all its templates are approved.
            if (changed && metaTemplateStatus(p.status) === 'approved') await activateReadyJourneys(db, workspaceId);
            if (!t.rowCount) {
              status = 'ignored';
              note = 'template not found';
            }
          });
        } else if (p.kind === 'link_action') {
          // A6: Meta's link click / landing page view; stored once, mapped to our message below.
          const acc = await accountByPhoneNumberId(pool, workspaceId, ev.external_account_id);
          const fresh = await withWorkspace(pool, sys(workspaceId), (db) => recordLinkActionIn(db, workspaceId, acc, p));
          if (!fresh) {
            status = 'ignored';
            note = 'duplicate link event';
          } else linkEvents++;
        } else if (p.kind === 'payment_status') {
          const hit = await withWorkspace(pool, sys(workspaceId), (db) => applyPaymentWebhook(db, p));
          if (!hit) {
            status = 'ignored';
            note = 'payment request not found';
          }
        } else if (p.kind === 'flow_status') {
          const hit = await withWorkspace(pool, sys(workspaceId), (db) => applyFlowStatus(db, p));
          if (!hit) {
            status = 'ignored';
            note = 'form not found';
          }
        } else if (p.kind === 'template_category') {
          // Meta re-categorised a template: marketing ones must go to the Marketing Messages API.
          await withWorkspace(pool, sys(workspaceId), async (db) => {
            const t = await db.query(
              `update templates set category = $2, updated_at = now()
                where external_template_id = $1 and channel = 'whatsapp' and category is distinct from $2`,
              [p.externalTemplateId, p.category],
            );
            if (!t.rowCount) status = 'ignored';
          });
        } else if (p.kind === 'account_update' && p.field === 'marketing_messages') {
          await withWorkspace(pool, sys(workspaceId), (db) =>
            db.query(
              `update channel_accounts set mm_status = 'onboarded', mm_checked_at = now(), updated_at = now()
                where provider = 'meta_cloud' and waba_id = $1`,
              [ev.external_account_id],
            ),
          );
        } else if (p.kind === 'account_update') {
          await withWorkspace(pool, sys(workspaceId), (db) =>
            db.query(
              `update channel_accounts set
                  quality_rating = case when $2 = 'quality_rating' then $3 else quality_rating end,
                  messaging_limit_tier = case when $2 = 'messaging_limit' then $3 else messaging_limit_tier end,
                  status = case when status = 'disconnected' then status
                                when $2 = 'status' and $3 ~* 'RESTRICT|BANNED|DISABLED' then 'restricted'
                                when $2 = 'status' and $3 ~* 'REINSTATE|UNRESTRICT|VERIFIED' then 'active'
                                else status end,
                  updated_at = now()
                where provider = 'meta_cloud' and (phone_number_id = $1 or waba_id = $1)`,
              [ev.external_account_id, p.field, p.value],
            ),
          );
        }
        // F3: quality, limit, account and template changes raise health alerts within a minute.
        if (p.kind === 'account_update' || p.kind === 'template_status') await requestHealthCheck(pool, workspaceId);
      }
    } catch (err) {
      status = 'failed';
      note = err instanceof Error ? `error: ${err.message}` : 'error';
    }
    await withWorkspace(pool, sys(workspaceId), (db) =>
      db.query(
        `update inbound_events set status = $2::inbound_status, attempts = attempts + 1, processed_at = now(), last_error = $3 where id = $1`,
        [ev.id, status, note?.slice(0, 500) ?? null],
      ),
    );
    sum[status]++;
  }
  if (linkEvents) await mapLinkEvents(pool, workspaceId);
  return sum;
}

async function accountByPhoneNumberId(pool: Pool, workspaceId: string, phoneNumberId: string): Promise<string | null> {
  return withWorkspace(pool, sys(workspaceId), async (db) => {
    const r = await db.query<{ id: string }>(
      `select id from channel_accounts where phone_number_id = $1 order by (status = 'disconnected'), created_at desc limit 1`,
      [phoneNumberId],
    );
    return r.rows[0]?.id ?? null;
  });
}

export async function workspacesWithPendingWhatsApp(pool: Pool, limit = 200): Promise<string[]> {
  return withRole(pool, 'app_user', async (db) => {
    const r = await db.query<{ out_workspace_id: string }>(`select out_workspace_id from app.workspaces_with_pending_inbound('meta_whatsapp', $1)`, [limit]);
    return r.rows.map((x) => x.out_workspace_id);
  });
}

/** Connected Meta numbers across workspaces, for the periodic health and template check. */
export async function metaAccountsToCheck(pool: Pool, limit = 500): Promise<Array<{ workspaceId: string; accountId: string }>> {
  return withRole(pool, 'app_user', async (db) => {
    const r = await db.query<{ out_workspace_id: string; out_account_id: string }>(`select out_workspace_id, out_account_id from app.meta_accounts_to_check($1)`, [limit]);
    return r.rows.map((x) => ({ workspaceId: x.out_workspace_id, accountId: x.out_account_id }));
  });
}
