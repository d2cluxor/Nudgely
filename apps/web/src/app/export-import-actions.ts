'use server';

import { revalidatePath } from 'next/cache';
import {
  MOVE_IN_FIELDS,
  MOVE_IN_PROVIDERS,
  type MoveInPlan,
  type MoveInProvider,
} from '@nudgely/core/move-in';
import { CONSENT_METHODS, type ConsentMethod } from '@nudgely/core/csv';
import {
  ExportError,
  MoveInError,
  confirmChatImport,
  discardChatUpload,
  importApprovedTemplates,
  listChannelAccounts,
  queueMoveInContacts,
  sendAccount,
  startSegmentExport,
  uploadChatExport,
  type ChatPreview,
  type MoveInConsent,
} from '@nudgely/db';
import { contextForAccount, metaProvider } from '@nudgely/adapters';
import { ProviderError } from '@nudgely/core/ports';
import { appPool } from '@/lib/db';
import { credentialVault } from '@/lib/keys';
import { requireRealMembership as requireMembership } from '@/lib/session';

async function actorFor(slug: string) {
  const { user, membership } = await requireMembership(slug);
  return { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
}

function friendly(err: unknown): string | null {
  if (err instanceof ExportError || err instanceof MoveInError) return err.message;
  if (err instanceof Error && err.name === 'ForbiddenError')
    return 'Your role cannot do this. Ask an owner or admin.';
  return null;
}

// ---------------------------------------------------------------------------
// Segment export
// ---------------------------------------------------------------------------
export interface ExportActionResult {
  error?: string;
  /** Small segment: the file itself. */
  file?: { name: string; csv: string; rows: number };
  /** Large segment: being prepared in the background. */
  queued?: { rows: number };
}

export async function exportSegmentAction(
  slug: string,
  segmentId: string,
  columns: string[],
): Promise<ExportActionResult> {
  const actor = await actorFor(slug);
  try {
    const r = await startSegmentExport(appPool(), actor, String(segmentId), {
      columns: Array.isArray(columns) ? columns.slice(0, 40).map(String) : [],
    });
    revalidatePath(`/w/${slug}/audience/segments/${segmentId}`);
    return r.delivery === 'direct'
      ? { file: { name: r.fileName, csv: r.csv, rows: r.rows } }
      : { queued: { rows: r.rows } };
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Move in: contacts from another provider
// ---------------------------------------------------------------------------
export interface MoveInContactsPayload {
  fileName: string;
  csvText: string;
  provider: string;
  plan: MoveInPlan;
  consent: MoveInConsent | null;
  tag?: string;
  listName?: string;
}

/** Server actions take any serialisable input: every field is re-checked here. */
function cleanPlan(p: unknown): MoveInPlan | null {
  const raw = p as { mapping?: Record<string, unknown>; attributes?: unknown };
  if (
    !raw ||
    typeof raw !== 'object' ||
    typeof raw.mapping !== 'object' ||
    !Array.isArray(raw.attributes)
  )
    return null;
  const mapping: MoveInPlan['mapping'] = {};
  for (const [k, v] of Object.entries(raw.mapping ?? {})) {
    if (!(MOVE_IN_FIELDS as readonly string[]).includes(k) || !Number.isInteger(v)) return null;
    mapping[k as keyof MoveInPlan['mapping']] = v as number;
  }
  const attributes = (raw.attributes as Array<{ column?: unknown; key?: unknown }>)
    .slice(0, 40)
    .map((a) => ({
      column: Number(a?.column),
      key: String(a?.key ?? ''),
    }));
  return { mapping, attributes };
}

export async function queueMoveInContactsAction(
  slug: string,
  payload: MoveInContactsPayload,
): Promise<{ error?: string; jobId?: string; rows?: number }> {
  const actor = await actorFor(slug);
  if (typeof payload?.csvText !== 'string' || typeof payload.fileName !== 'string')
    return { error: 'Choose a CSV file.' };
  const plan = cleanPlan(payload.plan);
  if (!plan) return { error: 'The column choices are not valid.' };
  const provider = (MOVE_IN_PROVIDERS as readonly string[]).includes(payload.provider)
    ? (payload.provider as MoveInProvider)
    : 'other';
  const c = payload.consent;
  const consent: MoveInConsent | null = c
    ? {
        method: (CONSENT_METHODS as readonly string[]).includes(c.method)
          ? (c.method as ConsentMethod)
          : ('' as never),
        noticeText: String(c.noticeText ?? '').slice(0, 1000),
        collectedOn: String(c.collectedOn ?? ''),
        proofNote: String(c.proofNote ?? '').slice(0, 500),
        attested: c.attested === true,
      }
    : null;
  try {
    const r = await queueMoveInContacts(appPool(), actor, {
      fileName: payload.fileName,
      csvText: payload.csvText,
      provider,
      plan,
      consent,
      ...(typeof payload.tag === 'string' ? { tag: payload.tag } : {}),
      ...(typeof payload.listName === 'string' ? { listName: payload.listName } : {}),
    });
    revalidatePath(`/w/${slug}/audience/move-in`);
    return r;
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Move in: WhatsApp chat exports
// ---------------------------------------------------------------------------
export async function uploadChatExportAction(
  slug: string,
  form: FormData,
): Promise<{
  error?: string;
  chats?: ChatPreview[];
  failed?: Array<{ file: string; error: string }>;
}> {
  const actor = await actorFor(slug);
  const files = form.getAll('files').filter((f): f is File => f instanceof File && f.size > 0);
  if (!files.length) return { error: 'Choose one or more exported chats (.txt or .zip).' };
  if (files.length > 20) return { error: 'Upload up to 20 chats at a time.' };
  const chats: ChatPreview[] = [];
  const failed: Array<{ file: string; error: string }> = [];
  for (const f of files) {
    try {
      chats.push(
        await uploadChatExport(appPool(), actor, {
          fileName: f.name,
          bytes: new Uint8Array(await f.arrayBuffer()),
        }),
      );
    } catch (err) {
      const msg = friendly(err);
      if (!msg) throw err;
      failed.push({ file: f.name.slice(0, 100), error: msg });
    }
  }
  return { chats, failed };
}

export async function confirmChatImportAction(
  slug: string,
  jobId: string,
  input: { businessAuthor: string; customerPhone: string; customerName?: string },
): Promise<{ error?: string; ok?: boolean }> {
  const actor = await actorFor(slug);
  try {
    await confirmChatImport(appPool(), actor, String(jobId), {
      businessAuthor: String(input?.businessAuthor ?? ''),
      customerPhone: String(input?.customerPhone ?? ''),
      customerName: typeof input?.customerName === 'string' ? input.customerName : undefined,
    });
    revalidatePath(`/w/${slug}/audience/move-in`);
    return { ok: true };
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
}

export async function discardChatUploadAction(slug: string, jobId: string): Promise<void> {
  const actor = await actorFor(slug);
  await discardChatUpload(appPool(), actor, String(jobId));
}

// ---------------------------------------------------------------------------
// Move in: approved templates from Meta
// ---------------------------------------------------------------------------
export async function importTemplatesAction(
  slug: string,
): Promise<{ error?: string; note?: string; skipped?: Array<{ name: string; reason: string }> }> {
  const actor = await actorFor(slug);
  try {
    const accounts = await listChannelAccounts(appPool(), actor);
    const account = accounts.find(
      (a) => a.channel === 'whatsapp' && a.status === 'active' && a.provider === 'meta_cloud',
    );
    if (!account) return { error: 'Connect your WhatsApp number first (Settings, Channels).' };
    const a = await sendAccount(appPool(), credentialVault(), actor.workspaceId, account.id);
    if (!a) return { error: 'Connect your WhatsApp number first (Settings, Channels).' };
    const meta = metaProvider();
    const ctx = contextForAccount(actor.workspaceId, a);
    const items = [];
    let cursor: string | undefined;
    for (let page = 0; page < 20; page++) {
      const r = await meta.listTemplates(ctx, cursor);
      items.push(...r.items);
      if (!r.next) break;
      cursor = r.next;
    }
    const res = await importApprovedTemplates(appPool(), actor, account.id, items);
    revalidatePath(`/w/${slug}/templates`);
    const n = res.imported.length;
    return {
      note: n
        ? `Imported ${n} approved template${n === 1 ? '' : 's'}.${res.alreadyHere ? ` ${res.alreadyHere} were already here.` : ''}`
        : res.alreadyHere
          ? `All ${res.alreadyHere} approved templates are already here.`
          : 'No approved templates found on your WhatsApp Business Account.',
      skipped: res.skipped.map((s) => ({ name: `${s.name} (${s.language})`, reason: s.reason })),
    };
  } catch (err) {
    if (err instanceof ProviderError)
      return { error: 'WhatsApp did not answer. Try again in a minute.' };
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
}
