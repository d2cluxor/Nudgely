'use server';

import { revalidatePath } from 'next/cache';
import { SendingRulesError, saveSendingRules } from '@nudgely/db';
import { appPool } from '@/lib/db';
import { requireMembership } from '@/lib/session';
import type { FormState } from './actions';

export async function saveSendingRulesAction(
  slug: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const { user, membership } = await requireMembership(slug);
  const values = {
    quietStart: String(form.get('quietStart') ?? ''),
    quietEnd: String(form.get('quietEnd') ?? ''),
    dailyCap: String(form.get('dailyCap') ?? ''),
    weeklyCap: String(form.get('weeklyCap') ?? ''),
  };
  try {
    await saveSendingRules(
      appPool(),
      { workspaceId: membership.workspaceId, userId: user.id, role: membership.role },
      {
        quiet: { start: values.quietStart, end: values.quietEnd },
        dailyCap: Number(values.dailyCap),
        weeklyCap: Number(values.weeklyCap),
      },
    );
    revalidatePath(`/w/${slug}/settings/sending`);
    return {
      ok: true,
      values: {
        ...values,
        result: 'Saved. New sends follow these rules; messages already waiting keep their time.',
      },
    };
  } catch (err) {
    if (err instanceof SendingRulesError) return { error: err.message, values };
    if (err instanceof Error && err.name === 'ForbiddenError')
      return { error: 'Your role cannot change these settings.', values };
    throw err;
  }
}
