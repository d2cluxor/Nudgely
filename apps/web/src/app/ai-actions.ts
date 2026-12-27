'use server';

import { revalidatePath } from 'next/cache';
import { aiResponder } from '@nudgely/adapters';
import { AI_TONES, KNOWLEDGE_KINDS, type AiTone, type KnowledgeKind } from '@nudgely/core';
import { AiProviderError } from '@nudgely/core/ports';
import {
  AiError,
  addMemory,
  addStarterKnowledge,
  deleteKnowledge,
  deleteMemory,
  previewAiReply,
  saveAiSettings,
  saveKnowledge,
  setChatAiPaused,
} from '@nudgely/db';
import { checkActionLimit } from '@/lib/action-limits';
import { appPool } from '@/lib/db';
import { requireMembership } from '@/lib/session';
import type { FormState } from './actions';

async function actorFor(slug: string) {
  const { user, membership } = await requireMembership(slug);
  return { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
}

function failure(err: unknown, values: Record<string, string>): FormState {
  if (err instanceof AiError) return { error: err.message, values };
  if (err instanceof AiProviderError) {
    const why: Record<string, string> = {
      auth: 'The AI key was refused. Check ANTHROPIC_API_KEY on the server.',
      rate_limited: 'The AI service is busy right now. Try again in a minute.',
      refused: 'The AI declined to answer this one. A person would handle it.',
      invalid_output: 'The AI gave an answer we could not read. Try again.',
      unavailable: 'The AI service could not be reached. Try again shortly.',
    };
    return { error: why[err.kind] ?? err.message, values };
  }
  if (err instanceof Error && err.name === 'ForbiddenError')
    return { error: 'Your role cannot change the AI assistant.', values };
  throw err;
}

const page = (slug: string) => `/w/${slug}/ai`;
const str = (form: FormData, k: string) => String(form.get(k) ?? '');

export async function saveAiSettingsAction(
  slug: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const values = {
    enabled: form.get('enabled') ? 'on' : '',
    assistantName: str(form, 'assistantName'),
    tone: str(form, 'tone'),
    instructions: str(form, 'instructions'),
    handoffMessage: str(form, 'handoffMessage'),
    includeProducts: form.get('includeProducts') ? 'on' : '',
    dailyCap: str(form, 'dailyCap'),
    perContactDailyCap: str(form, 'perContactDailyCap'),
  };
  const tone = (AI_TONES as readonly string[]).includes(values.tone)
    ? (values.tone as AiTone)
    : 'friendly';
  try {
    await saveAiSettings(appPool(), await actorFor(slug), {
      enabled: values.enabled === 'on',
      assistantName: values.assistantName,
      tone,
      instructions: values.instructions,
      handoffMessage: values.handoffMessage,
      includeProducts: values.includeProducts === 'on',
      dailyCap: Number(values.dailyCap),
      perContactDailyCap: Number(values.perContactDailyCap),
    });
    revalidatePath(page(slug));
    return {
      ok: true,
      values: {
        ...values,
        result:
          values.enabled === 'on'
            ? 'Saved. The assistant now answers new WhatsApp messages that no keyword or journey handles.'
            : 'Saved. The assistant is off; new messages wait for your team.',
      },
    };
  } catch (err) {
    return failure(err, values);
  }
}

export async function saveKnowledgeAction(
  slug: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const values = {
    id: str(form, 'id'),
    kind: str(form, 'kind'),
    title: str(form, 'title'),
    content: str(form, 'content'),
  };
  const kind = (KNOWLEDGE_KINDS as readonly string[]).includes(values.kind)
    ? (values.kind as KnowledgeKind)
    : 'faq';
  try {
    await saveKnowledge(appPool(), await actorFor(slug), values.id || null, {
      kind,
      title: values.title,
      content: values.content,
      enabled: form.get('enabled') !== 'off',
    });
    revalidatePath(page(slug));
    return {
      ok: true,
      values: values.id
        ? { ...values, result: 'Saved.' }
        : { result: 'Added to the knowledge base.' },
    };
  } catch (err) {
    return failure(err, values);
  }
}

export async function deleteKnowledgeAction(slug: string, id: string): Promise<void> {
  await deleteKnowledge(appPool(), await actorFor(slug), id);
  revalidatePath(page(slug));
}

export async function addStarterKnowledgeAction(slug: string): Promise<void> {
  await addStarterKnowledge(appPool(), await actorFor(slug));
  revalidatePath(page(slug));
}

export async function previewAiAction(
  slug: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const values = { question: str(form, 'question') };
  const actor = await actorFor(slug);
  const over = await checkActionLimit('aiPreview', actor.userId);
  if (over) return { error: over.message, values };
  try {
    const out = await previewAiReply(appPool(), actor, aiResponder(), values.question);
    return {
      ok: true,
      values: {
        ...values,
        reply: out.reply,
        handoff: out.handoff ? 'yes' : '',
        handoffReason: out.handoffReason ?? '',
        model: out.model,
      },
    };
  } catch (err) {
    return failure(err, values);
  }
}

export async function setChatAiAction(
  slug: string,
  contactId: string,
  paused: boolean,
): Promise<void> {
  await setChatAiPaused(appPool(), await actorFor(slug), contactId, paused);
  revalidatePath(`/w/${slug}/inbox`);
  revalidatePath(`/w/${slug}/audience/contacts/${contactId}`);
}

export async function addMemoryAction(
  slug: string,
  contactId: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const values = { fact: str(form, 'fact') };
  try {
    await addMemory(appPool(), await actorFor(slug), contactId, values.fact);
    revalidatePath(`/w/${slug}/inbox`);
    revalidatePath(`/w/${slug}/audience/contacts/${contactId}`);
    return { ok: true };
  } catch (err) {
    return failure(err, values);
  }
}

export async function deleteMemoryAction(
  slug: string,
  contactId: string,
  id: string,
): Promise<void> {
  await deleteMemory(appPool(), await actorFor(slug), id);
  revalidatePath(`/w/${slug}/inbox`);
  revalidatePath(`/w/${slug}/audience/contacts/${contactId}`);
}
