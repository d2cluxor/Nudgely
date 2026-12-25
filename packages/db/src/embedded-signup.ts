import { randomInt } from 'node:crypto';
import { assertCan, parseCoexSlice, type CoexEvent, type WorkspaceRole } from '@nudgely/core';
import { ProviderError } from '@nudgely/core/ports';
import type { ChannelAccount } from './channels';
import { prepareContact, upsertPrepared } from './contacts';
import type { CredentialVault } from './credentials';
import type { IdentityHasher } from './identity-hasher';
import { connectMetaWhatsApp, sendAccount } from './whatsapp';
import { withRole, withWorkspace, type Pool, type Queryable } from './with-workspace';

/**
 * Embedded Signup (BUILD-PLAN A9, doc 07 §3.3). The browser runs Meta's popup and hands us the
 * code (valid ~5 minutes) and the WABA / phone number ids. Here we swap the code for the
 * business token, subscribe our app to the WABA's webhooks, register a new number with a
 * two-step PIN (never a coexistence number: it is already registered), and save the number.
 *
 * Coexistence: the number keeps working in the WhatsApp Business app. Within 24 hours we must
 * ask Meta once each for the app's contacts and its chat history; they arrive by webhook
 * (smb_app_state_sync, history) and messages the brand types in the app arrive as
 * smb_message_echoes. All of it is shown in the inbox; none of it triggers journeys, AI replies
 * or opt-out keywords, and contacts from the app get no marketing consent.
 */
export class SignupError extends Error {
  constructor(
    public readonly code: 'invalid' | 'not_configured' | 'code_expired' | 'no_number' | 'meta_error' | 'exists',
    message: string,
  ) {
    super(message);
    this.name = 'SignupError';
  }
}

interface Actor {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
}

/** The Meta calls Embedded Signup needs (MetaCloudWhatsAppProvider implements them). */
export interface SignupMeta {
  exchangeCode(code: string): Promise<string>;
  subscribeWaba(token: string, wabaId: string): Promise<void>;
  registerNumber(token: string, phoneNumberId: string, pin: string): Promise<void>;
  wabaNumbers(token: string, wabaId: string): Promise<Array<{ id: string; phoneE164: string; verifiedName: string; onBizApp: boolean }>>;
  describeNumber(
    token: string,
    phoneNumberId: string,
  ): Promise<{ phoneE164: string; verifiedName: string; qualityRating?: string; messagingLimitTier?: string; status: string; onBizApp: boolean }>;
  requestAppSync(token: string, phoneNumberId: string, syncType: 'smb_app_state_sync' | 'history'): Promise<'requested' | 'already_requested'>;
}

export interface SignupInput {
  code: string;
  wabaId: string;
  phoneNumberId: string | null;
  businessId: string | null;
  /** The popup finished with FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING. */
  coexistence: boolean;
}

const META_ID = /^\d{5,30}$/;
const sys = (workspaceId: string) => ({ workspaceId, actorType: 'system' as const });
const isUuid = (v: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);

function metaMessage(err: unknown, what: string): SignupError {
  if (err instanceof SignupError) return err;
  if (err instanceof ProviderError) {
    if (err.providerCode === 'meta_app_not_configured')
      return new SignupError('not_configured', 'WhatsApp sign-up is not set up on this server yet (Meta app id and secret).');
    if (err.kind === 'auth_expired' || err.providerCode === '100')
      return new SignupError('code_expired', 'The Meta sign-in expired before we could finish. Click Connect again; it takes a minute.');
    return new SignupError('meta_error', `Meta did not ${what} (error ${err.providerCode ?? err.kind}). Try again, or contact us if it keeps happening.`);
  }
  return new SignupError('meta_error', `Something went wrong while we tried to ${what}. Try again.`);
}

async function withRetry<T>(fn: () => Promise<T>, tries = 3): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (err) {
      if (i >= tries || !(err instanceof ProviderError) || !err.retryable) throw err;
      await new Promise((r) => setTimeout(r, 300 * i));
    }
  }
}

export async function completeEmbeddedSignup(pool: Pool, vault: CredentialVault, actor: Actor, meta: SignupMeta, input: SignupInput): Promise<ChannelAccount> {
  assertCan(actor.role, 'channels.manage');
  const code = input.code.trim();
  if (!code || code.length > 2000 || /\s/.test(code)) throw new SignupError('invalid', 'Meta did not send a sign-in code. Click Connect again.');
  if (!META_ID.test(input.wabaId) || (input.phoneNumberId && !META_ID.test(input.phoneNumberId)))
    throw new SignupError('invalid', 'Meta sent ids we could not read. Click Connect again.');

  let token: string;
  try {
    token = await meta.exchangeCode(code);
  } catch (err) {
    throw metaMessage(err, 'confirm the sign-in');
  }

  // Coexistence finishes with only the WABA id: find the number that is on the app.
  let phoneNumberId = input.phoneNumberId;
  if (!phoneNumberId) {
    let numbers: Awaited<ReturnType<SignupMeta['wabaNumbers']>>;
    try {
      numbers = await withRetry(() => meta.wabaNumbers(token, input.wabaId));
    } catch (err) {
      throw metaMessage(err, 'list the numbers on your WhatsApp Business Account');
    }
    const onApp = numbers.filter((n) => n.onBizApp);
    const pick = input.coexistence ? (onApp.length === 1 ? onApp[0] : numbers.length === 1 ? numbers[0] : undefined) : numbers.length === 1 ? numbers[0] : undefined;
    if (!pick)
      throw new SignupError(
        'no_number',
        numbers.length ? 'Your WhatsApp Business Account has more than one number. Finish the Meta window with the number you want to use.' : 'No phone number was added in the Meta window. Click Connect again and add your number.',
      );
    phoneNumberId = pick.id;
  }

  const existing = await withWorkspace(pool, { workspaceId: actor.workspaceId, userId: actor.userId, actorType: 'user' }, (db) =>
    db.query(`select 1 from channel_accounts where phone_number_id = $1 and status <> 'disconnected'`, [phoneNumberId]),
  );
  if (existing.rowCount) throw new SignupError('exists', 'This number is already connected here.');

  let number: Awaited<ReturnType<SignupMeta['describeNumber']>>;
  try {
    number = await withRetry(() => meta.describeNumber(token, phoneNumberId!));
  } catch (err) {
    throw metaMessage(err, 'read your number');
  }
  const coexistence = input.coexistence || number.onBizApp;

  try {
    await withRetry(() => meta.subscribeWaba(token, input.wabaId));
  } catch (err) {
    throw metaMessage(err, 'connect your account to Nudgely');
  }
  let pin: string | undefined;
  if (!coexistence) {
    pin = String(randomInt(0, 1_000_000)).padStart(6, '0');
    try {
      await withRetry(() => meta.registerNumber(token, phoneNumberId!, pin!));
    } catch (err) {
      throw metaMessage(err, 'switch on your number for the Cloud API');
    }
  }

  try {
    return await connectMetaWhatsApp(pool, vault, actor, {
      wabaId: input.wabaId,
      phoneNumberId,
      accessToken: token,
      phoneE164: number.phoneE164,
      verifiedName: number.verifiedName,
      ...(number.qualityRating ? { qualityRating: number.qualityRating } : {}),
      ...(number.messagingLimitTier ? { messagingLimitTier: number.messagingLimitTier } : {}),
      method: coexistence ? 'coexistence' : 'embedded_signup',
      ...(pin ? { pin } : {}),
      businessId: input.businessId,
    });
  } catch (err) {
    if ((err as { code?: string }).code === 'exists') throw new SignupError('exists', (err as Error).message);
    throw err;
  }
}

/** Records an abandoned or failed popup in the audit log (nothing else is saved). */
export async function recordSignupAbandoned(pool: Pool, actor: Actor, outcome: { kind: 'cancel' | 'error'; detail: string }): Promise<void> {
  assertCan(actor.role, 'channels.manage');
  await withWorkspace(pool, { workspaceId: actor.workspaceId, userId: actor.userId, actorType: 'user' }, (db) =>
    db.query(
      `insert into audit_logs (workspace_id, actor_type, actor_id, actor_label, action, target_type, target_id, after)
       values ($1, 'user', $2, (select email::text from users where id = $2), $3, 'workspaces', $1, $4)`,
      [actor.workspaceId, actor.userId, outcome.kind === 'cancel' ? 'channel.signup_cancelled' : 'channel.signup_failed', { detail: outcome.detail.slice(0, 300) }],
    ),
  );
}

// ---------------------------------------------------------------------------
// Coexistence: asking for the app's contacts and history (worker, and right after signup)
// ---------------------------------------------------------------------------

export function coexistenceSyncsDue(pool: Pool, limit = 200): Promise<Array<{ workspaceId: string; accountId: string }>> {
  return withRole(pool, 'app_user', async (db) =>
    (await db.query<{ workspace_id: string; account_id: string }>(`select * from app.coexistence_syncs_due($1)`, [limit])).rows.map((r) => ({
      workspaceId: r.workspace_id,
      accountId: r.account_id,
    })),
  );
}

export async function requestCoexistenceSync(
  pool: Pool,
  vault: CredentialVault,
  workspaceId: string,
  accountId: string,
  meta: Pick<SignupMeta, 'requestAppSync'>,
  now = new Date(),
): Promise<{ contacts: string | null; history: string | null }> {
  if (!isUuid(accountId)) return { contacts: null, history: null };
  const row = await withWorkspace(pool, sys(workspaceId), async (db) =>
    (
      await db.query<{ contacts_sync_status: string | null; history_sync_status: string | null; app_sync_due_at: Date | null; status: string }>(
        `select contacts_sync_status, history_sync_status, app_sync_due_at, status from channel_accounts where id = $1 and coexistence`,
        [accountId],
      )
    ).rows[0],
  );
  if (!row) return { contacts: null, history: null };
  const set = async (col: 'contacts_sync_status' | 'history_sync_status', value: string, error: string | null = null) =>
    withWorkspace(pool, sys(workspaceId), (db) =>
      db.query(`update channel_accounts set ${col} = $2, app_sync_error = $3, updated_at = now() where id = $1 and ${col} = 'pending'`, [accountId, value, error]),
    );
  let contacts = row.contacts_sync_status;
  let history = row.history_sync_status;
  if (row.status === 'disconnected' || (row.app_sync_due_at && row.app_sync_due_at < now)) {
    if (contacts === 'pending') await set('contacts_sync_status', (contacts = 'expired'));
    if (history === 'pending') await set('history_sync_status', (history = 'expired'));
    return { contacts, history };
  }
  const acc = await sendAccount(pool, vault, workspaceId, accountId);
  if (!acc?.token || !acc.phoneNumberId) return { contacts, history };
  // Contacts first, then history (Meta's order).
  for (const [col, type] of [
    ['contacts_sync_status', 'smb_app_state_sync'],
    ['history_sync_status', 'history'],
  ] as const) {
    if ((col === 'contacts_sync_status' ? contacts : history) !== 'pending') continue;
    let value: string;
    let error: string | null = null;
    try {
      await meta.requestAppSync(acc.token, acc.phoneNumberId, type);
      value = 'requested';
    } catch (err) {
      if (err instanceof ProviderError && err.retryable) {
        await withWorkspace(pool, sys(workspaceId), (db) =>
          db.query(`update channel_accounts set app_sync_error = $2 where id = $1`, [accountId, `${type}: ${err.providerCode ?? err.kind} (will retry)`]),
        );
        break;
      }
      value = 'failed';
      error = `${type}: ${err instanceof ProviderError ? (err.providerCode ?? err.kind) : 'error'}`;
    }
    await set(col, value, error);
    if (col === 'contacts_sync_status') contacts = value;
    else history = value;
  }
  return { contacts, history };
}

// ---------------------------------------------------------------------------
// Coexistence webhooks: messages typed in the app, chat history, the app's contacts
// ---------------------------------------------------------------------------

async function contactFor(db: Queryable, workspaceId: string, phone: string, hasher: IdentityHasher | undefined, name: string | null): Promise<{ id: string | null; created: boolean }> {
  const r = await db.query<{ id: string; first_name: string | null }>(
    `select id, first_name from contacts where phone_e164 = $1 and deleted_at is null and pseudonymised_at is null order by created_at limit 1`,
    [phone],
  );
  const found = r.rows[0];
  if (found) {
    if (name && !found.first_name) {
      const [first, ...rest] = name.split(/\s+/);
      await db.query(`update contacts set first_name = $2, last_name = coalesce(last_name, $3), updated_at = now() where id = $1 and first_name is null`, [
        found.id,
        first?.slice(0, 80) ?? null,
        rest.join(' ').slice(0, 80) || null,
      ]);
    }
    return { id: found.id, created: false };
  }
  if (!hasher) return { id: null, created: false };
  const [first, ...rest] = (name ?? '').split(/\s+/).filter(Boolean);
  const p = await prepareContact(hasher, workspaceId, {
    phone,
    firstName: first ?? null,
    lastName: rest.join(' ') || null,
    source: 'whatsapp_business_app',
    tags: ['whatsapp-app'],
  });
  if (!p.ok) return { id: null, created: false };
  const u = await upsertPrepared(db, workspaceId, p);
  return { id: u.contactId, created: u.created };
}

/** Applies coexistence events from one routed slice. Returns how much was imported. */
export async function applyCoexistenceSlice(
  pool: Pool,
  workspaceId: string,
  phoneNumberId: string,
  slice: unknown,
  opts: { hasher?: IdentityHasher } = {},
): Promise<{ applied: number; ignored: boolean }> {
  const events: CoexEvent[] = parseCoexSlice(slice);
  if (!events.length) return { applied: 0, ignored: true };
  return withWorkspace(pool, sys(workspaceId), async (db) => {
    const a = await db.query<{ id: string }>(
      `select id from channel_accounts where phone_number_id = $1 order by (status = 'disconnected'), created_at desc limit 1`,
      [phoneNumberId],
    );
    const accountId = a.rows[0]?.id;
    if (!accountId) return { applied: 0, ignored: true };
    let applied = 0;
    let messages = 0;
    let contacts = 0;
    const outbound = async (contactId: string | null, to: string, m: { providerMessageId: string; occurredAt: Date; type: string; text: string | null; status?: string | null }, kind: 'app_echo' | 'app_history') => {
      const status = m.status === 'read' || m.status === 'delivered' ? m.status : 'sent';
      const r = await db.query(
        `insert into messages (workspace_id, channel, channel_account_id, contact_id, to_address, purpose, idempotency_key, status,
                               pricing_category, billable, provider_message_id, sent_at, rendered)
         select $1, 'whatsapp', $2, $3, $4, 'service', $5, $6::message_status, 'service', false, $7, $8, $9
          where not exists (select 1 from messages where workspace_id = $1 and idempotency_key = $5)`,
        [workspaceId, accountId, contactId, to, `app:${m.providerMessageId}`, status, m.providerMessageId, m.occurredAt, { kind, text: m.text, type: m.type }],
      );
      return r.rowCount ?? 0;
    };
    for (const ev of events) {
      if (ev.kind === 'echo') {
        const c = await contactFor(db, workspaceId, ev.to, opts.hasher, null);
        if (c.created) contacts++;
        const n = await outbound(c.id, ev.to, ev, 'app_echo');
        applied += n;
        // Someone is chatting from the app: the AI assistant stays quiet in this chat for 2 hours.
        if (n && c.id)
          await db.query(
            `insert into ai_chat_state (workspace_id, contact_id, paused_until, handoff_reason, updated_at)
             values ($1, $2, greatest(now(), $3::timestamptz) + interval '2 hours', 'replied from the WhatsApp Business app', now())
             on conflict (workspace_id, contact_id) do update
               set paused_until = greatest(coalesce(ai_chat_state.paused_until, now()), excluded.paused_until),
                   handoff_reason = coalesce(ai_chat_state.handoff_reason, excluded.handoff_reason), updated_at = now()`,
            [workspaceId, c.id, ev.occurredAt],
          );
      } else if (ev.kind === 'history') {
        for (const t of ev.threads) {
          const c = await contactFor(db, workspaceId, t.customer, opts.hasher, null);
          if (c.created) contacts++;
          for (const m of t.messages) {
            if (m.fromBusiness) {
              messages += await outbound(c.id, t.customer, m, 'app_history');
            } else {
              const r = await db.query(
                `insert into inbound_messages (workspace_id, channel_account_id, contact_id, from_address, provider_message_id, message_type,
                                               body, payload, intent, received_at)
                 values ($1, $2, $3, $4, $5, $6, $7, '{"imported":"app_history"}', $8, $9)
                 on conflict (workspace_id, channel_account_id, provider_message_id) do nothing`,
                [workspaceId, accountId, c.id, t.customer, m.providerMessageId, m.type, m.text, m.text ? 'free_text' : 'other', m.occurredAt],
              );
              messages += r.rowCount ?? 0;
            }
          }
        }
        applied += messages;
        await db.query(
          `update channel_accounts set
              history_sync_status = case when $2::int >= 100 then 'done' else 'importing' end,
              history_progress = greatest(coalesce(history_progress, 0), coalesce($2::int, history_progress, 0)),
              app_messages_imported = app_messages_imported + $3, updated_at = now()
            where id = $1 and history_sync_status not in ('declined')`,
          [accountId, ev.progress === null ? null : Math.round(ev.progress), messages],
        );
      } else if (ev.kind === 'history_declined') {
        await db.query(`update channel_accounts set history_sync_status = 'declined', updated_at = now() where id = $1`, [accountId]);
        applied++;
      } else if (ev.kind === 'contact' && ev.action === 'add') {
        const c = await contactFor(db, workspaceId, ev.phone, opts.hasher, ev.fullName ?? ev.firstName);
        if (c.created) contacts++;
        if (c.id) applied++;
      }
      // A contact removed in the app stays in Nudgely (its history and consent records matter).
    }
    if (contacts || events.some((e) => e.kind === 'contact'))
      await db.query(
        `update channel_accounts set app_contacts_imported = app_contacts_imported + $2,
                contacts_sync_status = case when contacts_sync_status in ('pending', 'requested') then 'done' else contacts_sync_status end,
                updated_at = now()
          where id = $1`,
        [accountId, contacts],
      );
    return { applied, ignored: applied === 0 };
  });
}
