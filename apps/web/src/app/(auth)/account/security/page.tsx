import type { Metadata } from 'next';
import Link from 'next/link';
import { ShieldCheck } from 'lucide-react';
import { EnableTwoFactor, ManageTwoFactor } from '@/components/two-factor';
import { mfaState, staffMfaRequired } from '@/lib/mfa';
import { requireUser } from '@/lib/session';
import { currentStaff } from '@/lib/staff';

export const metadata: Metadata = { title: 'Account security' };

export default async function SecurityPage({
  searchParams,
}: {
  searchParams: Promise<{ for?: string }>;
}) {
  const user = await requireUser('/account/security');
  const [{ for: reason }, mfa, staff] = await Promise.all([
    searchParams,
    mfaState(),
    currentStaff(),
  ]);
  const forConsole = reason === 'console' && !!staff;
  const enabled = !!mfa?.enabled;
  return (
    <>
      <h1 className="flex items-center gap-2 text-h2 font-semibold">
        <ShieldCheck aria-hidden className="size-6 text-primary" /> Two-step sign-in
      </h1>
      <p className="mt-1 text-sm text-fg-muted">
        After your password, Nudgely also asks for a 6-digit code from an app on your phone. Someone
        who steals your password still cannot get in.
      </p>
      {forConsole && !enabled ? (
        <p role="alert" className="mt-4 rounded-md bg-warning-bg p-3 text-sm text-warning">
          The Nudgely console can open every brand’s account, so team members must turn this on
          first.
        </p>
      ) : null}
      <p className="mt-4 text-sm" data-testid="2fa-status">
        Status:{' '}
        <span className={enabled ? 'font-semibold text-success' : 'font-semibold text-fg-muted'}>
          {enabled ? 'On' : 'Off'}
        </span>{' '}
        · {user.email}
      </p>
      <div className="mt-4">
        {enabled ? (
          <ManageTwoFactor canDisable={!(staff && staffMfaRequired())} />
        ) : (
          <EnableTwoFactor done={forConsole ? '/admin' : '/account/security'} />
        )}
      </div>
      <p className="mt-6 border-t border-border pt-4 text-sm">
        <Link href="/workspaces" className="text-primary underline-offset-2 hover:underline">
          ← Back to workspaces
        </Link>
      </p>
    </>
  );
}
