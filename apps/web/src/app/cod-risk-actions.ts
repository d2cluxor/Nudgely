'use server';

import { revalidatePath } from 'next/cache';
import { CodRiskError, updateCodRiskSettings } from '@nudgely/db';
import { appPool } from '@/lib/db';
import { requireMembership } from '@/lib/session';
import type { FormState } from './actions';

/** Settings → Store → COD risk: thresholds, RTO tags and the Shopify tag switch. */
export async function updateCodRiskSettingsAction(
  slug: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const values = {
    enabled: form.get('enabled') === 'on' ? 'on' : '',
    mediumAt: String(form.get('mediumAt') ?? '').trim(),
    highAt: String(form.get('highAt') ?? '').trim(),
    rtoTags: String(form.get('rtoTags') ?? ''),
    shopifyTags: form.get('shopifyTags') === 'on' ? 'on' : '',
  };
  const { user, membership } = await requireMembership(slug);
  const mediumAt = Number(values.mediumAt);
  const highAt = Number(values.highAt);
  if (!values.mediumAt || !values.highAt || !Number.isFinite(mediumAt) || !Number.isFinite(highAt))
    return { error: 'Enter a whole number for both risk scores.', values };
  try {
    const saved = await updateCodRiskSettings(
      appPool(),
      { workspaceId: membership.workspaceId, userId: user.id, role: membership.role },
      {
        enabled: values.enabled === 'on',
        mediumAt,
        highAt,
        rtoTags: values.rtoTags.split(','),
        shopifyTags: values.shopifyTags === 'on',
      },
    );
    revalidatePath(`/w/${slug}/settings/store`);
    revalidatePath(`/w/${slug}/cod/risk`);
    return {
      ok: true,
      values: {
        enabled: saved.enabled ? 'on' : '',
        mediumAt: String(saved.mediumAt),
        highAt: String(saved.highAt),
        rtoTags: saved.rtoTags.join(', '),
        shopifyTags: saved.shopifyTags ? 'on' : '',
        result: 'Saved. New COD orders are scored with these settings.',
      },
    };
  } catch (err) {
    if (err instanceof CodRiskError) return { error: err.message, values };
    if (err instanceof Error && err.name === 'ForbiddenError')
      return { error: 'Your role cannot change these settings.', values };
    throw err;
  }
}
