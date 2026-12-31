'use server';

import { revalidatePath } from 'next/cache';
import {
  ViewAsError,
  endViewAsByBrand,
  setSupportInboxAccess,
  setSupportWriteAccess,
} from '@nudgely/db';
import { appPool } from '@/lib/db';
import { requireRealMembership } from '@/lib/session';
import type { FormState } from './actions';

// Brand side of "view as brand" (migration 103). Never usable from a view-as session itself:
// requireRealMembership refuses it, and the database blocks the switch's table in write mode.

async function actorFor(slug: string) {
  const { user, membership } = await requireRealMembership(slug);
  return { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
}

function failure(err: unknown): FormState {
  if (err instanceof ViewAsError) return { error: err.message };
  throw err;
}

/** Owner only: "Allow Nudgely support to make changes". */
export async function setSupportAccessAction(slug: string, allow: boolean): Promise<FormState> {
  try {
    await setSupportWriteAccess(appPool(), await actorFor(slug), allow);
  } catch (err) {
    return failure(err);
  }
  revalidatePath(`/w/${slug}/settings/team/access-review`);
  return { ok: true };
}

/**
 * Owner only (109): "Let support read the inbox" and "Show customers' phone numbers and emails".
 * A plain form post (works without JavaScript); the contacts box only counts with the inbox on.
 */
export async function setSupportInboxAction(
  slug: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const allowInbox = form.get('allowInbox') === 'on';
  try {
    await setSupportInboxAccess(appPool(), await actorFor(slug), {
      allowInbox,
      showContacts: allowInbox && form.get('showContacts') === 'on',
    });
  } catch (err) {
    return failure(err);
  }
  revalidatePath(`/w/${slug}/settings/team/access-review`);
  return { ok: true };
}

/** Owner or admin: end an open Nudgely support session now. */
export async function endSupportSessionAction(slug: string, sessionId: string): Promise<FormState> {
  try {
    await endViewAsByBrand(appPool(), await actorFor(slug), sessionId);
  } catch (err) {
    return failure(err);
  }
  revalidatePath(`/w/${slug}/settings/team/access-review`);
  return { ok: true };
}
