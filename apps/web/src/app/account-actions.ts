'use server';

import { redirect } from 'next/navigation';
import { confirmSessionCode } from '@/lib/mfa';
import { safeNext } from '@/lib/redirect';

/** Console check: a code for this session, then back to where the user was going. */
export async function confirmCodeAction(
  next: string,
  _prev: { error: string | null },
  form: FormData,
): Promise<{ error: string | null }> {
  const r = await confirmSessionCode(String(form.get('code') ?? ''));
  if (r.ok) redirect(safeNext(next, '/admin'));
  if (r.signedOut) redirect('/login?next=/admin');
  return { error: r.error };
}
