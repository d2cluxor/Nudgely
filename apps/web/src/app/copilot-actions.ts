'use server';

import { revalidatePath } from 'next/cache';
import { aiCopilot } from '@nudgely/adapters';
import {
  COPILOT_TONES,
  IMPROVE_MODES,
  isCopilotLanguage,
  type CopilotTone,
  type ImproveMode,
} from '@nudgely/core/ai-copilot';
import {
  CopilotError,
  InsightError,
  PrecheckError,
  addInsightTopic,
  addQuestionToKnowledge,
  copilotDraft,
  copilotImprove,
  copilotSummary,
  copilotTranslateIncoming,
  copilotTranslateOut,
  deleteInsightTopic,
  runTemplatePrecheck,
  saveCopilotSettings,
  setAgentLanguage,
} from '@nudgely/db';
import { appPool } from '@/lib/db';
import { requireMembership } from '@/lib/session';
import type { FormState } from './actions';

/**
 * AI copilot in the inbox (A1), conversation analytics (A2) and the AI template check (A4).
 * Every copilot result goes back to the agent's composer: nothing here sends a message.
 */
async function actorFor(slug: string) {
  const { user, membership } = await requireMembership(slug);
  return { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
}

export interface CopilotResponse {
  text?: string;
  /** Translate: the text the agent wrote. */
  original?: string;
  language?: string;
  translated?: number;
  error?: string;
}

function failure(err: unknown): { error: string } {
  if (err instanceof CopilotError || err instanceof InsightError || err instanceof PrecheckError)
    return { error: err.message };
  if (err instanceof Error && err.name === 'ForbiddenError')
    return { error: 'Your role cannot use this.' };
  throw err;
}

const tone = (v: string): CopilotTone =>
  (COPILOT_TONES as readonly string[]).includes(v) ? (v as CopilotTone) : 'friendly';
const lang = (v: string | null | undefined) => (isCopilotLanguage(v) ? v : null);

export async function copilotDraftAction(
  slug: string,
  contactId: string,
  opts: { tone: string; language?: string | null; hint?: string | null },
): Promise<CopilotResponse> {
  try {
    const r = await copilotDraft(appPool(), await actorFor(slug), aiCopilot(), contactId, {
      tone: tone(opts.tone),
      language: lang(opts.language),
      hint: (opts.hint ?? '').slice(0, 500) || null,
    });
    return { text: r.text, language: r.language };
  } catch (err) {
    return failure(err);
  }
}

export async function copilotSummaryAction(
  slug: string,
  contactId: string,
): Promise<CopilotResponse> {
  try {
    const r = await copilotSummary(appPool(), await actorFor(slug), aiCopilot(), contactId);
    return { text: r.text };
  } catch (err) {
    return failure(err);
  }
}

export async function copilotTranslateOutAction(
  slug: string,
  contactId: string,
  text: string,
  language?: string | null,
): Promise<CopilotResponse> {
  try {
    const r = await copilotTranslateOut(
      appPool(),
      await actorFor(slug),
      aiCopilot(),
      contactId,
      String(text ?? ''),
      lang(language),
    );
    return { text: r.text, original: r.original, language: r.language };
  } catch (err) {
    return failure(err);
  }
}

export async function copilotImproveAction(
  slug: string,
  contactId: string,
  text: string,
  mode: string,
): Promise<CopilotResponse> {
  const m: ImproveMode = (IMPROVE_MODES as readonly string[]).includes(mode)
    ? (mode as ImproveMode)
    : 'fix';
  try {
    const r = await copilotImprove(
      appPool(),
      await actorFor(slug),
      aiCopilot(),
      contactId,
      String(text ?? ''),
      m,
    );
    return { text: r.text };
  } catch (err) {
    return failure(err);
  }
}

export async function copilotTranslateInAction(
  slug: string,
  contactId: string,
): Promise<CopilotResponse> {
  try {
    const r = await copilotTranslateIncoming(
      appPool(),
      await actorFor(slug),
      aiCopilot(),
      contactId,
    );
    if (r.translated) revalidatePath(`/w/${slug}/inbox`);
    return { translated: r.translated };
  } catch (err) {
    return failure(err);
  }
}

export async function setAgentLanguageAction(
  slug: string,
  language: string,
  autoTranslate: boolean,
): Promise<CopilotResponse> {
  try {
    await setAgentLanguage(appPool(), await actorFor(slug), language, autoTranslate);
    revalidatePath(`/w/${slug}/inbox`);
    return {};
  } catch (err) {
    return failure(err);
  }
}

export async function saveCopilotSettingsAction(
  slug: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const values = {
    copilotEnabled: form.get('copilotEnabled') ? 'on' : '',
    copilotDailyCap: String(form.get('copilotDailyCap') ?? ''),
    insightsEnabled: form.get('insightsEnabled') ? 'on' : '',
    insightsDailyCap: String(form.get('insightsDailyCap') ?? ''),
  };
  try {
    await saveCopilotSettings(appPool(), await actorFor(slug), {
      copilotEnabled: values.copilotEnabled === 'on',
      copilotDailyCap: Number(values.copilotDailyCap),
      insightsEnabled: values.insightsEnabled === 'on',
      insightsDailyCap: Number(values.insightsDailyCap),
    });
  } catch (err) {
    return { ...failure(err), values };
  }
  revalidatePath(`/w/${slug}/ai`);
  return { ok: true, values };
}

export async function addInsightTopicAction(
  slug: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const label = String(form.get('label') ?? '');
  try {
    await addInsightTopic(appPool(), await actorFor(slug), label);
  } catch (err) {
    return { ...failure(err), values: { label } };
  }
  revalidatePath(`/w/${slug}/ai/insights`);
  return { ok: true };
}

export async function deleteInsightTopicAction(slug: string, key: string): Promise<void> {
  await deleteInsightTopic(appPool(), await actorFor(slug), key);
  revalidatePath(`/w/${slug}/ai/insights`);
}

/** One click: the question becomes a switched-off FAQ entry to answer on the AI assistant page. */
export async function addQuestionToKnowledgeAction(
  slug: string,
  question: string,
): Promise<CopilotResponse> {
  try {
    await addQuestionToKnowledge(appPool(), await actorFor(slug), question);
  } catch (err) {
    return failure(err);
  }
  revalidatePath(`/w/${slug}/ai/insights`);
  revalidatePath(`/w/${slug}/ai`);
  return {};
}

/** AI template check (one copilot action); `approved` checks the version a campaign sends. */
export async function runTemplatePrecheckAction(
  slug: string,
  templateId: string,
  approved: boolean,
  revalidate: string,
): Promise<CopilotResponse> {
  try {
    await runTemplatePrecheck(appPool(), await actorFor(slug), aiCopilot(), templateId, {
      approved,
    });
  } catch (err) {
    return failure(err);
  }
  if (revalidate.startsWith(`/w/${slug}/`)) revalidatePath(revalidate);
  return {};
}
