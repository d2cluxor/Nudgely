'use server';

import { revalidatePath } from 'next/cache';
import { CONSENT_METHODS, IMPORT_FIELDS, type ImportMapping } from '@nudgely/core/csv';
import {
  CampaignError,
  ImportError,
  previewImport,
  setCampaignSegment,
  runImport,
  type ConsentDeclaration,
  type ImportPreview,
  type ImportRequest,
  type ImportResult,
} from '@nudgely/db';
import { appPool } from '@/lib/db';
import { identityHasher } from '@/lib/keys';
import { requireMembership } from '@/lib/session';

export interface ImportPayload {
  fileName: string;
  csvText: string;
  mapping: ImportMapping;
  declarations: ConsentDeclaration[];
  tag?: string;
  /** Save the file's contacts as a list with this name. */
  listName?: string;
  /** Opened from a draft campaign: the list becomes its audience. */
  campaignId?: string;
}

const MAX_BYTES = 10 * 1024 * 1024;

/** Server actions take any serialisable input: re-check every field's shape here. */
function toRequest(p: ImportPayload): ImportRequest | string {
  if (typeof p?.csvText !== 'string' || typeof p.fileName !== 'string') return 'Choose a CSV file.';
  if (p.csvText.length > MAX_BYTES) return 'The file is larger than 10 MB.';
  const mapping: ImportMapping = {};
  for (const [k, v] of Object.entries(p.mapping ?? {})) {
    if (!(IMPORT_FIELDS as readonly string[]).includes(k) || !Number.isInteger(v))
      return 'The column choices are not valid.';
    mapping[k as keyof ImportMapping] = v as number;
  }
  if (!Array.isArray(p.declarations) || p.declarations.length > 2)
    return 'The consent details are not valid.';
  const declarations: ConsentDeclaration[] = p.declarations.map((d) => ({
    channel: d?.channel === 'email' ? 'email' : 'whatsapp',
    method: (CONSENT_METHODS as readonly string[]).includes(d?.method) ? d.method : ('' as never),
    noticeText: String(d?.noticeText ?? '').slice(0, 1000),
    collectedOn: String(d?.collectedOn ?? ''),
    attested: d?.attested === true,
  }));
  return {
    fileName: p.fileName,
    csvText: p.csvText,
    mapping,
    declarations,
    tag: typeof p.tag === 'string' ? p.tag : undefined,
    listName:
      typeof p.listName === 'string' && p.listName.trim() ? p.listName.slice(0, 100) : undefined,
  };
}

function friendly(err: unknown): string | null {
  if (err instanceof ImportError) return err.message;
  if (err instanceof Error && err.name === 'ForbiddenError')
    return 'Your role cannot import contacts or record consent.';
  return null;
}

export async function previewImportAction(
  slug: string,
  payload: ImportPayload,
): Promise<{ error?: string; preview?: ImportPreview }> {
  const { user, membership } = await requireMembership(slug);
  const req = toRequest(payload);
  if (typeof req === 'string') return { error: req };
  try {
    const preview = await previewImport(
      appPool(),
      identityHasher(),
      { workspaceId: membership.workspaceId, userId: user.id, role: membership.role },
      req,
    );
    return { preview };
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
}

export async function runImportAction(
  slug: string,
  payload: ImportPayload,
): Promise<{
  error?: string;
  result?: ImportResult;
  campaign?: { id: string; name: string; error?: string };
}> {
  const { user, membership } = await requireMembership(slug);
  const req = toRequest(payload);
  if (typeof req === 'string') return { error: req };
  const actor = { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
  try {
    const result = await runImport(appPool(), identityHasher(), actor, req);
    revalidatePath(`/w/${slug}/audience`);
    revalidatePath(`/w/${slug}/audience/import`);
    const campaignId = typeof payload.campaignId === 'string' ? payload.campaignId : '';
    if (campaignId && result.segmentId) {
      try {
        const c = await setCampaignSegment(appPool(), actor, campaignId, result.segmentId);
        revalidatePath(`/w/${slug}/campaigns/${campaignId}`);
        return { result, campaign: { id: campaignId, name: c.name } };
      } catch (err) {
        if (err instanceof CampaignError)
          return { result, campaign: { id: campaignId, name: '', error: err.message } };
        throw err;
      }
    }
    return { result };
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
}
