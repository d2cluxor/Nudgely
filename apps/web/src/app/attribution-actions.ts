'use server';

import { revalidatePath } from 'next/cache';
import { AttributionError, saveAttributionSettings } from '@nudgely/db';
import { appPool } from '@/lib/db';
import { requireMembership } from '@/lib/session';
import type { FormState } from './actions';

export async function saveAttributionSettingsAction(
  slug: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const { user, membership } = await requireMembership(slug);
  const values = {
    clickWindowDays: String(form.get('clickWindowDays') ?? ''),
    maxMessageAgeDays: String(form.get('maxMessageAgeDays') ?? ''),
    countMultipleOrders: String(form.get('countMultipleOrders') ?? ''),
    revenueMeasure: String(form.get('revenueMeasure') ?? ''),
  };
  try {
    const saved = await saveAttributionSettings(
      appPool(),
      { workspaceId: membership.workspaceId, userId: user.id, role: membership.role },
      {
        clickWindowDays: Number(values.clickWindowDays),
        maxMessageAgeDays: Number(values.maxMessageAgeDays),
        countMultipleOrders: values.countMultipleOrders === 'all',
        revenueMeasure: values.revenueMeasure,
      },
    );
    revalidatePath(`/w/${slug}/settings/attribution`);
    return {
      ok: true,
      values: {
        ...values,
        result: saved.recomputePending
          ? `Saved. Recalculating ${saved.recomputePending} orders from the last 90 days; reports update as it goes.`
          : 'Saved.',
      },
    };
  } catch (err) {
    if (err instanceof AttributionError) return { error: err.message, values };
    if (err instanceof Error && err.name === 'ForbiddenError')
      return { error: 'Your role cannot change these settings.', values };
    throw err;
  }
}
