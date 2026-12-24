import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { LockKeyhole } from 'lucide-react';
import { confirmCodeAction } from '@/app/account-actions';
import { ConfirmCodeForm } from '@/components/two-factor';
import { mfaState } from '@/lib/mfa';
import { safeNext } from '@/lib/redirect';
import { requireUser } from '@/lib/session';

export const metadata: Metadata = { title: 'Confirm it’s you' };

export default async function VerifyPage({
  searchParams,
}: {
  searchParams: Promise<{ next?: string }>;
}) {
  const { next: raw } = await searchParams;
  const next = safeNext(raw, '/admin');
  await requireUser(`/account/verify?next=${encodeURIComponent(next)}`);
  const mfa = await mfaState();
  if (!mfa?.enabled) redirect('/account/security?for=console');
  if (mfa.sessionFresh) redirect(next);
  return (
    <>
      <h1 className="flex items-center gap-2 text-h2 font-semibold">
        <LockKeyhole aria-hidden className="size-6 text-primary" /> Confirm it’s you
      </h1>
      <p className="mb-4 mt-1 text-sm text-fg-muted">
        The console needs a code once per sign-in (every 12 hours at most).
      </p>
      <ConfirmCodeForm action={confirmCodeAction.bind(null, next)} />
    </>
  );
}
