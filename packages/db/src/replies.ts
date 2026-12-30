import {
  AUTO_REPLY_ACTIONS,
  AUTO_REPLY_MAX,
  DEFAULT_KEYWORD_RULES,
  assertCan,
  autoReplySettings,
  autoReplyText,
  can,
  classifyInbound,
  maskPhone,
  normaliseKeyword,
  normalizePhone,
  validKeywordPattern,
  type InboundIntent,
  type KeywordAction,
  type KeywordMatch,
  type KeywordRule,
  type WorkspaceRole,
  checkOutgoingMedia,
  parseInteractive,
  cartTotal,
  type InboundOrder,
} from '@nudgely/core';
import type { AdReferral } from '@nudgely/core/ports';
import { prepareAdContact, recordAdClick } from './ads';
import { autoAssignConversation } from './team-inbox';
import { queuePushForInbound } from './push';
import { queueAiTask } from './ai';
import { exitContactEnrollments, routeJourneyReply } from './journeys';
import { attachSimulatedMedia, recordInboundMedia } from './media';
import { applyEntryPoint, matchEntryPoint, prepareEntryContact, type EntryOutcome } from './entry-points';
import type { IdentityHasher } from './identity-hasher';
import { handleMenuInbound, type MenuOutcome } from './chat-menu';
import { applyFormReply, latestFormSentTo, prepareFormReply } from './forms';
import { confirmPopupOptIn } from './popups';
import { startQuizByKeyword } from './quizzes';
import { handleReviewForm, handleReviewInbound } from './reviews';
import { handleSubscriptionInbound } from './subscriptions';
import { withWorkspace, type Pool, type Queryable } from './with-workspace';

/**
 * Minimal inbound processing (FR-INB-001..005, FR-CNS-007, doc 07 §4). One function handles a
 * parsed inbound WhatsApp message, whichever way it arrived (Meta webhook later; the sandbox's
 * "simulate a reply" now): store it, link it to the contact and the message it answers, and apply
 * opt-out / opt-in keywords to the consent ledger. Withdrawal takes effect at once; queued
 * campaign messages are re-checked by the send-time gate.
 */
export class ReplyError extends Error {
  constructor(
    public readonly code: 'invalid' | 'exists' | 'not_found',
    message: string,
  ) {
    super(message);
    this.name = 'ReplyError';
  }
}

interface Actor {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
}
const ctx = (a: Actor) => ({ workspaceId: a.workspaceId, userId: a.userId, actorType: 'user' as const });
const isUuid = (v: unknown): v is string =>
  typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);

export interface InboundMessage {
  channelAccountId: string;
  providerMessageId: string;
  /** Sender in E.164; null when WhatsApp sent only the customer's business-scoped user id. */
  from: string | null;
  /** Business-scoped user id (BSUID), when WhatsApp sends one. */
  bsuid?: string | null;
  /** The customer's WhatsApp profile name (names a contact created from a link or QR code). */
  profileName?: string | null;
  type: string;
  text?: string | null;
  payload?: string | null;
  /** Provider id of the outbound message this replies to (button replies carry it). */
  contextProviderMessageId?: string | null;
  /** The chat started from a Click-to-WhatsApp ad. */
  referral?: AdReferral | null;
  receivedAt: Date;
  /** A photo, video, voice note, sticker or document, to download later by its media id. */
  media?: { kind: string; id: string; mime?: string | null; filename?: string | null; sha256?: string | null; voice?: boolean } | null;
  /** A cart sent from the WhatsApp catalog. */
  order?: InboundOrder | null;
  /** A filled-in form (WhatsApp Flow): Meta's response_json. */
  flowReply?: { responseJson: string } | null;
  /** The test number only: a file the simulated customer sent, stored directly. */
  simulatedFile?: { bytes: Uint8Array; name?: string | null } | null;
}

export interface InboundResult {
  duplicate: boolean;
  intent: InboundIntent;
  action: KeywordAction | null;
  contactId: string | null;
  consentChanged: boolean;
  /** Set when the reply answered a journey waiting for it. */
  journey?: { enrollmentId: string; choice: string } | null;
  /** A confirmation reply was queued (sent by the worker within a minute). */
  confirmationQueued?: boolean;
  /** Journeys ended because of an opt-out. */
  journeysEnded?: number;
  /** The AI assistant will consider answering this message. */
  aiQueued?: boolean;
  /** The chat menu opened, or answered a menu choice. */
  menu?: MenuOutcome;
  /** A received file waits for the worker to download it. */
  mediaPending?: boolean;
  /** The message came from a link, QR code or the website button. */
  entryPoint?: EntryOutcome | null;
  /** A form submission was stored (and applied to the contact). */
  form?: { formId: string; responseId: string | null; optedIn: boolean; thankYouQueued: boolean } | null;
}

export interface InboundOptions {
  /** Needed to create a contact for a new customer who wrote via a link or QR code. */
  hasher?: IdentityHasher;
}

async function activeRules(db: Queryable): Promise<KeywordRule[]> {
  const r = await db.query<{ match_type: KeywordMatch; pattern: string; action: KeywordAction; is_active: boolean; is_default: boolean }>(
    `select match_type, pattern::text, action, is_active, is_default from inbound_keyword_rules where channel = 'whatsapp'`,
  );
  const off = new Set(r.rows.filter((x) => !x.is_active).map((x) => normaliseKeyword(x.pattern)));
  const custom = r.rows.filter((x) => x.is_active).map((x) => ({ matchType: x.match_type, pattern: x.pattern, action: x.action }));
  return [...DEFAULT_KEYWORD_RULES.filter((d) => !off.has(normaliseKeyword(d.pattern))), ...custom];
}

/** Process one inbound message as actor `system`. Idempotent per provider message id. */
/** Compact cart for storage (inbound_messages.payload.order and the domain event). */
function orderPayload(o: InboundOrder) {
  return {
    catalog_id: o.catalogId,
    ...(o.text ? { text: o.text } : {}),
    items: o.items.map((i) => ({ retailer_id: i.retailerId, quantity: i.quantity, item_price: i.itemPrice, currency: i.currency })),
  };
}

export async function processInboundMessage(pool: Pool, workspaceId: string, msg: InboundMessage, opts: InboundOptions = {}): Promise<InboundResult> {
  const phoneOk = msg.from !== null && /^\+[1-9]\d{6,14}$/.test(msg.from);
  const bsuid = msg.bsuid && /^[A-Za-z0-9._:-]{4,128}$/.test(msg.bsuid) ? msg.bsuid : null;
  if (!isUuid(msg.channelAccountId) || (msg.from !== null && !phoneOk) || (!phoneOk && !bsuid) || !msg.providerMessageId)
    throw new ReplyError('invalid', 'Malformed inbound message.');
  // Hashing needs the workspace key, so it happens before the transaction (only for "(ref: …)").
  const prepared = await prepareEntryContact(opts.hasher, workspaceId, { text: msg.text ?? null, from: phoneOk ? msg.from : null, profileName: msg.profileName ?? null });
  const formPrepared = msg.flowReply ? await prepareFormReply(opts.hasher, workspaceId, msg.flowReply.responseJson) : null;
  const adPrepared = prepared
    ? null
    : await prepareAdContact(opts.hasher, workspaceId, { from: phoneOk ? msg.from : null, profileName: msg.profileName ?? null, referral: msg.referral ?? null });
  return withWorkspace(pool, { workspaceId, actorType: 'system' }, async (db) => {
    const rules = await activeRules(db);
    // A form submission is not a keyword or a question (its text is just "Sent").
    const cls = msg.flowReply
      ? { intent: 'other' as InboundIntent, action: null, matched: null }
      : classifyInbound({ type: msg.type, text: msg.text, payload: msg.payload }, rules);
    // Match on the phone first, then on the BSUID (a customer who switched to a WhatsApp
    // username keeps their contact). A phone match learns the BSUID for next time.
    const contact = await db.query<{ id: string; phone_e164: string | null; whatsapp_bsuid: string | null }>(
      `select id, phone_e164, whatsapp_bsuid from contacts
        where deleted_at is null and pseudonymised_at is null
          and (phone_e164 = $1 or ($2::text is not null and whatsapp_bsuid = $2))
        order by (phone_e164 = $1) desc nulls last, created_at limit 1`,
      [phoneOk ? msg.from : null, bsuid],
    );
    let contactId = contact.rows[0]?.id ?? null;
    const replyTo = phoneOk ? msg.from : (contact.rows[0]?.phone_e164 ?? null);
    if (contactId && bsuid && !contact.rows[0]?.whatsapp_bsuid)
      await db.query(
        `update contacts set whatsapp_bsuid = $2, updated_at = now()
          where id = $1 and whatsapp_bsuid is null
            and not exists (select 1 from contacts o where o.whatsapp_bsuid = $2 and o.deleted_at is null and o.id <> $1)`,
        [contactId, bsuid],
      );
    // A duplicate webhook must not add a second file row: check before recording the media.
    const seen = await db.query(`select 1 from inbound_messages where channel_account_id = $1 and provider_message_id = $2`, [
      msg.channelAccountId,
      msg.providerMessageId,
    ]);
    if (seen.rowCount) return { duplicate: true, intent: cls.intent, action: cls.action, contactId, consentChanged: false };
    const mediaFileId = msg.media ? await recordInboundMedia(db, workspaceId, { contactId, channelAccountId: msg.channelAccountId, media: msg.media }) : null;
    const ins = await db.query<{ id: string }>(
      `insert into inbound_messages (workspace_id, channel_account_id, contact_id, from_address, provider_message_id, message_type,
                                     body, payload, context_provider_message_id, intent, received_at, media_file_id)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
       on conflict (workspace_id, channel_account_id, provider_message_id) do nothing
       returning id`,
      [workspaceId, msg.channelAccountId, contactId, phoneOk ? msg.from : bsuid ? `bsuid:${bsuid}` : null, msg.providerMessageId, msg.type.slice(0, 32), msg.text?.slice(0, 4096) ?? null,
       { ...(msg.payload ? { button_payload: msg.payload.slice(0, 256) } : {}), ...(cls.matched ? { keyword: cls.matched } : {}),
         ...(msg.order ? { order: orderPayload(msg.order) } : {}) },
       msg.contextProviderMessageId ?? null, cls.intent, msg.receivedAt, mediaFileId],
    );
    const id = ins.rows[0]?.id;
    if (!id) return { duplicate: true, intent: cls.intent, action: cls.action, contactId, consentChanged: false };
    // A message from a link, QR code or the website button: create the contact if new, tag
    // them, and record the opt-in when the entry point subscribes and their words ask for it.
    let entryPoint: EntryOutcome | null = null;
    const entry = await matchEntryPoint(db, msg.text, msg.channelAccountId);
    if (entry && msg.text) {
      entryPoint = await applyEntryPoint(db, workspaceId, {
        match: entry, contactId, prepared, inboundId: id, providerMessageId: msg.providerMessageId, text: msg.text, receivedAt: msg.receivedAt,
      });
      if (!contactId && entryPoint.contactId) {
        contactId = entryPoint.contactId;
        if (mediaFileId) await db.query(`update media_files set contact_id = $2 where id = $1 and contact_id is null`, [mediaFileId, contactId]);
      }
    }
    // A chat from a Click-to-WhatsApp ad: keep the click (and create the contact if new).
    if (msg.referral) {
      const ad = await recordAdClick(db, workspaceId, {
        contactId, prepared: adPrepared, channelAccountId: msg.channelAccountId, inboundId: id, referral: msg.referral, receivedAt: msg.receivedAt,
      });
      if (!contactId && ad.contactId) {
        contactId = ad.contactId;
        if (mediaFileId) await db.query(`update media_files set contact_id = $2 where id = $1 and contact_id is null`, [mediaFileId, contactId]);
      }
    }
    let form: Awaited<ReturnType<typeof applyFormReply>> = null;
    if (msg.flowReply)
      form = await applyFormReply(db, workspaceId, {
        inboundId: id, contactId, channelAccountId: msg.channelAccountId, responseJson: msg.flowReply.responseJson,
        contextProviderMessageId: msg.contextProviderMessageId ?? null, to: replyTo, receivedAt: msg.receivedAt,
        providerMessageId: msg.providerMessageId, ...(formPrepared ? { prepared: formPrepared } : {}),
      });
    // G7: a reply to a pop-up's double opt-in message confirms the WhatsApp sign-up.
    let popupConfirmed = false;
    if (contactId && msg.contextProviderMessageId && !cls.action && !msg.flowReply)
      popupConfirmed = await confirmPopupOptIn(db, workspaceId, {
        contactId, contextProviderMessageId: msg.contextProviderMessageId, text: msg.text ?? null,
        tapped: msg.type === 'button' || msg.type === 'interactive' || Boolean(msg.payload),
        inboundId: id, providerMessageId: msg.providerMessageId, receivedAt: msg.receivedAt,
      });
    if (msg.simulatedFile)
      await attachSimulatedMedia(db, workspaceId, { inboundId: id, contactId, channelAccountId: msg.channelAccountId, ...msg.simulatedFile });

    // A reply to one of our messages is a touch (reporting only; attribution uses clicks).
    if (contactId && msg.contextProviderMessageId) {
      await db.query(
        `insert into attribution_touches (workspace_id, contact_id, channel, touch_type, message_id, message_created_at, campaign_id, occurred_at)
         select $1, $2, 'whatsapp', 'reply', m.id, m.created_at, m.campaign_id, $4
           from messages m where m.provider_message_id = $3 and m.contact_id = $2
          limit 1`,
        [workspaceId, contactId, msg.contextProviderMessageId, msg.receivedAt],
      );
    }

    let consentChanged = false;
    if (contactId && cls.action) {
      const evidence = { keyword: cls.matched, inbound_message_id: id, provider_message_id: msg.providerMessageId };
      const purposes = cls.action === 'optout_all' ? ['marketing', 'transactional'] : ['marketing'];
      if (cls.action === 'optin_marketing') {
        // FR-INB-004: START re-subscribes only someone who opted in before.
        const before = await db.query(
          `select 1 from consent_events where contact_id = $1 and channel = 'whatsapp' and purpose = 'marketing' and action = 'grant' limit 1`,
          [contactId],
        );
        const cur = await db.query<{ status: string }>(`select status::text from consents where contact_id = $1 and channel = 'whatsapp' and purpose = 'marketing'`, [contactId]);
        if (before.rowCount && cur.rows[0]?.status !== 'granted') {
          await db.query(
            `insert into consent_events (workspace_id, contact_id, channel, purpose, action, notice_version, source, actor_type, actor_id, evidence, occurred_at)
             values ($1, $2, 'whatsapp', 'marketing', 'grant', 'keyword_resubscribe', 'inbound_opt_in_keyword', 'contact', $2, $3, $4)`,
            [workspaceId, contactId, evidence, msg.receivedAt],
          );
          consentChanged = true;
        }
      } else {
        for (const purpose of purposes) {
          const cur = await db.query<{ status: string }>(`select status::text from consents where contact_id = $1 and channel = 'whatsapp' and purpose = $2`, [contactId, purpose]);
          if (cur.rows[0]?.status === 'withdrawn') continue;
          await db.query(
            `insert into consent_events (workspace_id, contact_id, channel, purpose, action, notice_version, source, actor_type, actor_id, evidence, occurred_at)
             values ($1, $2, 'whatsapp', $3, 'withdraw', 'keyword', 'inbound_opt_out_keyword', 'contact', $2, $4, $5)`,
            [workspaceId, contactId, purpose, evidence, msg.receivedAt],
          );
          consentChanged = true;
        }
      }
    }
    // Opt-out ends running journeys (marketing ones for STOP, all for STOP ALL), and any
    // change of consent is confirmed to the customer once (FR-INB-003, AC-07-02).
    let confirmationQueued = false;
    let journeysEnded = 0;
    if ((entryPoint?.optedIn || popupConfirmed) && contactId && replyTo) {
      confirmationQueued = await queueConfirmation(db, workspaceId, { inboundId: id, contactId, to: replyTo, channelAccountId: msg.channelAccountId, action: 'optin_marketing' });
      consentChanged = true;
    }
    if (contactId && cls.action && consentChanged) {
      if (cls.action !== 'optin_marketing')
        journeysEnded = await exitContactEnrollments(db, contactId, cls.action === 'optout_all' ? 'all' : 'marketing', 'opted_out');
      if (replyTo)
        confirmationQueued = await queueConfirmation(db, workspaceId, { inboundId: id, contactId, to: replyTo, channelAccountId: msg.channelAccountId, action: cls.action });
    }
    // Doc 08 §11 routing order: opt-out/opt-in keywords first (above), then the chat menu
    // (its own list choices, and "hi"/"menu"), then journey replies, then the AI assistant.
    // G8 reviews and G10 subscriptions: their own buttons, star replies, photos and SUBSCRIBE codes.
    let commerce: string | null = null;
    if (contactId && !cls.action && !popupConfirmed) {
      if (form) commerce = (await handleReviewForm(db, workspaceId, { contactId, formId: form.formId, answers: form.answers, channelAccountId: msg.channelAccountId, to: replyTo })) ? 'review_form' : null;
      else if (!msg.flowReply) {
        const m = { contactId, channelAccountId: msg.channelAccountId, to: replyTo, type: msg.type, payload: msg.payload ?? null, text: msg.text ?? null, contextProviderMessageId: msg.contextProviderMessageId ?? null };
        commerce = await handleSubscriptionInbound(db, workspaceId, m);
        commerce ??= await handleReviewInbound(db, workspaceId, { ...m, inboundId: id, mediaFileId });
      }
      if (commerce) await db.query(`update inbound_messages set payload = payload || jsonb_build_object('handled_by', $2::text) where id = $1`, [id, commerce]);
    }
    let menu: MenuOutcome = null;
    if (contactId && !cls.action && replyTo && !msg.flowReply && !popupConfirmed && !commerce)
      menu = await handleMenuInbound(db, workspaceId, {
        inboundId: id, contactId, to: replyTo, channelAccountId: msg.channelAccountId, text: msg.text ?? null, payload: msg.payload ?? null,
      });
    if (menu)
      await db.query(`update inbound_messages set payload = payload || jsonb_build_object('chat_menu', $2::text) where id = $1`, [
        id, menu.kind === 'answered' ? menu.action : 'opened',
      ]);
    let journey: { enrollmentId: string; choice: string } | null = null;
    // G9: a live quiz's keyword sends the quiz form.
    let quiz: Awaited<ReturnType<typeof startQuizByKeyword>> = null;
    if (contactId && !cls.action && !menu && !commerce && !popupConfirmed && replyTo && !msg.flowReply && msg.text)
      quiz = await startQuizByKeyword(db, workspaceId, { contactId, to: replyTo, channelAccountId: msg.channelAccountId, text: msg.text, inboundId: id });
    if (contactId && !cls.action && !menu && !quiz && !commerce && !popupConfirmed) {
      journey = await routeJourneyReply(db, contactId, { payload: msg.payload, text: msg.text, intent: cls.intent });
      if (journey)
        await db.query(
          `update inbound_messages set payload = payload || jsonb_build_object('journey_enrollment_id', $2::text, 'choice', $3::text) where id = $1`,
          [id, journey.enrollmentId, journey.choice],
        );
    }
    // Free text no keyword or journey handled: the AI assistant may answer it (if switched on).
    let aiQueued = false;
    // A cart is for the team (or a flow), not a question for the assistant.
    if (contactId && !msg.order && !msg.flowReply && !cls.action && !journey && !menu && !quiz && !commerce && !popupConfirmed && !entryPoint?.optedIn && msg.text?.trim() && (cls.intent === 'free_text' || cls.intent === 'other'))
      aiQueued = await queueAiTask(db, workspaceId, { inboundId: id, contactId, channelAccountId: msg.channelAccountId, receivedAt: msg.receivedAt });
    // For outbound webhooks ("customer replied"): one event per inbound message.
    const eventType = form
      ? 'inbound.form_submitted'
      : msg.order
      ? 'inbound.order'
      : cls.action === 'optout_marketing' || cls.action === 'optout_all'
        ? 'inbound.opt_out'
        : cls.intent === 'button_reply' || cls.intent === 'quick_reply'
          ? 'inbound.button_reply'
          : msg.text
            ? 'inbound.text'
            : null;
    if (eventType)
      await db.query(
        `insert into domain_events (workspace_id, event_type, aggregate_type, aggregate_id, contact_id, payload)
         values ($1, $2, 'inbound_message', $3, $4, $5)`,
        [workspaceId, eventType, id, contactId, {
          intent: cls.intent, journey_enrollment_id: journey?.enrollmentId ?? null,
          ...(msg.order ? { order: { ...orderPayload(msg.order), ...cartTotal(msg.order.items) } } : {}),
          ...(form ? { form_id: form.formId, answers: form.answers.map((a) => ({ key: a.key, label: a.label, text: a.text })) } : {}),
        }],
      );
    // Team inbox: give the chat to its owner or the next available teammate (if switched on).
    // An opt-out keyword alone needs nobody.
    if (contactId && !cls.action) await autoAssignConversation(db, workspaceId, contactId);
    // Phone notifications for the team (B10): only when someone has them switched on.
    if (contactId && !cls.action) await queuePushForInbound(db, workspaceId, { inboundId: id, contactId, aiQueued });
    await db.query(`update inbound_messages set processed_at = now() where id = $1`, [id]);
    return {
      duplicate: false, intent: cls.intent, action: cls.action, contactId, consentChanged, journey, confirmationQueued, journeysEnded, aiQueued, menu,
      mediaPending: mediaFileId !== null, entryPoint,
      form: form ? { formId: form.formId, responseId: form.responseId, optedIn: form.optedIn, thankYouQueued: form.thankYouQueued } : null,
    };
  });
}

async function queueConfirmation(
  db: Queryable,
  workspaceId: string,
  m: { inboundId: string; contactId: string; to: string; channelAccountId: string; action: KeywordAction },
): Promise<boolean> {
  const s = await db.query<{ auto_replies: unknown; brand: string }>(
    `select (select auto_replies from messaging_policies limit 1) as auto_replies, w.name as brand from workspaces w where w.id = $1`,
    [workspaceId],
  );
  const text = autoReplyText(autoReplySettings(s.rows[0]?.auto_replies), m.action, s.rows[0]?.brand ?? '');
  if (!text) return false;
  const r = await db.query(
    `insert into messages (workspace_id, channel, channel_account_id, contact_id, to_address, purpose, idempotency_key, status, pricing_category, rendered)
     select $1, 'whatsapp', $2, $3, $4, 'service', $5, 'queued', 'service', $6
      where not exists (select 1 from messages where idempotency_key = $5)`,
    [workspaceId, m.channelAccountId, m.contactId, m.to, `auto:${m.inboundId}`, { kind: 'keyword_confirmation', action: m.action, text }],
  );
  return (r.rowCount ?? 0) > 0;
}

export interface AutoReplyView {
  enabled: boolean;
  texts: Record<KeywordAction, string>;
  defaults: Record<KeywordAction, string>;
}

/** Confirmation reply settings for Replies → Settings (anyone who can see the Replies page). */
export async function getAutoReplies(pool: Pool, actor: Actor): Promise<AutoReplyView> {
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{ auto_replies: unknown }>(`select auto_replies from messaging_policies limit 1`);
    const s = autoReplySettings(r.rows[0]?.auto_replies);
    return { ...s, defaults: autoReplySettings({}).texts };
  });
}

/** Turn confirmation replies on/off and edit their text (workspace.settings.edit). Empty text = default. */
export async function saveAutoReplies(
  pool: Pool,
  actor: Actor,
  input: { enabled: boolean; texts: Partial<Record<KeywordAction, string>> },
): Promise<void> {
  assertCan(actor.role, 'workspace.settings.edit');
  const texts: Partial<Record<KeywordAction, string>> = {};
  for (const a of AUTO_REPLY_ACTIONS) {
    const t = (input.texts[a] ?? '').trim();
    if (t.length > AUTO_REPLY_MAX) throw new ReplyError('invalid', `Keep each reply under ${AUTO_REPLY_MAX} characters.`);
    if (t) texts[a] = t;
  }
  const value = { enabled: input.enabled, texts };
  await withWorkspace(pool, ctx(actor), async (db) => {
    await db.query(
      `insert into messaging_policies (workspace_id, auto_replies, updated_by, updated_at) values ($1, $2, $3, now())
       on conflict (workspace_id) do update set auto_replies = excluded.auto_replies, updated_by = excluded.updated_by, updated_at = now()`,
      [actor.workspaceId, value, actor.userId],
    );
    await db.query(
      `insert into audit_logs (workspace_id, actor_type, actor_id, actor_label, action, target_type, after)
       values ($1, 'user', $2, (select email::text from users where id = $2), 'auto_replies.updated', 'messaging_policies', $3)`,
      [actor.workspaceId, actor.userId, value],
    );
  });
}

export interface ReplyRow {
  id: string;
  receivedAt: Date;
  intent: InboundIntent;
  type: string;
  text: string | null;
  buttonPayload: string | null;
  keyword: string | null;
  contactId: string | null;
  contactName: string | null;
  phone: string | null;
  campaignId: string | null;
  campaignName: string | null;
  journeyId: string | null;
  journeyName: string | null;
  /** The journey choice this reply answered (e.g. "confirm"), if any. */
  journeyChoice: string | null;
}

export const REPLY_FILTERS = ['all', 'stop', 'start', 'buttons', 'free_text'] as const;
export type ReplyFilter = (typeof REPLY_FILTERS)[number];

/** Recent inbound messages (read-only; FR-INB-007: no inbox). Phones masked without PII access. */
export async function listReplies(pool: Pool, actor: Actor, opts: { filter?: ReplyFilter; limit?: number } = {}): Promise<ReplyRow[]> {
  assertCan(actor.role, 'timeline.read');
  const masked = !can(actor.role, 'contacts.read_pii');
  const filter = opts.filter ?? 'all';
  const intents: Record<ReplyFilter, string[] | null> = {
    all: null,
    stop: ['stop'],
    start: ['start'],
    buttons: ['button_reply', 'quick_reply'],
    free_text: ['free_text', 'other'],
  };
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{
      id: string; received_at: Date; intent: InboundIntent; message_type: string; body: string | null; payload: Record<string, string>;
      contact_id: string | null; first_name: string | null; last_name: string | null; from_address: string | null; campaign_id: string | null; campaign_name: string | null;
      journey_id: string | null; journey_name: string | null;
    }>(
      `select i.id, i.received_at, i.intent, i.message_type, i.body, i.payload, i.contact_id, c.first_name, c.last_name, i.from_address,
              m.campaign_id, cp.name as campaign_name, jn.id as journey_id, jn.name as journey_name
         from inbound_messages i
         left join contacts c on c.id = i.contact_id
         left join lateral (select campaign_id, journey_id from messages where provider_message_id = i.context_provider_message_id limit 1) m on true
         left join campaigns cp on cp.id = m.campaign_id
         left join journeys jn on jn.id = coalesce(m.journey_id,
           (select e.journey_id from journey_enrollments e where e.id::text = i.payload->>'journey_enrollment_id'))
        where ($1::text[] is null or i.intent = any($1::text[]))
        order by i.received_at desc
        limit $2`,
      [intents[filter], Math.min(Math.max(opts.limit ?? 100, 1), 500)],
    );
    return r.rows.map((x) => ({
      id: x.id,
      receivedAt: x.received_at,
      intent: x.intent,
      type: x.message_type,
      text: x.body,
      buttonPayload: x.payload?.button_payload ?? null,
      keyword: x.payload?.keyword ?? null,
      contactId: x.contact_id,
      contactName: [x.first_name, x.last_name].filter(Boolean).join(' ') || null,
      phone: x.from_address ? (x.from_address.startsWith('bsuid:') ? 'WhatsApp username' : masked ? maskPhone(x.from_address) : x.from_address) : null,
      campaignId: x.campaign_id,
      campaignName: x.campaign_name,
      journeyId: x.journey_id,
      journeyName: x.journey_name,
      journeyChoice: x.payload?.choice ?? null,
    }));
  });
}

export interface KeywordRuleRow {
  id: string | null;
  pattern: string;
  matchType: KeywordMatch;
  action: KeywordAction;
  builtIn: boolean;
}

/** Built-in keywords (always on) plus the workspace's own (FR-CNS-007: list editable). */
export async function listKeywordRules(pool: Pool, actor: Actor): Promise<KeywordRuleRow[]> {
  assertCan(actor.role, 'consents.read');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{ id: string; pattern: string; match_type: KeywordMatch; action: KeywordAction }>(
      `select id, pattern::text, match_type, action from inbound_keyword_rules where channel = 'whatsapp' and is_active and not is_default order by created_at`,
    );
    return [
      ...DEFAULT_KEYWORD_RULES.map((d) => ({ id: null, pattern: d.pattern, matchType: d.matchType, action: d.action, builtIn: true })),
      ...r.rows.map((x) => ({ id: x.id, pattern: x.pattern, matchType: x.match_type, action: x.action, builtIn: false })),
    ];
  });
}

const ACTIONS: KeywordAction[] = ['optout_marketing', 'optout_all', 'optin_marketing'];

export async function addKeywordRule(pool: Pool, actor: Actor, input: { pattern: string; matchType: KeywordMatch; action: KeywordAction }): Promise<string> {
  assertCan(actor.role, 'workspace.settings.edit');
  const pattern = validKeywordPattern(input.pattern);
  if (!pattern) throw new ReplyError('invalid', 'Keywords are 2–64 characters (letters, numbers and spaces).');
  if (!['exact', 'prefix'].includes(input.matchType) || !ACTIONS.includes(input.action)) throw new ReplyError('invalid', 'Choose how it matches and what it does.');
  if (DEFAULT_KEYWORD_RULES.some((d) => normaliseKeyword(d.pattern) === pattern)) throw new ReplyError('exists', `“${pattern}” is already a built-in keyword.`);
  return withWorkspace(pool, ctx(actor), async (db) => {
    try {
      const r = await db.query<{ id: string }>(
        `insert into inbound_keyword_rules (workspace_id, channel, match_type, pattern, action, created_by)
         values ($1, 'whatsapp', $2, $3, $4, $5) returning id`,
        [actor.workspaceId, input.matchType, pattern, input.action, actor.userId],
      );
      await db.query(
        `insert into audit_logs (workspace_id, actor_type, actor_id, actor_label, action, target_type, target_id, after)
         values ($1, 'user', $2, (select email::text from users where id = $2), 'keyword.added', 'inbound_keyword_rules', $3, $4)`,
        [actor.workspaceId, actor.userId, r.rows[0]!.id, { pattern, match_type: input.matchType, action: input.action }],
      );
      return r.rows[0]!.id;
    } catch (err) {
      if ((err as { code?: string }).code === '23505') throw new ReplyError('exists', `“${pattern}” is already on the list.`);
      throw err;
    }
  });
}

export async function deleteKeywordRule(pool: Pool, actor: Actor, id: string): Promise<void> {
  assertCan(actor.role, 'workspace.settings.edit');
  if (!isUuid(id)) throw new ReplyError('not_found', 'Keyword not found.');
  await withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{ pattern: string; action: string }>(
      `delete from inbound_keyword_rules where id = $1 and not is_default returning pattern::text, action`,
      [id],
    );
    if (!r.rows[0]) throw new ReplyError('not_found', 'Keyword not found.');
    await db.query(
      `insert into audit_logs (workspace_id, actor_type, actor_id, actor_label, action, target_type, target_id, after)
       values ($1, 'user', $2, (select email::text from users where id = $2), 'keyword.removed', 'inbound_keyword_rules', $3, $4)`,
      [actor.workspaceId, actor.userId, id, { pattern: r.rows[0].pattern, action: r.rows[0].action }],
    );
  });
}

/**
 * Dev/demo only: pretend a customer replied to the sandbox number. A button reply answers the
 * latest message sent to that number (not a keyword confirmation, which has no buttons). Goes through exactly the same processing as a real one.
 */
export async function simulateSandboxReply(
  pool: Pool,
  actor: Actor,
  input: { phone: string; text: string; button: boolean; file?: { bytes: Uint8Array; name?: string | null } | null; profileName?: string | null },
  opts: InboundOptions = {},
): Promise<InboundResult> {
  assertCan(actor.role, 'campaigns.send');
  const phone = normalizePhone(input.phone);
  if (!phone.ok) throw new ReplyError('invalid', 'Enter a valid phone number.');
  const text = input.text.trim().slice(0, 1024);
  const file = input.file?.bytes.length ? input.file : null;
  if (file) {
    const check = checkOutgoingMedia(file);
    if (!check.ok) throw new ReplyError('invalid', check.error);
  } else if (!text) throw new ReplyError('invalid', 'Write the reply text.');
  const found = await withWorkspace(pool, ctx(actor), async (db) => {
    const a = await db.query<{ id: string }>(`select id from channel_accounts where provider = 'sandbox' and channel = 'whatsapp' and status = 'active' limit 1`);
    const m = input.button
      ? await db.query<{ provider_message_id: string; buttons: Array<{ text?: string; payload?: string | null }> | null }>(
          `select provider_message_id, rendered->'buttons' as buttons from messages
            where to_address = $1 and provider_message_id is not null and idempotency_key not like 'auto:%'
            order by created_at desc limit 1`,
          [phone.e164],
        )
      : null;
    // A tap on one of the message's own quick replies carries that button's payload.
    const tapped = m?.rows[0]?.buttons?.find((b) => b.payload && b.text?.trim().toLowerCase() === text.toLowerCase());
    // Or a choice from the latest buttons/list message (the chat menu).
    let interactiveId: string | null = null;
    if (input.button && !tapped) {
      const im = await db.query<{ interactive: unknown }>(
        `select rendered->'interactive' as interactive from messages
          where to_address = $1 and rendered ? 'interactive' order by created_at desc limit 1`,
        [phone.e164],
      );
      const msg = parseInteractive(im.rows[0]?.interactive);
      const options = !msg ? [] : msg.kind === 'buttons' ? msg.buttons : msg.kind === 'list' ? msg.sections.flatMap((s) => s.rows) : [];
      interactiveId = options.find((o) => o.title.trim().toLowerCase() === text.toLowerCase())?.id ?? null;
    }
    return {
      accountId: a.rows[0]?.id,
      context: m?.rows[0]?.provider_message_id ?? null,
      payload: tapped?.payload ?? interactiveId,
      interactive: !!interactiveId,
    };
  });
  if (!found.accountId) throw new ReplyError('not_found', 'Add a test number in Settings → Channels first.');
  const stop = /^stop promotions$/i.test(text);
  return processInboundMessage(pool, actor.workspaceId, {
    channelAccountId: found.accountId,
    providerMessageId: `sbx.in.${crypto.randomUUID()}`,
    from: phone.e164,
    type: file ? 'media' : found.interactive ? 'interactive' : input.button ? 'button' : 'text',
    text: text || null,
    simulatedFile: file,
    payload: input.button ? (stop ? 'optout:marketing' : (found.payload ?? text.toLowerCase().replace(/\s+/g, '_').slice(0, 64))) : null,
    contextProviderMessageId: found.context,
    receivedAt: new Date(),
    profileName: input.profileName ?? null,
  }, opts);
}

/**
 * Dev/demo only: pretend the customer filled in the latest form sent to a sandbox number, with
 * these answers (by question key). Goes through the same processing as a real submission.
 */
export async function simulateFormSubmission(
  pool: Pool,
  actor: Actor,
  input: { phone: string; values: Record<string, string | string[] | boolean> },
  opts: InboundOptions = {},
): Promise<InboundResult> {
  assertCan(actor.role, 'campaigns.send');
  const phone = normalizePhone(input.phone);
  if (!phone.ok) throw new ReplyError('invalid', 'Enter a valid phone number.');
  const sent = await latestFormSentTo(pool, actor, phone.e164);
  if (!sent) throw new ReplyError('not_found', 'No form was sent to this number yet.');
  const account = await withWorkspace(pool, ctx(actor), (db) =>
    db.query<{ id: string }>(`select id from channel_accounts where provider = 'sandbox' and channel = 'whatsapp' and status = 'active' limit 1`),
  );
  const accountId = account.rows[0]?.id;
  if (!accountId) throw new ReplyError('not_found', 'Add a test number in Settings → Channels first.');
  const keys = new Set(sent.definition.pages.flatMap((p) => p.fields.map((f) => f.id)));
  const values = Object.fromEntries(Object.entries(input.values).filter(([k]) => keys.has(k)));
  return processInboundMessage(pool, actor.workspaceId, {
    channelAccountId: accountId,
    providerMessageId: `sbx.in.${crypto.randomUUID()}`,
    from: phone.e164,
    type: 'flow',
    text: 'Sent',
    flowReply: { responseJson: JSON.stringify({ flow_token: sent.flowToken, ...values }) },
    contextProviderMessageId: sent.providerMessageId,
    receivedAt: new Date(),
  }, opts);
}
