import { randomBytes } from 'node:crypto';
import { generateFlowKeyPair, sealFlowPrivateKey } from '@nudgely/crypto';
import {
  FLOW_CATEGORIES,
  FORM_STARTERS,
  answersPreview,
  assertCan,
  flowToken,
  formStarter,
  formToFlowJson,
  isLiveForm,
  interactivePreview,
  normalizeEmail,
  parseFlowResponse,
  parseFlowToken,
  parseFormDefinition,
  readAnswers,
  validateForm,
  validateInteractive,
  type FlowCategory,
  type FormAnswer,
  type FormDefinition,
  type FormValue,
  type InteractiveMessage,
  type WorkspaceRole,
} from '@nudgely/core';
import { ProviderError, type AdapterContext, type FlowValidationError, type WhatsAppProvider } from '@nudgely/core/ports';
import { InboxError, windowFor } from './conversations';
import { applyQuizResult } from './quizzes';
import type { IdentityHasher } from './identity-hasher';
import { withWorkspace, type Pool, type Queryable } from './with-workspace';

/**
 * Forms inside WhatsApp (BUILD-PLAN B8, Meta "WhatsApp Flows"). A form is built from simple
 * questions (core/flows.ts), published as a Flow on one number's business account, sent from the
 * inbox or a template button, and every submission is stored and can fill in the contact.
 */

interface Actor {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
}
const ctx = (a: Actor) => ({ workspaceId: a.workspaceId, userId: a.userId, actorType: 'user' as const });
const isUuid = (v: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
const TAG_RE = /^[A-Za-z0-9][A-Za-z0-9 _-]{0,39}$/;

export class FormError extends Error {
  constructor(
    public readonly code: 'invalid' | 'not_found' | 'no_number' | 'meta_invalid' | 'published' | 'provider',
    message: string,
    public readonly details: string[] = [],
  ) {
    super(message);
    this.name = 'FormError';
  }
}

export type FormStatus = 'draft' | 'published' | 'deprecated' | 'blocked' | 'throttled';

export interface FormRow {
  id: string;
  name: string;
  category: FlowCategory;
  status: FormStatus;
  /** Changed since it was published (publish again to update it). */
  edited: boolean;
  responses: number;
  lastResponseAt: Date | null;
  number: string | null;
  archived: boolean;
  updatedAt: Date;
}

export interface FormDetail extends FormRow {
  starterKey: string | null;
  definition: FormDefinition;
  publishedDefinition: FormDefinition | null;
  messageBody: string;
  messageCta: string;
  addTag: string | null;
  thankYou: string | null;
  channelAccountId: string | null;
  flowId: string | null;
  validationErrors: FlowValidationError[];
  lastError: string | null;
  publishedAt: Date | null;
  sends: number;
}

const LIST_SQL = `
  select f.id, f.name, f.category, f.status, f.archived_at, f.updated_at,
         (f.published_definition is not null and f.published_definition <> f.definition) as edited,
         (select count(*)::int from wa_form_responses r where r.form_id = f.id) as responses,
         (select max(r.submitted_at) from wa_form_responses r where r.form_id = f.id) as last_response_at,
         coalesce(a.display_name, a.phone_e164) as number`;

type ListRowDb = {
  id: string; name: string; category: FlowCategory; status: FormStatus; archived_at: Date | null; updated_at: Date;
  edited: boolean; responses: number; last_response_at: Date | null; number: string | null;
};
const toRow = (x: ListRowDb): FormRow => ({
  id: x.id, name: x.name, category: x.category, status: x.status, edited: x.edited, responses: x.responses,
  lastResponseAt: x.last_response_at, number: x.number, archived: x.archived_at !== null, updatedAt: x.updated_at,
});

export async function listForms(pool: Pool, actor: Actor, opts: { archived?: boolean } = {}): Promise<FormRow[]> {
  assertCan(actor.role, 'templates.read');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<ListRowDb>(
      `${LIST_SQL}
         from wa_forms f left join channel_accounts a on a.id = f.channel_account_id
        where ($1::boolean or f.archived_at is null)
        order by f.archived_at nulls first, f.updated_at desc`,
      [opts.archived === true],
    );
    return r.rows.map(toRow);
  });
}

/** Published forms a template button or the inbox can send. */
export async function publishedForms(
  pool: Pool,
  actor: Actor,
): Promise<Array<{ id: string; name: string; flowId: string; cta: string; body: string; channelAccountId: string | null; live: boolean }>> {
  assertCan(actor.role, 'templates.read');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{ id: string; name: string; external_flow_id: string; message_cta: string; message_body: string; channel_account_id: string | null; published_definition: unknown }>(
      `select id, name, external_flow_id, message_cta, message_body, channel_account_id, published_definition from wa_forms
        where status = 'published' and archived_at is null and external_flow_id is not null order by name`,
    );
    return r.rows.map((x) => ({ id: x.id, name: x.name, flowId: x.external_flow_id, cta: x.message_cta, body: x.message_body, channelAccountId: x.channel_account_id,
      live: x.published_definition ? isLiveForm(parseFormDefinition(x.published_definition)) : false }));
  });
}

export async function getForm(pool: Pool, actor: Actor, id: string): Promise<FormDetail | null> {
  assertCan(actor.role, 'templates.read');
  if (!isUuid(id)) return null;
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<ListRowDb & {
      starter_key: string | null; definition: unknown; published_definition: unknown; message_body: string; message_cta: string;
      add_tag: string | null; thank_you: string | null; channel_account_id: string | null; external_flow_id: string | null;
      validation_errors: FlowValidationError[]; last_error: string | null; published_at: Date | null; sends: number;
    }>(
      `${LIST_SQL}, f.starter_key, f.definition, f.published_definition, f.message_body, f.message_cta, f.add_tag, f.thank_you,
              f.channel_account_id, f.external_flow_id, f.validation_errors, f.last_error, f.published_at,
              (select count(*)::int from messages m where m.rendered->>'form_id' = f.id::text) as sends
         from wa_forms f left join channel_accounts a on a.id = f.channel_account_id
        where f.id = $1`,
      [id],
    );
    const x = r.rows[0];
    if (!x) return null;
    return {
      ...toRow(x),
      starterKey: x.starter_key,
      definition: parseFormDefinition(x.definition),
      publishedDefinition: x.published_definition ? parseFormDefinition(x.published_definition) : null,
      messageBody: x.message_body, messageCta: x.message_cta, addTag: x.add_tag, thankYou: x.thank_you,
      channelAccountId: x.channel_account_id, flowId: x.external_flow_id,
      validationErrors: Array.isArray(x.validation_errors) ? x.validation_errors : [],
      lastError: x.last_error, publishedAt: x.published_at, sends: x.sends,
    };
  });
}

async function uniqueName(db: Queryable, base: string): Promise<string> {
  const taken = new Set(
    (await db.query<{ n: string }>(`select lower(name) as n from wa_forms where archived_at is null`)).rows.map((r) => r.n),
  );
  const clean = base.trim().slice(0, 70) || 'Form';
  let name = clean;
  for (let i = 2; taken.has(name.toLowerCase()); i++) name = `${clean} (${i})`;
  return name;
}

const BLANK: FormDefinition = {
  submitLabel: 'Submit',
  pages: [{ title: 'Your details', fields: [{ id: 'name', kind: 'short_text', label: 'Name', required: true, saveTo: 'first_name' }] }],
};

/** A new draft form, from a ready-made one or blank. */
export async function createForm(pool: Pool, actor: Actor, input: { starterKey?: string | null; name?: string | null }): Promise<string> {
  assertCan(actor.role, 'templates.write');
  const starter = input.starterKey ? formStarter(input.starterKey) : undefined;
  if (input.starterKey && !starter) throw new FormError('invalid', 'Unknown ready-made form.');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const name = await uniqueName(db, input.name?.trim() || starter?.name || 'New form');
    const r = await db.query<{ id: string }>(
      `insert into wa_forms (workspace_id, name, category, starter_key, definition, message_body, message_cta, created_by)
       values ($1, $2, $3, $4, $5, $6, $7, $8) returning id`,
      [actor.workspaceId, name, starter?.category ?? 'OTHER', starter?.key ?? null, starter?.definition ?? BLANK,
       starter?.body ?? 'Please fill in this short form.', starter?.cta ?? 'Open form', actor.userId],
    );
    const id = r.rows[0]!.id;
    await audit(db, actor, 'form.created', id, { name, starter: starter?.key ?? null });
    return id;
  });
}

export interface FormInput {
  name: string;
  category: FlowCategory;
  definition: FormDefinition;
  messageBody: string;
  messageCta: string;
  addTag: string | null;
  thankYou: string | null;
}

/** Problems with the form or its message, in plain words (empty when it can be published). */
export function formProblems(input: FormInput): string[] {
  const errs: string[] = [];
  if (!input.name.trim()) errs.push('Give the form a name.');
  if (input.name.trim().length > 80) errs.push('Keep the name under 80 characters.');
  if (!(FLOW_CATEGORIES as readonly string[]).includes(input.category)) errs.push('Choose a type.');
  if (!input.messageBody.trim()) errs.push('Write the message sent with the form.');
  if (input.messageBody.trim().length > 1024) errs.push('Keep the message under 1024 characters.');
  if (!input.messageCta.trim() || input.messageCta.trim().length > 30) errs.push('The button needs 1–30 characters.');
  if (input.addTag && !TAG_RE.test(input.addTag.trim())) errs.push('Tags use letters, digits, spaces, - and _ (up to 40).');
  if (input.thankYou && input.thankYou.trim().length > 1024) errs.push('Keep the thank-you message under 1024 characters.');
  return [...errs, ...validateForm(input.definition)];
}

/** Save the draft. Shape errors are refused; content problems are only reported (publishing checks them). */
export async function saveForm(pool: Pool, actor: Actor, id: string, input: FormInput): Promise<{ problems: string[] }> {
  assertCan(actor.role, 'templates.write');
  if (!isUuid(id)) throw new FormError('not_found', 'Form not found.');
  const def = parseFormDefinition(input.definition);
  const clean: FormInput = {
    name: input.name.trim(),
    category: input.category,
    definition: def,
    messageBody: input.messageBody.replace(/\r\n/g, '\n').trim(),
    messageCta: input.messageCta.trim(),
    addTag: input.addTag?.trim() || null,
    thankYou: input.thankYou?.replace(/\r\n/g, '\n').trim() || null,
  };
  const hard = formProblems(clean).filter((p) => !validateForm(def).includes(p));
  if (hard.length) throw new FormError('invalid', hard[0]!, hard);
  return withWorkspace(pool, ctx(actor), async (db) => {
    const dup = await db.query(`select 1 from wa_forms where lower(name) = lower($1) and id <> $2 and archived_at is null`, [clean.name, id]);
    if (dup.rowCount) throw new FormError('invalid', 'Another form already has this name.');
    const r = await db.query(
      `update wa_forms set name = $2, category = $3, definition = $4, message_body = $5, message_cta = $6, add_tag = $7, thank_you = $8,
              updated_at = now()
        where id = $1 and archived_at is null`,
      [id, clean.name, clean.category, clean.definition, clean.messageBody, clean.messageCta, clean.addTag, clean.thankYou],
    );
    if (!r.rowCount) throw new FormError('not_found', 'Form not found.');
    await audit(db, actor, 'form.saved', id, { name: clean.name });
    return { problems: validateForm(def) };
  });
}

// ---------------------------------------------------------------------------
// Publishing (calls Meta between two short transactions)
// ---------------------------------------------------------------------------

export type FlowsApi = Pick<
  WhatsAppProvider,
  'createFlow' | 'updateFlowJson' | 'publishFlow' | 'deprecateFlow' | 'deleteFlow' | 'setFlowPublicKey'
>;
export interface FlowsDeps {
  /** The provider and adapter context for a channel account. */
  forAccount: (account: { id: string; provider: string }) => Promise<{ api: FlowsApi; ctx: AdapterContext }>;
  /** Live forms: our endpoint for a number, and the secret that seals its private key. */
  live?: { endpointUrl: (accountId: string) => string; secret: Buffer } | null;
}

/**
 * Make sure a number has a key pair and Meta has its public key. A key is made once per number;
 * if uploading fails it is uploaded again on the next try.
 */
export async function ensureFlowKey(
  pool: Pool,
  actor: Actor,
  account: { id: string },
  api: FlowsApi,
  actx: AdapterContext,
  secret: Buffer,
): Promise<void> {
  const row = await withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{ public_key: string; uploaded_at: Date | null }>(
      `select public_key, uploaded_at from wa_flow_keys where channel_account_id = $1`,
      [account.id],
    );
    if (r.rows[0]) return r.rows[0];
    const k = generateFlowKeyPair();
    await db.query(
      `insert into wa_flow_keys (workspace_id, channel_account_id, public_key, private_key_sealed) values ($1, $2, $3, $4)
       on conflict (workspace_id, channel_account_id) do nothing`,
      [actor.workspaceId, account.id, k.publicKeyPem, sealFlowPrivateKey(secret, account.id, k.privateKeyPem)],
    );
    const again = await db.query<{ public_key: string; uploaded_at: Date | null }>(
      `select public_key, uploaded_at from wa_flow_keys where channel_account_id = $1`,
      [account.id],
    );
    return again.rows[0]!;
  });
  if (row.uploaded_at) return;
  await api.setFlowPublicKey(actx, row.public_key);
  await withWorkspace(pool, ctx(actor), async (db) => {
    await db.query(`update wa_flow_keys set uploaded_at = now() where channel_account_id = $1`, [account.id]);
    await audit(db, actor, 'form.endpoint_key_uploaded', account.id, {});
  });
}

/** Whether each number's endpoint key is set up, and when Meta last called it. */
export async function flowEndpointStatus(
  pool: Pool,
  actor: Actor,
): Promise<Array<{ channelAccountId: string; uploadedAt: Date | null; lastRequestAt: Date | null }>> {
  assertCan(actor.role, 'templates.read');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{ channel_account_id: string; uploaded_at: Date | null; last_request_at: Date | null }>(
      `select channel_account_id, uploaded_at, last_request_at from wa_flow_keys`,
    );
    return r.rows.map((x) => ({ channelAccountId: x.channel_account_id, uploadedAt: x.uploaded_at, lastRequestAt: x.last_request_at }));
  });
}

export function friendlyFlowError(err: unknown): string | null {
  if (err instanceof FormError) return err.message;
  if (err instanceof ProviderError) {
    if (err.providerCode === '139001') return 'WhatsApp cannot change a published form. Publish creates a new version automatically; try again.';
    if (err.providerCode === '139002') return 'WhatsApp refused to publish the form. Check the questions and try again.';
    if (err.providerCode === '139000') return 'WhatsApp blocked this form for breaking its rules.';
    if (err.kind === 'auth_expired') return 'Meta refused access. The WhatsApp connection needs reconnecting (Settings → Channels).';
    if (err.kind === 'rate_limited') return 'Meta is limiting requests right now. Try again in a minute.';
    if (err.kind === 'bad_request') return 'Meta did not accept the form. Check the questions and try again.';
    return 'Could not reach Meta. Try again.';
  }
  return null;
}

/**
 * Publish (or republish) a form on a WhatsApp number. Meta keeps a published Flow fixed, so an
 * edited form gets a new Flow; the old one is retired and kept so replies to it still arrive.
 */
export async function publishForm(
  pool: Pool,
  actor: Actor,
  id: string,
  deps: FlowsDeps,
  opts: { channelAccountId?: string | null } = {},
): Promise<{ flowId: string; changed: boolean }> {
  assertCan(actor.role, 'templates.write');
  if (!isUuid(id)) throw new FormError('not_found', 'Form not found.');
  const cur = await withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{
      name: string; category: string; definition: unknown; published_definition: unknown; message_body: string; message_cta: string;
      add_tag: string | null; thank_you: string | null; status: FormStatus; external_flow_id: string | null; channel_account_id: string | null;
    }>(
      `select name, category, definition, published_definition, message_body, message_cta, add_tag, thank_you, status,
              external_flow_id, channel_account_id
         from wa_forms where id = $1 and archived_at is null`,
      [id],
    );
    const f = r.rows[0];
    if (!f) throw new FormError('not_found', 'Form not found.');
    const wanted = opts.channelAccountId ?? f.channel_account_id;
    const acc = await db.query<{ id: string; provider: string; waba_id: string | null }>(
      `select id, provider::text as provider, waba_id from channel_accounts
        where channel = 'whatsapp' and status <> 'disconnected' and provider in ('meta_cloud', 'sandbox')
          and ($1::uuid is null or id = $1)
        order by (status = 'active') desc, created_at limit 1`,
      [wanted && isUuid(wanted) ? wanted : null],
    );
    return { form: f, account: acc.rows[0] ?? null };
  });
  const f = cur.form;
  const definition = parseFormDefinition(f.definition);
  const problems = formProblems({
    name: f.name, category: f.category as FlowCategory, definition, messageBody: f.message_body, messageCta: f.message_cta,
    addTag: f.add_tag, thankYou: f.thank_you,
  });
  if (problems.length) throw new FormError('invalid', problems[0]!, problems);
  if (!cur.account) throw new FormError('no_number', 'Connect a WhatsApp number first (Settings → Channels).');
  const account = cur.account;
  const sameAccount = f.channel_account_id === account.id;
  const unchanged = f.published_definition !== null && JSON.stringify(parseFormDefinition(f.published_definition)) === JSON.stringify(definition);
  if (f.status === 'published' && f.external_flow_id && sameAccount && unchanged) return { flowId: f.external_flow_id, changed: false };

  const live = isLiveForm(definition);
  if (live && !deps.live)
    throw new FormError(
      'invalid',
      'Live forms need the server’s FLOW_KEYS_SECRET and INGRESS_PUBLIC_URL settings. Turn off prefill and catalog lists, or ask your admin.',
    );
  const { api, ctx: actx } = await deps.forAccount(account);
  if (live) {
    try {
      await ensureFlowKey(pool, actor, account, api, actx, deps.live!.secret);
    } catch (err) {
      await recordPublishFailure(pool, actor, id, { lastError: friendlyFlowError(err) ?? 'Could not set up the form’s key with Meta.' });
      throw err;
    }
  }
  const flowJson = JSON.stringify(formToFlowJson(definition));
  // A draft Flow from an earlier failed attempt on the same number is updated; anything
  // published (or on another number) means a new Flow. A live form always gets a new Flow,
  // because the endpoint is set when a Flow is created.
  const stale = f.external_flow_id && sameAccount && f.status === 'draft' ? f.external_flow_id : null;
  const reuse = live ? null : stale;
  let flowId = reuse;
  let errors: FlowValidationError[];
  try {
    if (reuse) errors = (await api.updateFlowJson(actx, reuse, flowJson)).validationErrors;
    else {
      const c = await api.createFlow(actx, {
        name: `${f.name.slice(0, 60)} ${randomBytes(2).toString('hex')}`,
        categories: [f.category],
        flowJson,
        ...(live ? { endpointUri: deps.live!.endpointUrl(account.id) } : {}),
      });
      flowId = c.flowId;
      errors = c.validationErrors;
      if (stale && stale !== flowId) await api.deleteFlow(actx, stale).catch(() => undefined);
    }
  } catch (err) {
    await recordPublishFailure(pool, actor, id, { lastError: friendlyFlowError(err) ?? 'Could not reach Meta.' });
    throw err;
  }
  const retiring = f.status === 'published' && f.external_flow_id && f.external_flow_id !== flowId ? f.external_flow_id : null;
  if (errors.length) {
    // Keep the new draft Flow (so the next attempt updates it) only when nothing is live.
    await recordPublishFailure(pool, actor, id, {
      lastError: 'WhatsApp found problems in the form.', validationErrors: errors,
      ...(retiring ? {} : { draftFlowId: flowId!, accountId: account.id }),
    });
    throw new FormError('meta_invalid', `WhatsApp found problems in the form: ${errors[0]!.message}`, errors.map((e) => e.message));
  }
  try {
    await api.publishFlow(actx, flowId!);
  } catch (err) {
    await recordPublishFailure(pool, actor, id, {
      lastError: friendlyFlowError(err) ?? 'Could not publish.', ...(retiring ? {} : { draftFlowId: flowId!, accountId: account.id }),
    });
    throw err;
  }
  if (retiring) {
    try {
      await api.deprecateFlow(actx, retiring);
    } catch {
      // The old version stays live on Meta; replies to it are still recognised.
    }
  }
  await withWorkspace(pool, ctx(actor), async (db) => {
    if (retiring)
      await db.query(
        `insert into wa_form_flows (workspace_id, form_id, external_flow_id, channel_account_id, status)
         values ($1, $2, $3, $4, 'deprecated') on conflict (workspace_id, external_flow_id) do nothing`,
        [actor.workspaceId, id, retiring, f.channel_account_id],
      );
    await db.query(
      `update wa_forms set status = 'published', external_flow_id = $2, channel_account_id = $3, published_definition = definition,
              published_at = now(), validation_errors = '[]', last_error = null, updated_at = now()
        where id = $1`,
      [id, flowId, account.id],
    );
    await audit(db, actor, 'form.published', id, { flow_id: flowId, replaced: retiring });
  });
  return { flowId: flowId!, changed: true };
}

async function recordPublishFailure(
  pool: Pool,
  actor: Actor,
  id: string,
  x: { lastError: string; validationErrors?: FlowValidationError[]; draftFlowId?: string; accountId?: string },
) {
  await withWorkspace(pool, ctx(actor), (db) =>
    db.query(
      `update wa_forms set last_error = $2, validation_errors = $3,
              external_flow_id = coalesce($4, external_flow_id),
              channel_account_id = coalesce($5, channel_account_id),
              updated_at = now()
        where id = $1`,
      [id, x.lastError.slice(0, 500), JSON.stringify(x.validationErrors ?? []), x.draftFlowId ?? null, x.accountId ?? null],
    ),
  );
}

/** Stop a published form (it can no longer be opened from new messages) and archive it. */
export async function archiveForm(pool: Pool, actor: Actor, id: string, deps: FlowsDeps): Promise<void> {
  assertCan(actor.role, 'templates.write');
  if (!isUuid(id)) throw new FormError('not_found', 'Form not found.');
  const f = await withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{ status: FormStatus; external_flow_id: string | null; channel_account_id: string | null; provider: string | null }>(
      `select f.status, f.external_flow_id, f.channel_account_id, a.provider::text as provider
         from wa_forms f left join channel_accounts a on a.id = f.channel_account_id where f.id = $1 and f.archived_at is null`,
      [id],
    );
    return r.rows[0];
  });
  if (!f) throw new FormError('not_found', 'Form not found.');
  if (f.external_flow_id && f.channel_account_id && f.provider) {
    const { api, ctx: actx } = await deps.forAccount({ id: f.channel_account_id, provider: f.provider });
    try {
      if (f.status === 'draft') await api.deleteFlow(actx, f.external_flow_id);
      else if (f.status === 'published' || f.status === 'throttled') await api.deprecateFlow(actx, f.external_flow_id);
    } catch (err) {
      // A Flow Meta no longer knows is as good as retired.
      if (!(err instanceof ProviderError && err.kind === 'bad_request')) throw err;
    }
  }
  await withWorkspace(pool, ctx(actor), async (db) => {
    await db.query(
      `update wa_forms set archived_at = now(), status = case when status = 'draft' then 'draft' else 'deprecated' end, updated_at = now()
        where id = $1`,
      [id],
    );
    await audit(db, actor, 'form.archived', id, {});
  });
}

/** Meta's Flow status webhook (published, blocked, throttled, deprecated) and endpoint alerts. */
export async function applyFlowStatus(
  db: Queryable,
  e: { externalFlowId: string; event: string; status?: string; message?: string },
): Promise<boolean> {
  const status = e.status && ['draft', 'published', 'deprecated', 'blocked', 'throttled'].includes(e.status) ? e.status : null;
  if (e.event === 'FLOW_STATUS_CHANGE' && status) {
    const r = await db.query(
      `update wa_forms set status = $2, last_error = case when $2 in ('blocked', 'throttled') then $3 else last_error end, updated_at = now()
        where external_flow_id = $1 and status is distinct from $2`,
      [e.externalFlowId, status, e.message ? `WhatsApp: ${e.message}`.slice(0, 500) : `WhatsApp marked the form ${status}.`],
    );
    await db.query(`update wa_form_flows set status = $2 where external_flow_id = $1`, [e.externalFlowId, status]);
    return (r.rowCount ?? 0) > 0;
  }
  // Endpoint and client error alerts: show the latest one on the form.
  const r = await db.query(`update wa_forms set last_error = $2, updated_at = now() where external_flow_id = $1`, [
    e.externalFlowId, `WhatsApp alert (${e.event.toLowerCase().replace(/_/g, ' ')})${e.message ? `: ${e.message}` : ''}`.slice(0, 500),
  ]);
  return (r.rowCount ?? 0) > 0;
}

// ---------------------------------------------------------------------------
// Sending from the inbox
// ---------------------------------------------------------------------------

/** Send a published form in an open chat. */
export async function sendFormInChat(
  pool: Pool,
  actor: Actor,
  contactId: string,
  formId: string,
  input: { body?: string | null } = {},
): Promise<{ messageId: string }> {
  assertCan(actor.role, 'inbox.reply');
  if (!isUuid(contactId) || !isUuid(formId)) throw new InboxError('not_found', 'Conversation not found.');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const w = await windowFor(db, contactId);
    if (w.reason === 'opted_out') throw new InboxError('opted_out', 'They opted out of all WhatsApp messages, so you cannot reply.');
    if (w.reason === 'no_number') throw new InboxError('not_found', 'This chat has no working WhatsApp number to reply from.');
    if (!w.open)
      throw new InboxError('window_closed', 'More than 24 hours since their last message. Send a template with a form button instead.');
    const f = await db.query<{
      name: string; external_flow_id: string | null; status: FormStatus; message_body: string; message_cta: string; same_waba: boolean;
      channel_account_id: string | null; published_definition: unknown;
    }>(
      `select f.name, f.external_flow_id, f.status, f.message_body, f.message_cta, f.channel_account_id, f.published_definition,
              (f.channel_account_id = $2 or coalesce(fa.waba_id = ca.waba_id, false)) as same_waba
         from wa_forms f
         left join channel_accounts fa on fa.id = f.channel_account_id
         left join channel_accounts ca on ca.id = $2
        where f.id = $1 and f.archived_at is null`,
      [formId, w.channelAccountId],
    );
    const form = f.rows[0];
    if (!form) throw new FormError('not_found', 'Form not found.');
    if (form.status !== 'published' || !form.external_flow_id) throw new FormError('invalid', 'Publish the form first.');
    if (!form.same_waba) throw new FormError('invalid', 'This form is published on another WhatsApp account. Publish it on this number first.');
    const body = input.body?.replace(/\r\n/g, '\n').trim() || form.message_body;
    const live = form.published_definition ? isLiveForm(parseFormDefinition(form.published_definition)) : false;
    const token = flowToken(formId, randomBytes(6).toString('hex'));
    const m: InteractiveMessage = {
      kind: 'flow',
      body,
      flowId: form.external_flow_id,
      flowCta: form.message_cta,
      flowToken: token,
      formName: form.name,
      ...(live ? { live: true } : { screen: 'PAGE_A' }),
    };
    const errs = validateInteractive(m);
    if (errs.length) throw new FormError('invalid', errs[0]!);
    const r = await db.query<{ id: string }>(
      `insert into messages (workspace_id, channel, channel_account_id, contact_id, to_address, purpose, idempotency_key, status, pricing_category, rendered)
       values ($1, 'whatsapp', $2, $3, $4, 'service', $5, 'queued', 'service', $6) returning id`,
      [actor.workspaceId, w.channelAccountId, contactId, w.to, `auto:agent:${randomBytes(12).toString('hex')}`,
       { kind: 'agent_reply', text: interactivePreview(m), interactive: m, by: actor.userId, form_id: formId }],
    );
    // The live endpoint is the form's number; the token lets it greet this customer by name.
    await db.query(
      `insert into wa_form_tokens (workspace_id, token, form_id, contact_id, channel_account_id) values ($1, $2, $3, $4, $5)
       on conflict do nothing`,
      [actor.workspaceId, token, formId, contactId, form.channel_account_id ?? w.channelAccountId],
    );
    await audit(db, actor, 'inbox.form_sent', contactId, { message_id: r.rows[0]!.id, form_id: formId });
    return { messageId: r.rows[0]!.id };
  });
}

// ---------------------------------------------------------------------------
// Submissions (called from processInboundMessage inside its transaction)
// ---------------------------------------------------------------------------

/** Email addresses in a reply, hashed before the transaction (to link the contact's identity). */
export async function prepareFormReply(
  hasher: IdentityHasher | undefined,
  workspaceId: string,
  responseJson: string,
): Promise<{ emailHmacs: Map<string, Buffer> }> {
  const emailHmacs = new Map<string, Buffer>();
  if (!hasher) return { emailHmacs };
  const { values } = parseFlowResponse(responseJson);
  for (const v of Object.values(values)) {
    if (typeof v !== 'string') continue;
    const e = normalizeEmail(v);
    if (e && !emailHmacs.has(e) && emailHmacs.size < 3) emailHmacs.set(e, await hasher.hash(workspaceId, 'email', e));
  }
  return { emailHmacs };
}

export interface FormReplyOutcome {
  formId: string;
  responseId: string | null;
  preview: string;
  answers: FormAnswer[];
  optedIn: boolean;
  thankYouQueued: boolean;
}

/**
 * Store a submitted form and apply it to the contact: blank names and email are filled, the
 * birthday and custom fields are set, the tag is added and a ticked opt-in box records consent.
 */
export async function applyFormReply(
  db: Queryable,
  workspaceId: string,
  m: {
    inboundId: string; contactId: string | null; channelAccountId: string; responseJson: string; contextProviderMessageId: string | null;
    to: string | null; receivedAt: Date; providerMessageId: string; prepared?: { emailHmacs: Map<string, Buffer> };
  },
): Promise<FormReplyOutcome | null> {
  const { flowToken: token, values } = parseFlowResponse(m.responseJson);
  const sent = m.contextProviderMessageId
    ? await db.query<{ id: string; form_id: string | null }>(
        `select id, rendered->>'form_id' as form_id from messages where provider_message_id = $1 limit 1`,
        [m.contextProviderMessageId],
      )
    : null;
  const formId = parseFlowToken(token)?.formId ?? sent?.rows[0]?.form_id ?? null;
  if (!formId || !isUuid(formId)) return null;
  const f = await db.query<{ name: string; definition: unknown; published_definition: unknown; add_tag: string | null; thank_you: string | null }>(
    `select name, definition, published_definition, add_tag, thank_you from wa_forms where id = $1`,
    [formId],
  );
  const form = f.rows[0];
  if (!form) return null;
  const def = parseFormDefinition(form.published_definition ?? form.definition);
  const { answers, updates } = readAnswers(def, values as Record<string, FormValue>);
  const saved: Record<string, unknown> = {};
  let optedIn = false;
  if (m.contactId) {
    const c = await db.query<{ first_name: string | null; last_name: string | null; email: string | null }>(
      `select first_name, last_name, email::text as email from contacts where id = $1`,
      [m.contactId],
    );
    const cur = c.rows[0];
    if (cur) {
      const set: string[] = [];
      const params: unknown[] = [m.contactId];
      const add = (sql: string, v: unknown) => {
        params.push(v);
        set.push(sql.replace('$?', `$${params.length}`));
      };
      if (updates.firstName && !cur.first_name) {
        add('first_name = $?', updates.firstName);
        saved.first_name = updates.firstName;
      }
      if (updates.lastName && !cur.last_name) {
        add('last_name = $?', updates.lastName);
        saved.last_name = updates.lastName;
      }
      if (updates.email && !cur.email) {
        const hmac = m.prepared?.emailHmacs.get(updates.email);
        const owner = hmac
          ? await db.query<{ contact_id: string }>(`select contact_id from contact_identities where type = 'email' and value_hmac = $1`, [hmac])
          : null;
        const ownedByOther = owner?.rows[0] && owner.rows[0].contact_id !== m.contactId;
        if (!ownedByOther) {
          add('email = $?', updates.email);
          saved.email = updates.email;
          if (hmac)
            await db.query(
              `insert into contact_identities (workspace_id, contact_id, type, value, value_hmac) values ($1, $2, 'email', $3, $4)
               on conflict (workspace_id, type, value_hmac) do nothing`,
              [workspaceId, m.contactId, updates.email, hmac],
            );
        }
      }
      const attrs: Record<string, string> = { ...updates.attributes, ...(updates.birthday ? { birthday: updates.birthday } : {}) };
      if (Object.keys(attrs).length) {
        add('attributes = attributes || $?::jsonb', JSON.stringify(attrs));
        saved.attributes = attrs;
      }
      if (form.add_tag) {
        add('tags = (select array(select distinct unnest(tags || array[$?::text])))', form.add_tag);
        saved.tag = form.add_tag;
      }
      if (set.length) await db.query(`update contacts set ${set.join(', ')}, updated_at = now() where id = $1`, params);
      if (updates.optIn) {
        const k = await db.query<{ status: string }>(
          `select status::text from consents where contact_id = $1 and channel = 'whatsapp' and purpose = 'marketing'`,
          [m.contactId],
        );
        if (k.rows[0]?.status !== 'granted') {
          const notice = await db.query<{ version: number }>(
            `select version from consent_notices where channel = 'whatsapp' and purpose = 'marketing' and language = 'en'
                and published_at is not null and retired_at is null`,
          );
          const field = def.pages.flatMap((p) => p.fields).find((x) => x.saveTo === 'marketing_opt_in');
          await db.query(
            `insert into consent_events (workspace_id, contact_id, channel, purpose, action, notice_version, source, actor_type, actor_id, evidence, occurred_at)
             values ($1, $2, 'whatsapp', 'marketing', 'grant', $3, 'optin_form', 'contact', $2, $4, $5)`,
            [
              workspaceId, m.contactId, notice.rows[0] ? String(notice.rows[0].version) : 'form_opt_in',
              { form_id: formId, inbound_message_id: m.inboundId, provider_message_id: m.providerMessageId, notice_text: field?.label.slice(0, 500) ?? null },
              m.receivedAt,
            ],
          );
          optedIn = true;
          saved.opt_in = true;
        }
      }
    }
  }
  const preview = answersPreview(form.name, answers);
  const ins = await db.query<{ id: string }>(
    `insert into wa_form_responses (workspace_id, form_id, contact_id, channel_account_id, inbound_message_id, message_id, answers, saved, submitted_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     on conflict (workspace_id, inbound_message_id) do nothing returning id`,
    [workspaceId, formId, m.contactId, m.channelAccountId, m.inboundId, sent?.rows[0]?.id ?? null, JSON.stringify(answers), saved, m.receivedAt],
  );
  await db.query(
    `update inbound_messages set body = $2, payload = payload || jsonb_build_object('form_id', $3::text) where id = $1`,
    [m.inboundId, preview, formId],
  );
  let thankYouQueued = false;
  if (form.thank_you && m.contactId && m.to) {
    const r = await db.query(
      `insert into messages (workspace_id, channel, channel_account_id, contact_id, to_address, purpose, idempotency_key, status, pricing_category, rendered)
       select $1, 'whatsapp', $2, $3, $4, 'service', $5, 'queued', 'service', $6
        where not exists (select 1 from messages where idempotency_key = $5)`,
      [workspaceId, m.channelAccountId, m.contactId, m.to, `auto:form:${m.inboundId}`, { kind: 'form_thank_you', text: form.thank_you, form_id: formId }],
    );
    thankYouQueued = (r.rowCount ?? 0) > 0;
  }
  // G9: a product-finder quiz built on this form scores the answers and sends the picks.
  await applyQuizResult(db, workspaceId, {
    formId, contactId: m.contactId, values: values as Record<string, FormValue>, responseId: ins.rows[0]?.id ?? null,
    to: m.to, channelAccountId: m.channelAccountId, inboundId: m.inboundId,
  });
  return { formId, responseId: ins.rows[0]?.id ?? null, preview, answers, optedIn, thankYouQueued };
}

// ---------------------------------------------------------------------------
// Responses
// ---------------------------------------------------------------------------

export interface FormResponseRow {
  id: string;
  contactId: string | null;
  contactName: string | null;
  phone: string | null;
  answers: FormAnswer[];
  saved: Record<string, unknown>;
  submittedAt: Date;
}

export async function listFormResponses(pool: Pool, actor: Actor, formId: string, opts: { limit?: number } = {}): Promise<FormResponseRow[]> {
  assertCan(actor.role, 'contacts.read_pii');
  if (!isUuid(formId)) return [];
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{ id: string; contact_id: string | null; name: string | null; phone: string | null; answers: FormAnswer[]; saved: Record<string, unknown>; submitted_at: Date }>(
      `select r.id, r.contact_id, nullif(trim(concat_ws(' ', c.first_name, c.last_name)), '') as name, c.phone_e164 as phone,
              r.answers, r.saved, r.submitted_at
         from wa_form_responses r left join contacts c on c.id = r.contact_id
        where r.form_id = $1 order by r.submitted_at desc limit $2`,
      [formId, Math.min(Math.max(opts.limit ?? 200, 1), 5000)],
    );
    return r.rows.map((x) => ({
      id: x.id, contactId: x.contact_id, contactName: x.name, phone: x.phone,
      answers: Array.isArray(x.answers) ? x.answers : [], saved: x.saved ?? {}, submittedAt: x.submitted_at,
    }));
  });
}

const csvCell = (v: string) => {
  // Neutralise spreadsheet formulas and quote everything.
  const safe = /^[=+\-@\t\r]/.test(v) && !/^\+\d{7,15}$/.test(v) ? `'${v}` : v;
  return `"${safe.replace(/"/g, '""')}"`;
};

/** All responses as CSV: one column per question (in the form's order), then any older keys. */
export async function formResponsesCsv(pool: Pool, actor: Actor, formId: string): Promise<{ filename: string; csv: string } | null> {
  assertCan(actor.role, 'contacts.export_pii');
  const form = await getForm(pool, actor, formId);
  if (!form) return null;
  const rows = await listFormResponses(pool, actor, formId, { limit: 5000 });
  const def = form.publishedDefinition ?? form.definition;
  const keys = def.pages.flatMap((p) => p.fields.map((f) => ({ key: f.id, label: f.label })));
  for (const r of rows) for (const a of r.answers) if (!keys.some((k) => k.key === a.key)) keys.push({ key: a.key, label: a.label });
  const head = ['Submitted at', 'Name', 'Phone', ...keys.map((k) => k.label)];
  const lines = [head.map(csvCell).join(',')];
  for (const r of rows) {
    const by = new Map(r.answers.map((a) => [a.key, a.text]));
    lines.push([r.submittedAt.toISOString(), r.contactName ?? '', r.phone ?? '', ...keys.map((k) => by.get(k.key) ?? '')].map(csvCell).join(','));
  }
  const slug = form.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'form';
  return { filename: `${slug}-responses.csv`, csv: `${lines.join('\r\n')}\r\n` };
}

/** The latest form submissions of one contact (contact page and inbox side panel). */
export async function contactFormResponses(pool: Pool, actor: Actor, contactId: string): Promise<Array<{ formId: string; formName: string; answers: FormAnswer[]; submittedAt: Date }>> {
  assertCan(actor.role, 'contacts.read_pii');
  if (!isUuid(contactId)) return [];
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{ form_id: string; name: string; answers: FormAnswer[]; submitted_at: Date }>(
      `select r.form_id, f.name, r.answers, r.submitted_at from wa_form_responses r join wa_forms f on f.id = r.form_id
        where r.contact_id = $1 order by r.submitted_at desc limit 20`,
      [contactId],
    );
    return r.rows.map((x) => ({ formId: x.form_id, formName: x.name, answers: Array.isArray(x.answers) ? x.answers : [], submittedAt: x.submitted_at }));
  });
}

export const FORM_STARTER_LIST = FORM_STARTERS.map((s) => ({ key: s.key, name: s.name, description: s.description, category: s.category }));

/** The latest form sent to a sandbox number, for the "fill in as the customer" simulator. */
export async function latestFormSentTo(pool: Pool, actor: Actor, phone: string): Promise<{ formId: string; providerMessageId: string | null; flowToken: string; definition: FormDefinition; name: string } | null> {
  assertCan(actor.role, 'campaigns.send');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{ form_id: string; provider_message_id: string | null; token: string | null; definition: unknown; published_definition: unknown; name: string }>(
      `select m.rendered->>'form_id' as form_id, m.provider_message_id, m.rendered->'interactive'->>'flowToken' as token,
              f.definition, f.published_definition, f.name
         from messages m join wa_forms f on f.id::text = m.rendered->>'form_id'
        where m.to_address = $1 and m.rendered ? 'form_id' and m.rendered->>'kind' <> 'form_thank_you'
        order by m.created_at desc limit 1`,
      [phone],
    );
    const x = r.rows[0];
    if (!x) return null;
    return {
      formId: x.form_id, providerMessageId: x.provider_message_id, flowToken: x.token ?? flowToken(x.form_id, 'tpl'),
      definition: parseFormDefinition(x.published_definition ?? x.definition), name: x.name,
    };
  });
}

async function audit(db: Queryable, actor: Actor, action: string, targetId: string, after: Record<string, unknown>) {
  await db.query(
    `insert into audit_logs (workspace_id, actor_type, actor_id, actor_label, action, target_type, target_id, after)
     values ($1, 'user', $2, (select email::text from users where id = $2), $3, $4, $5, $6)`,
    [actor.workspaceId, actor.userId, action, action.startsWith('inbox.') ? 'contacts' : 'wa_forms', targetId, after],
  );
}

