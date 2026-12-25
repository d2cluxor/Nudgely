'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import {
  TEMPLATE_CATEGORIES,
  TEMPLATE_LANGUAGES,
  parseDraft,
  type TemplateCategory,
} from '@nudgely/core/templates';
import { whatsAppProviderFor } from '@nudgely/adapters';
import {
  TemplateError,
  TemplateMediaError,
  createTemplate,
  deleteTemplate,
  listChannelAccounts,
  saveTemplate,
  setTemplateTtl,
  submitTemplate,
  uploadTemplateMedia,
} from '@nudgely/db';
import { appPool } from '@/lib/db';
import { accountContext } from '@/lib/whatsapp';
import { requireMembership } from '@/lib/session';
import { libraryDraft } from '@nudgely/core/template-library';
import { linkBase } from '@/lib/links';
import type { FormState } from './actions';

function friendly(err: unknown): string | null {
  if (err instanceof TemplateError) return err.message;
  if (err instanceof Error && err.name === 'ForbiddenError')
    return 'Your role cannot change templates.';
  return null;
}

async function actorFor(slug: string) {
  const { user, membership } = await requireMembership(slug);
  return { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
}

export async function createTemplateAction(
  slug: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const actor = await actorFor(slug);
  const draft = libraryDraft(String(form.get('starter') ?? ''), linkBase());
  const name = String(form.get('name') ?? '').trim() || draft?.name || '';
  const category = (draft?.category ?? String(form.get('category') ?? '')) as TemplateCategory;
  const language = draft?.language ?? String(form.get('language') ?? 'en');
  if (!TEMPLATE_CATEGORIES.includes(category)) return { error: 'Choose a category.' };
  if (!TEMPLATE_LANGUAGES.some((l) => l.code === language)) return { error: 'Choose a language.' };
  let id: string;
  try {
    ({ id } = await createTemplate(appPool(), actor, { name, category, language }));
    if (draft) await saveTemplate(appPool(), actor, id, { ...draft, name });
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
  revalidatePath(`/w/${slug}/templates`);
  redirect(`/w/${slug}/templates/${id}`);
}

export async function addLanguageAction(
  slug: string,
  sourceId: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const actor = await actorFor(slug);
  const language = String(form.get('language') ?? '');
  const name = String(form.get('name') ?? '');
  const category = String(form.get('category') ?? '') as TemplateCategory;
  if (!TEMPLATE_LANGUAGES.some((l) => l.code === language)) return { error: 'Choose a language.' };
  if (!TEMPLATE_CATEGORIES.includes(category)) return { error: 'Choose a category.' };
  let id: string;
  try {
    ({ id } = await createTemplate(appPool(), actor, {
      name,
      category,
      language,
      copyFromId: sourceId,
    }));
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
  revalidatePath(`/w/${slug}/templates`);
  redirect(`/w/${slug}/templates/${id}`);
}

export async function saveTemplateAction(
  slug: string,
  id: string,
  input: unknown,
): Promise<{ error?: string; version?: number; newVersion?: boolean; name?: string }> {
  const actor = await actorFor(slug);
  const draft = parseDraft(input);
  if (!draft) return { error: 'Some fields are not valid. Reload the page and try again.' };
  try {
    const r = await saveTemplate(appPool(), actor, id, draft);
    revalidatePath(`/w/${slug}/templates`);
    revalidatePath(`/w/${slug}/templates/${id}`);
    return { version: r.version, newVersion: r.newVersion };
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
}

export async function deleteTemplateAction(
  slug: string,
  id: string,
  _prev: FormState,
): Promise<FormState> {
  const actor = await actorFor(slug);
  try {
    await deleteTemplate(appPool(), actor, id);
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
  revalidatePath(`/w/${slug}/templates`);
  redirect(`/w/${slug}/templates`);
}

/** Submit the current version to WhatsApp through the workspace's active number (FR-TPL-003). */
export async function submitTemplateAction(
  slug: string,
  id: string,
  _prev: FormState,
): Promise<FormState> {
  const actor = await actorFor(slug);
  try {
    const accounts = await listChannelAccounts(appPool(), actor);
    const account = accounts.find((a) => a.channel === 'whatsapp' && a.status === 'active');
    if (!account) return { error: 'Connect a WhatsApp number in Settings → Channels first.' };
    await submitTemplate(appPool(), actor, id, account.id, async (input) =>
      whatsAppProviderFor(account.provider).submitTemplate(
        await accountContext(actor.workspaceId, account),
        input,
      ),
    );
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
  revalidatePath(`/w/${slug}/templates`);
  revalidatePath(`/w/${slug}/templates/${id}`);
  return { ok: true };
}

/** Marketing templates: stop delivering after a chosen time (sent to Meta with the next submission). */
export async function setTemplateTtlAction(
  slug: string,
  id: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const { user, membership } = await requireMembership(slug);
  const actor = { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
  const raw = String(form.get('ttl') ?? '');
  const seconds = raw === '' ? null : Number(raw);
  try {
    await setTemplateTtl(appPool(), actor, id, seconds);
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
  revalidatePath(`/w/${slug}/templates/${id}`);
  return { ok: true };
}

/** Header or carousel-card file for a template; returns its id for the draft. */
export async function uploadTemplateMediaAction(
  slug: string,
  form: FormData,
): Promise<{ id?: string; error?: string }> {
  const actor = await actorFor(slug);
  const kind = String(form.get('kind') ?? '');
  const file = form.get('file');
  if (kind !== 'image' && kind !== 'video' && kind !== 'document')
    return { error: 'Choose an image, video or PDF.' };
  if (!(file instanceof File) || !file.size) return { error: 'Choose a file.' };
  if (file.size > 16 * 1024 * 1024)
    return { error: 'That file is too big. WhatsApp allows 16 MB.' };
  try {
    const r = await uploadTemplateMedia(appPool(), actor, kind, {
      bytes: new Uint8Array(await file.arrayBuffer()),
      name: file.name,
    });
    return { id: r.id };
  } catch (err) {
    if (err instanceof TemplateMediaError) return { error: err.message };
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
}
