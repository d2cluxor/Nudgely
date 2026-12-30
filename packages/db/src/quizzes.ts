import { randomBytes } from 'node:crypto';
import {
  assertCan,
  flowToken,
  isLiveForm,
  parseFormDefinition,
  parseQuizDefinition,
  quizResultMessage,
  quizStarter,
  quizToForm,
  rankProducts,
  scoreQuiz,
  validQuizKeyword,
  validateInteractive,
  validateQuiz,
  BLANK_QUIZ,
  QUIZ_STARTERS,
  type FormValue,
  type InteractiveMessage,
  type QuizDefinition,
  type QuizProduct,
  type WorkspaceRole,
} from '@nudgely/core';
import { queueService } from './chat-menu';
import { withWorkspace, type Pool, type Queryable } from './with-workspace';

/**
 * Product-finder quizzes (G9, migration 096). A quiz owns a WhatsApp form (wa_forms): saving
 * the quiz rewrites the form's draft, and the form is published on Templates → Forms like any
 * other. When the form comes back (applyFormReply), applyQuizResult scores it, sends the picks
 * and stores the result. A live quiz can start from a keyword the customer sends.
 */

export class QuizError extends Error {
  constructor(
    readonly code: 'invalid' | 'not_found',
    message: string,
    readonly details: string[] = [],
  ) {
    super(message);
    this.name = 'QuizError';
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

async function audit(db: Queryable, actor: Actor, action: string, targetId: string, after: Record<string, unknown>) {
  await db.query(
    `insert into audit_logs (workspace_id, actor_type, actor_id, actor_label, action, target_type, target_id, after)
     values ($1, 'user', $2, (select email::text from users where id = $2), $3, 'product_quizzes', $4, $5)`,
    [actor.workspaceId, actor.userId, action, targetId, after],
  );
}

export const QUIZ_STARTER_LIST = QUIZ_STARTERS.map((s) => ({ key: s.key, name: s.name, description: s.description, keyword: s.keyword }));

export type QuizStatus = 'draft' | 'live' | 'archived';

export interface QuizRow {
  id: string;
  name: string;
  status: QuizStatus;
  startKeyword: string | null;
  formId: string;
  formStatus: string;
  completions: number;
  updatedAt: Date;
}

export interface QuizDetail extends QuizRow {
  definition: QuizDefinition;
  messageBody: string;
  problems: string[];
  /** The form's draft differs from what is published on WhatsApp. */
  formNeedsPublish: boolean;
  /** wa.me link that starts the quiz (needs a keyword and a number with a phone). */
  startLink: string | null;
}

export async function listQuizzes(pool: Pool, actor: Actor): Promise<QuizRow[]> {
  assertCan(actor.role, 'templates.read');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{ id: string; name: string; status: QuizStatus; start_keyword: string | null; form_id: string; form_status: string; n: number; updated_at: Date }>(
      `select q.id, q.name, q.status, q.start_keyword, q.form_id, f.status as form_status, q.updated_at,
              (select count(*)::int from quiz_results r where r.quiz_id = q.id) as n
         from product_quizzes q join wa_forms f on f.id = q.form_id
        where q.status <> 'archived' order by q.updated_at desc`,
    );
    return r.rows.map((x) => ({
      id: x.id, name: x.name, status: x.status, startKeyword: x.start_keyword, formId: x.form_id, formStatus: x.form_status,
      completions: x.n, updatedAt: x.updated_at,
    }));
  });
}

export async function getQuiz(pool: Pool, actor: Actor, id: string): Promise<QuizDetail | null> {
  assertCan(actor.role, 'templates.read');
  if (!isUuid(id)) return null;
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{
      id: string; name: string; status: QuizStatus; start_keyword: string | null; form_id: string; form_status: string; updated_at: Date;
      definition: unknown; message_body: string; form_definition: unknown; published_definition: unknown; phone: string | null; n: number;
    }>(
      `select q.id, q.name, q.status, q.start_keyword, q.form_id, f.status as form_status, q.updated_at, q.definition,
              f.message_body, f.definition as form_definition, f.published_definition,
              (select a.phone_e164 from channel_accounts a where a.id = f.channel_account_id or (f.channel_account_id is null and a.channel = 'whatsapp' and a.status = 'active')
                order by (a.id = f.channel_account_id) desc nulls last limit 1) as phone,
              (select count(*)::int from quiz_results r where r.quiz_id = q.id) as n
         from product_quizzes q join wa_forms f on f.id = q.form_id where q.id = $1`,
      [id],
    );
    const x = r.rows[0];
    if (!x) return null;
    const definition = parseQuizDefinition(x.definition);
    return {
      id: x.id, name: x.name, status: x.status, startKeyword: x.start_keyword, formId: x.form_id, formStatus: x.form_status,
      completions: x.n, updatedAt: x.updated_at, definition, messageBody: x.message_body, problems: validateQuiz(definition),
      formNeedsPublish: JSON.stringify(x.published_definition ?? null) !== JSON.stringify(x.form_definition),
      startLink: x.start_keyword && x.phone ? `https://wa.me/${x.phone.replace(/[^0-9]/g, '')}?text=${x.start_keyword}` : null,
    };
  });
}

async function uniqueFormName(db: Queryable, base: string, exceptId: string | null = null): Promise<string> {
  const r = await db.query<{ name: string }>(`select name from wa_forms where archived_at is null and ($1::uuid is null or id <> $1)`, [exceptId]);
  const taken = new Set(r.rows.map((x) => x.name.toLowerCase()));
  const b = base.slice(0, 74);
  if (!taken.has(b.toLowerCase())) return b;
  for (let i = 2; i < 100; i++) if (!taken.has(`${b} (${i})`.toLowerCase())) return `${b} (${i})`;
  return `${b.slice(0, 64)} ${randomBytes(3).toString('hex')}`;
}

/** A new quiz (from a ready-made one or blank) and the WhatsApp form behind it. */
export async function createQuiz(pool: Pool, actor: Actor, input: { starterKey?: string | null; name?: string | null }): Promise<string> {
  assertCan(actor.role, 'templates.write');
  const starter = input.starterKey ? quizStarter(input.starterKey) : undefined;
  if (input.starterKey && !starter) throw new QuizError('invalid', 'Unknown ready-made quiz.');
  const name = (input.name?.trim() || starter?.name || 'Product finder').slice(0, 80);
  const def = starter?.definition ?? BLANK_QUIZ;
  return withWorkspace(pool, ctx(actor), async (db) => {
    const formName = await uniqueFormName(db, `Quiz: ${name}`);
    const f = await db.query<{ id: string }>(
      `insert into wa_forms (workspace_id, name, category, starter_key, definition, message_body, message_cta, created_by)
       values ($1, $2, 'OTHER', null, $3, $4, 'Start the quiz', $5) returning id`,
      [actor.workspaceId, formName, quizToForm(name, def), `${def.intro || 'Answer a few quick questions and we will pick products for you.'}`.slice(0, 1024), actor.userId],
    );
    const q = await db.query<{ id: string }>(
      `insert into product_quizzes (workspace_id, form_id, name, starter_key, definition, created_by) values ($1, $2, $3, $4, $5, $6) returning id`,
      [actor.workspaceId, f.rows[0]!.id, name, starter?.key ?? null, def, actor.userId],
    );
    const id = q.rows[0]!.id;
    await audit(db, actor, 'quiz.created', id, { name, starter: starter?.key ?? null, form_id: f.rows[0]!.id });
    return id;
  });
}

/** Save the quiz; its form's draft is rewritten (publish it again on WhatsApp to update live chats). */
export async function saveQuiz(
  pool: Pool,
  actor: Actor,
  id: string,
  input: { name: string; definition: unknown; startKeyword: string | null; messageBody: string },
): Promise<{ problems: string[] }> {
  assertCan(actor.role, 'templates.write');
  if (!isUuid(id)) throw new QuizError('not_found', 'Quiz not found.');
  const name = input.name.trim().slice(0, 80);
  if (!name) throw new QuizError('invalid', 'Give the quiz a name.');
  const keyword = input.startKeyword?.trim().toLowerCase() || null;
  const kErr = keyword ? validQuizKeyword(keyword) : null;
  if (kErr) throw new QuizError('invalid', kErr);
  const body = input.messageBody.replace(/\r\n/g, '\n').trim();
  if (!body || body.length > 1024) throw new QuizError('invalid', 'Write the message sent with the quiz (up to 1024 characters).');
  const def = parseQuizDefinition(input.definition);
  if (def.questions.length > 5 || def.questions.some((q) => q.options.length > 10))
    throw new QuizError('invalid', 'Keep to 5 questions and 10 answers per question.');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const cur = await db.query<{ form_id: string; status: QuizStatus }>(`select form_id, status from product_quizzes where id = $1`, [id]);
    const row = cur.rows[0];
    if (!row || row.status === 'archived') throw new QuizError('not_found', 'Quiz not found.');
    const problems = validateQuiz(def);
    if (row.status === 'live' && problems.length) throw new QuizError('invalid', `Fix this before saving a live quiz: ${problems[0]}`, problems);
    if (keyword) {
      const dup = await db.query(`select 1 from product_quizzes where start_keyword = $1 and id <> $2 and status <> 'archived'`, [keyword, id]);
      if (dup.rowCount) throw new QuizError('invalid', `Another quiz already starts with “${keyword}”.`);
      const menu = await db.query(`select 1 from inbound_keyword_rules where lower(pattern::text) = $1 and is_active`, [keyword]);
      if (menu.rowCount) throw new QuizError('invalid', `“${keyword}” is already a keyword rule. Pick another word.`);
    }
    await db.query(`update product_quizzes set name = $2, definition = $3, start_keyword = $4, updated_at = now() where id = $1`, [id, name, def, keyword]);
    const formName = await uniqueFormName(db, `Quiz: ${name}`, row.form_id);
    await db.query(
      `update wa_forms set name = $2, definition = $3, message_body = $4, message_cta = 'Start the quiz', add_tag = null, thank_you = null, updated_at = now()
        where id = $1`,
      [row.form_id, formName, quizToForm(name, def), body],
    );
    await audit(db, actor, 'quiz.saved', id, { name, questions: def.questions.length, keyword });
    return { problems };
  });
}

export async function setQuizStatus(pool: Pool, actor: Actor, id: string, status: QuizStatus): Promise<void> {
  assertCan(actor.role, 'templates.write');
  if (!isUuid(id)) throw new QuizError('not_found', 'Quiz not found.');
  await withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{ status: QuizStatus; definition: unknown; form_status: string }>(
      `select q.status, q.definition, f.status as form_status from product_quizzes q join wa_forms f on f.id = q.form_id where q.id = $1`,
      [id],
    );
    const row = r.rows[0];
    if (!row) throw new QuizError('not_found', 'Quiz not found.');
    if (row.status === 'archived') throw new QuizError('invalid', 'An archived quiz cannot come back. Make a new one.');
    if (status === 'live') {
      const problems = validateQuiz(parseQuizDefinition(row.definition));
      if (problems.length) throw new QuizError('invalid', problems[0]!, problems);
      if (row.form_status !== 'published') throw new QuizError('invalid', 'Publish the quiz form on WhatsApp first (Templates → Forms).');
    }
    await db.query(`update product_quizzes set status = $2, updated_at = now() where id = $1`, [id, status]);
    await audit(db, actor, `quiz.${status}`, id, { from: row.status, to: status });
  });
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

export interface QuizReport {
  completions: number;
  results: Array<{ target: string; title: string; count: number }>;
  answers: Array<{ question: string; options: Array<{ label: string; count: number }> }>;
  /** Orders by people who finished the quiz, within 14 days after. */
  orders: number;
  revenue: number;
}

export async function quizReport(pool: Pool, actor: Actor, id: string): Promise<QuizReport | null> {
  assertCan(actor.role, 'templates.read');
  if (!isUuid(id)) return null;
  return withWorkspace(pool, ctx(actor), async (db) => {
    const q = await db.query<{ definition: unknown }>(`select definition from product_quizzes where id = $1`, [id]);
    if (!q.rows[0]) return null;
    const def = parseQuizDefinition(q.rows[0].definition);
    const rows = await db.query<{ answers: Record<string, string[]>; result_target: string | null }>(
      `select answers, result_target from quiz_results where quiz_id = $1 order by created_at desc limit 20000`,
      [id],
    );
    const byResult = new Map<string, number>();
    const counts = new Map<string, Map<string, number>>();
    for (const r of rows.rows) {
      if (r.result_target) byResult.set(r.result_target, (byResult.get(r.result_target) ?? 0) + 1);
      for (const [qid, labels] of Object.entries(r.answers ?? {})) {
        const m = counts.get(qid) ?? new Map<string, number>();
        for (const l of Array.isArray(labels) ? labels : []) m.set(l, (m.get(l) ?? 0) + 1);
        counts.set(qid, m);
      }
    }
    const o = await db.query<{ orders: number; revenue: string }>(
      `select count(distinct o.id)::int as orders, coalesce(sum(o.total), 0)::text as revenue
         from (select distinct on (contact_id) contact_id, created_at from quiz_results where quiz_id = $1 and contact_id is not null order by contact_id, created_at) r
         join orders o on o.contact_id = r.contact_id and o.placed_at >= r.created_at and o.placed_at < r.created_at + interval '14 days' and o.cancelled_at is null`,
      [id],
    );
    return {
      completions: rows.rows.length,
      results: [...byResult.entries()]
        .map(([target, count]) => ({ target, title: def.results.find((x) => x.target === target)?.title ?? target, count }))
        .sort((a, b) => b.count - a.count),
      answers: def.questions.map((qq) => ({
        question: qq.text,
        options: qq.options.map((op) => ({ label: op.label, count: counts.get(qq.id)?.get(op.label) ?? 0 })),
      })),
      orders: o.rows[0]?.orders ?? 0,
      revenue: Number(o.rows[0]?.revenue ?? 0),
    };
  });
}

// ---------------------------------------------------------------------------
// Inbound: start by keyword, and score a finished quiz
// ---------------------------------------------------------------------------

const REF_RE = /\(\s*ref\s*[:-]?\s*[A-Za-z0-9]{2,12}\s*\)/gi;

/**
 * A customer sent a live quiz's keyword (also from a link or QR code with that message): send
 * the quiz form in the chat. Called from processInboundMessage (the 24-hour window is open).
 */
export async function startQuizByKeyword(
  db: Queryable,
  workspaceId: string,
  m: { contactId: string; to: string; channelAccountId: string; text: string | null; inboundId: string },
): Promise<{ quizId: string; messageId: string | null } | null> {
  const word = (m.text ?? '').replace(REF_RE, ' ').trim().toLowerCase().replace(/[!.?\s]+$/g, '');
  if (!/^[a-z0-9]{2,20}$/.test(word)) return null;
  const r = await db.query<{ id: string; form_id: string; name: string; external_flow_id: string | null; message_body: string; message_cta: string; published_definition: unknown; channel_account_id: string | null }>(
    `select q.id, q.form_id, f.name, f.external_flow_id, f.message_body, f.message_cta, f.published_definition, f.channel_account_id
       from product_quizzes q join wa_forms f on f.id = q.form_id and f.status = 'published' and f.archived_at is null
      where q.status = 'live' and q.start_keyword = $1`,
    [word],
  );
  const q = r.rows[0];
  if (!q || !q.external_flow_id) return null;
  const token = flowToken(q.form_id, randomBytes(6).toString('hex'));
  const live = q.published_definition ? isLiveForm(parseFormDefinition(q.published_definition)) : false;
  const msg: InteractiveMessage = {
    kind: 'flow',
    body: q.message_body,
    flowId: q.external_flow_id,
    flowCta: q.message_cta,
    flowToken: token,
    formName: q.name,
    ...(live ? { live: true } : { screen: 'PAGE_A' }),
  };
  if (validateInteractive(msg).length) return null;
  const messageId = await queueService(db, workspaceId, {
    contactId: m.contactId, to: m.to, channelAccountId: m.channelAccountId, key: `auto:quiz_start:${m.inboundId}`, kind: 'quiz_start', interactive: msg,
  });
  await db.query(
    `insert into wa_form_tokens (workspace_id, token, form_id, contact_id, channel_account_id) values ($1, $2, $3, $4, $5) on conflict do nothing`,
    [workspaceId, token, q.form_id, m.contactId, q.channel_account_id ?? m.channelAccountId],
  );
  await db.query(`update inbound_messages set payload = payload || jsonb_build_object('quiz_id', $2::text) where id = $1`, [m.inboundId, q.id]);
  return { quizId: q.id, messageId };
}

/**
 * Called from applyFormReply when a quiz form comes back: score the answers, send the picks,
 * tag the contact with the winning result and store the result. Answers are already saved on
 * the contact by the form's own rules (custom fields).
 */
export async function applyQuizResult(
  db: Queryable,
  workspaceId: string,
  m: { formId: string; contactId: string | null; values: Record<string, FormValue>; responseId: string | null; to: string | null; channelAccountId: string; inboundId: string },
): Promise<{ quizId: string; resultTarget: string | null; products: number; messageQueued: boolean } | null> {
  const q = await db.query<{ id: string; name: string; definition: unknown }>(
    `select id, name, definition from product_quizzes where form_id = $1 and status <> 'archived'`,
    [m.formId],
  );
  const quiz = q.rows[0];
  if (!quiz) return null;
  const def = parseQuizDefinition(quiz.definition);
  const score = scoreQuiz(def, m.values);
  const positive = score.targets.filter((t) => t.points > 0);
  const tags = positive.filter((t) => t.target.startsWith('tag:')).map((t) => t.target.slice(4));
  const types = positive.filter((t) => t.target.startsWith('type:')).map((t) => t.target.slice(5));
  const p = await db.query<{ id: string; title: string; url: string | null; tags: string[]; product_type: string | null; available: boolean; retailer_id: string | null }>(
    `select p.id, p.title, p.url, p.tags, p.product_type,
            coalesce(bool_or(v.inventory_quantity is null or v.inventory_quantity > 0), true) as available,
            (select c.retailer_id from catalog_products c
              where c.channel_account_id = $3
                and c.retailer_id in (select v2.sku from product_variants v2 where v2.product_id = p.id and v2.sku is not null
                                      union all select v2.external_id from product_variants v2 where v2.product_id = p.id
                                      union all select p.external_id)
              order by c.retailer_id limit 1) as retailer_id
       from products p left join product_variants v on v.product_id = p.id
      where p.status = 'active'
        and (exists (select 1 from unnest(p.tags) t where lower(t) = any($1::text[])) or lower(coalesce(p.product_type, '')) = any($2::text[]))
      group by p.id
      limit 500`,
    [tags, types, m.channelAccountId],
  );
  const products: QuizProduct[] = p.rows.map((x) => ({
    id: x.id, title: x.title, url: x.url, tags: x.tags ?? [], productType: x.product_type, available: x.available, retailerId: x.retailer_id,
  }));
  const picks = rankProducts(products, score.targets, def.productCount);
  const cat = await db.query<{ catalog_id: string | null }>(`select catalog_id from channel_accounts where id = $1`, [m.channelAccountId]);
  const msg = quizResultMessage({ quizName: quiz.name, result: score.result, products: picks, catalogId: cat.rows[0]?.catalog_id ?? null });
  let messageId: string | null = null;
  if (m.contactId && m.to) {
    messageId = await queueService(db, workspaceId, {
      contactId: m.contactId, to: m.to, channelAccountId: m.channelAccountId, key: `auto:quiz:${m.inboundId}`, kind: 'quiz_result',
      ...(msg.interactive && !validateInteractive(msg.interactive).length ? { interactive: msg.interactive } : { text: msg.text }),
    });
    if (score.result?.tag)
      await db.query(`update contacts set tags = (select array(select distinct unnest(tags || array[$2::text]))), updated_at = now() where id = $1`, [
        m.contactId,
        score.result.tag,
      ]);
    await db.query(
      `update contacts set attributes = attributes || jsonb_build_object('quiz_result', $2::text), updated_at = now() where id = $1`,
      [m.contactId, score.result?.title ?? 'no match'],
    );
  }
  await db.query(
    `insert into quiz_results (workspace_id, quiz_id, contact_id, response_id, answers, scores, result_target, product_ids, message_id)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     on conflict (workspace_id, response_id) where response_id is not null do nothing`,
    [workspaceId, quiz.id, m.contactId, m.responseId, score.answers, JSON.stringify(score.targets.slice(0, 20)), score.result?.target ?? null,
     picks.map((x) => x.id), messageId],
  );
  return { quizId: quiz.id, resultTarget: score.result?.target ?? null, products: picks.length, messageQueued: Boolean(messageId) };
}
