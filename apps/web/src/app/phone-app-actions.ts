'use server';

import { headers } from 'next/headers';
import { revalidatePath } from 'next/cache';
import { formatPairCode, pairLink } from '@nudgely/core';
import { createMobilePairing, revokeMobileSession } from '@nudgely/db';
import { appPool } from '@/lib/db';
import { apiKeyPepper } from '@/lib/keys';
import { requireRealMembership as requireMembership } from '@/lib/session';

// Settings → Phone app (BUILD-PLAN C10). Linking a phone is per user, so any member may do it;
// the brand slug only proves the caller is signed in and a member somewhere.

export type PairingResult =
  | { ok: true; code: string; link: string; server: string; secondsLeft: number }
  | { ok: false; error: string };

const page = (slug: string) => revalidatePath(`/w/${slug}/settings/phone-app`);

/** The address the phone app talks to: MOBILE_SERVER_URL, else BETTER_AUTH_URL, else this request's origin. */
async function serverUrl(): Promise<string> {
  const configured = process.env.MOBILE_SERVER_URL ?? process.env.BETTER_AUTH_URL;
  if (configured) return configured.replace(/\/+$/, '');
  const h = await headers();
  const host = h.get('x-forwarded-host') ?? h.get('host') ?? 'localhost:3000';
  const proto = h.get('x-forwarded-proto') ?? 'http';
  return `${proto}://${host}`;
}

/** Makes a one-time linking code (5 minutes) for the signed-in user. */
export async function createPhonePairingAction(slug: string): Promise<PairingResult> {
  const { user } = await requireMembership(slug);
  try {
    const { code, expiresAt } = await createMobilePairing(appPool(), apiKeyPepper(), user.id);
    const server = await serverUrl();
    return {
      ok: true,
      code: formatPairCode(code),
      link: pairLink(server, code),
      server,
      secondsLeft: Math.max(0, Math.round((expiresAt.getTime() - Date.now()) / 1000)),
    };
  } catch (err) {
    console.error('phone pairing failed', err);
    return { ok: false, error: 'Could not make a linking code. Try again in a minute.' };
  }
}

/** Signs one of the user's own phones out. */
export async function revokePhoneAction(
  slug: string,
  id: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const { user } = await requireMembership(slug);
  if (!/^[0-9a-f-]{36}$/i.test(id)) return { ok: false, error: 'That phone was not found.' };
  try {
    const done = await revokeMobileSession(appPool(), user.id, id);
    page(slug);
    return done ? { ok: true } : { ok: false, error: 'That phone was already signed out.' };
  } catch (err) {
    console.error('phone sign-out failed', err);
    return { ok: false, error: 'Could not sign that phone out. Try again in a minute.' };
  }
}
