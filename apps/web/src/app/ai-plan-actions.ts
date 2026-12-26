'use server';

import { revalidatePath } from 'next/cache';
import { aiPlanner } from '@nudgely/adapters';
import type { PlanKind } from '@nudgely/core/marketing-plan';
import { AiProviderError } from '@nudgely/core/ports';
import {
  AiPlanError,
  applyAiPlan,
  createAiPlan,
  discardAiPlan,
  refineAiPlan,
  type AiPlanApplied,
} from '@nudgely/db';
import { appPool } from '@/lib/db';
import { requireMembership } from '@/lib/session';

/** Every AI plan action answers with this: never throws for expected problems. */
export type AiPlanActionResult<T = unknown> = ({ ok: true } & T) | { ok: false; error: string };

async function actorFor(slug: string) {
  const { user, membership } = await requireMembership(slug);
  return { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
}

const PROVIDER_WHY: Record<AiProviderError['kind'], string> = {
  auth: 'The AI key was refused. Check ANTHROPIC_API_KEY on the server.',
  rate_limited: 'The AI service is busy right now. Try again in a minute.',
  refused: 'The AI declined to draft this one. Try wording the goal differently.',
  invalid_output: 'The AI gave a plan we could not read. Try again.',
  unavailable: 'The AI service could not be reached. Try again shortly.',
};

function fail(err: unknown): { ok: false; error: string } {
  if (err instanceof AiPlanError) {
    if (err.code === 'forbidden')
      return { ok: false, error: err.message || 'Your role cannot do this.' };
    if (err.code === 'not_found')
      return { ok: false, error: err.message || 'This plan no longer exists.' };
    return { ok: false, error: err.message };
  }
  if (err instanceof AiProviderError) return { ok: false, error: PROVIDER_WHY[err.kind] };
  if (err instanceof Error && err.name === 'ForbiddenError')
    return { ok: false, error: 'Your role cannot do this. Ask an owner or admin.' };
  console.error('ai plan action failed', err);
  return { ok: false, error: 'Something went wrong. Please try again.' };
}

const page = (slug: string) => `/w/${slug}/campaigns/ai`;
const isId = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 200;
const isText = (v: unknown): v is string =>
  typeof v === 'string' && v.trim().length > 0 && v.length <= 4000;

export async function createAiPlanAction(
  slug: string,
  kind: PlanKind,
  goal: string,
): Promise<AiPlanActionResult<{ id: string }>> {
  if (kind !== 'campaign' && kind !== 'journey')
    return { ok: false, error: 'Choose a campaign or a journey.' };
  if (!isText(goal)) return { ok: false, error: 'Describe what you want to achieve.' };
  const actor = await actorFor(slug);
  try {
    const view = await createAiPlan(appPool(), actor, { kind, goal: goal.trim() }, aiPlanner());
    revalidatePath(page(slug));
    return { ok: true, id: view.id };
  } catch (err) {
    return fail(err);
  }
}

export async function refineAiPlanAction(
  slug: string,
  id: string,
  message: string,
): Promise<AiPlanActionResult> {
  if (!isId(id)) return { ok: false, error: 'Unknown plan.' };
  if (!isText(message)) return { ok: false, error: 'Say what you would like to change.' };
  const actor = await actorFor(slug);
  try {
    await refineAiPlan(appPool(), actor, id, message.trim(), aiPlanner());
    revalidatePath(page(slug));
    return { ok: true };
  } catch (err) {
    return fail(err);
  }
}

export async function applyAiPlanAction(
  slug: string,
  id: string,
): Promise<AiPlanActionResult<{ applied: AiPlanApplied }>> {
  if (!isId(id)) return { ok: false, error: 'Unknown plan.' };
  const actor = await actorFor(slug);
  try {
    const applied = await applyAiPlan(appPool(), actor, id);
    revalidatePath(page(slug));
    revalidatePath(`/w/${slug}/campaigns`);
    revalidatePath(`/w/${slug}/journeys`);
    revalidatePath(`/w/${slug}/templates`);
    revalidatePath(`/w/${slug}/audience/segments`);
    return { ok: true, applied };
  } catch (err) {
    return fail(err);
  }
}

export async function discardAiPlanAction(slug: string, id: string): Promise<AiPlanActionResult> {
  if (!isId(id)) return { ok: false, error: 'Unknown plan.' };
  const actor = await actorFor(slug);
  try {
    await discardAiPlan(appPool(), actor, id);
    revalidatePath(page(slug));
    return { ok: true };
  } catch (err) {
    return fail(err);
  }
}
