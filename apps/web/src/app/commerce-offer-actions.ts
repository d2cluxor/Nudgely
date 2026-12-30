'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import {
  createDiscountPool,
  DiscountPoolError,
  ReplenishmentError,
  saveReplenishmentSettings,
  setCampaignDiscountPool,
  setDiscountPoolStatus,
  setProductInterval,
} from '@nudgely/db';
import { appPool } from '@/lib/db';
import { requireMembership } from '@/lib/session';

// G2 code pools, G3 reorder reminders, G4 recommendations: settings forms. Each action reads
// the session itself; errors come back to the page as ?error=… (plain words).

async function actorFor(slug: string) {
  const { user, membership } = await requireMembership(slug);
  return { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
}

const str = (f: FormData, k: string) => String(f.get(k) ?? '').trim();
const intOrNull = (f: FormData, k: string) => {
  const v = str(f, k);
  return v === '' ? null : Number(v);
};

function friendly(err: unknown): string | null {
  if (err instanceof DiscountPoolError || err instanceof ReplenishmentError) return err.message;
  if (err instanceof Error && err.name === 'ForbiddenError') return 'Your role cannot change this.';
  return null;
}

/** Runs `fn`, then sends the person back to `path` with ?ok=… or ?error=…. */
async function run(path: string, okMessage: string, fn: () => Promise<unknown>): Promise<never> {
  let target = `${path}?ok=${encodeURIComponent(okMessage)}`;
  try {
    await fn();
    revalidatePath(path);
  } catch (err) {
    const msg = friendly(err);
    if (!msg) throw err;
    target = `${path}?error=${encodeURIComponent(msg)}`;
  }
  redirect(target);
}

const offersPath = (slug: string) => `/w/${slug}/settings/offers`;

export async function createDiscountPoolAction(slug: string, form: FormData): Promise<void> {
  const actor = await actorFor(slug);
  await run(offersPath(slug), 'Code pool saved. Codes are being created in Shopify.', () =>
    createDiscountPool(appPool(), actor, {
      name: str(form, 'name'),
      title: str(form, 'title'),
      prefix: str(form, 'prefix'),
      valueType: str(form, 'valueType'),
      value: str(form, 'value'),
      minSubtotal: str(form, 'minSubtotal'),
      appliesTo: str(form, 'appliesTo'),
      collectionIds: str(form, 'collectionIds'),
      oncePerCustomer: form.get('oncePerCustomer') === 'on',
      endsAt: str(form, 'endsAt'),
      targetSize: str(form, 'targetSize') || undefined,
    }),
  );
}

export async function setDiscountPoolStatusAction(
  slug: string,
  poolId: string,
  form: FormData,
): Promise<void> {
  const actor = await actorFor(slug);
  const status = str(form, 'status');
  if (status !== 'active' && status !== 'paused' && status !== 'ended') return;
  const labels = {
    active: 'Code pool resumed.',
    paused: 'Code pool paused.',
    ended: 'Offer ended.',
  };
  await run(`${offersPath(slug)}/${poolId}`, labels[status], () =>
    setDiscountPoolStatus(appPool(), actor, poolId, status),
  );
}

export async function saveReplenishmentAction(slug: string, form: FormData): Promise<void> {
  const actor = await actorFor(slug);
  await run(offersPath(slug), 'Reorder settings saved.', () =>
    saveReplenishmentSettings(appPool(), actor, {
      enabled: form.get('enabled') === 'on',
      defaultIntervalDays: intOrNull(form, 'defaultIntervalDays'),
      typeIntervals: str(form, 'typeIntervals'),
      leadDays: Number(str(form, 'leadDays') || 5),
      minPairs: Number(str(form, 'minPairs') || 5),
      discountPoolId: str(form, 'discountPoolId') || null,
    }),
  );
}

export async function setProductIntervalAction(
  slug: string,
  productId: string,
  form: FormData,
): Promise<void> {
  const actor = await actorFor(slug);
  await run(offersPath(slug), 'Reorder interval saved.', () =>
    setProductInterval(appPool(), actor, productId, intOrNull(form, 'days')),
  );
}

/** Campaign page: give every recipient a code from a pool (or none). */
export async function setCampaignDiscountPoolAction(
  slug: string,
  campaignId: string,
  form: FormData,
): Promise<void> {
  const actor = await actorFor(slug);
  await run(`/w/${slug}/campaigns/${campaignId}`, 'Code pool updated.', () =>
    setCampaignDiscountPool(appPool(), actor, campaignId, str(form, 'discountPoolId') || null),
  );
}
