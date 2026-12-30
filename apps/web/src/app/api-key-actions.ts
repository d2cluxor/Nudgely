'use server';

import { revalidatePath } from 'next/cache';
import { ApiKeyError, createApiKey, revokeApiKey } from '@nudgely/db';
import { appPool } from '@/lib/db';
import { apiKeyPepper } from '@/lib/keys';
import { requireRealMembership as requireMembership } from '@/lib/session';

async function actorFor(slug: string) {
  const { user, membership } = await requireMembership(slug);
  return { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
}

function friendly(err: unknown): string | null {
  if (err instanceof ApiKeyError) return err.message;
  if (err instanceof Error && err.name === 'ForbiddenError')
    return 'Only owners, admins and developers can manage API keys.';
  return null;
}

export async function createApiKeyAction(
  slug: string,
  input: {
    name: string;
    scopes: string[];
    environment: 'live' | 'test';
    expiresInDays: number | null;
  },
): Promise<{ key?: string; prefix?: string; error?: string }> {
  const actor = await actorFor(slug);
  try {
    const r = await createApiKey(appPool(), actor, apiKeyPepper(), input);
    revalidatePath(`/w/${slug}/settings/developer`);
    return { key: r.key, prefix: r.prefix };
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
}

export async function revokeApiKeyAction(
  slug: string,
  keyId: string,
): Promise<{ ok?: boolean; error?: string }> {
  const actor = await actorFor(slug);
  try {
    await revokeApiKey(appPool(), actor, keyId);
    revalidatePath(`/w/${slug}/settings/developer`);
    return { ok: true };
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
}
