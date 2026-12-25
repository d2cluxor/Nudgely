import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound, redirect } from 'next/navigation';
import { FlaskConical } from 'lucide-react';
import { formatPaise } from '@nudgely/core';
import { getPayment } from '@nudgely/db';
import { paySandboxAction } from '@/app/billing-actions';
import { SandboxPayButton } from '@/components/billing-forms';
import { platformBilling } from '@/lib/billing';
import { appPool } from '@/lib/db';
import { requireMembership } from '@/lib/session';

export const metadata: Metadata = { title: 'Test payment' };
export const dynamic = 'force-dynamic';

/** Stands in for Razorpay's page when this server has no Nudgely Razorpay keys (test mode only). */
export default async function SandboxPayPage({
  params,
}: {
  params: Promise<{ slug: string; id: string }>;
}) {
  const { slug, id } = await params;
  if (platformBilling().mode !== 'sandbox') notFound();
  const { user, membership } = await requireMembership(slug);
  const p = await getPayment(
    appPool(),
    { workspaceId: membership.workspaceId, userId: user.id, role: membership.role },
    id,
  );
  if (!p || p.provider !== 'sandbox') notFound();
  if (p.status === 'captured') redirect(`/w/${slug}/settings/billing?paid=1`);
  const back = `/w/${slug}/settings/billing`;
  return (
    <main className="grid min-h-[70dvh] place-items-center p-4">
      <div
        className="w-full max-w-md rounded-xl border border-border bg-surface p-6 shadow-sm"
        data-testid="sandbox-pay-page"
      >
        <p className="mb-4 flex items-center gap-2 rounded-md border border-dashed border-warning p-2 text-sm text-warning">
          <FlaskConical aria-hidden className="size-4" /> Test payment page. No money moves.
        </p>
        <h1 className="text-h2 font-semibold">{p.label}</h1>
        <dl className="mt-4 space-y-1 text-sm">
          {p.lines.map((l) => (
            <div key={l.description} className="flex justify-between gap-3">
              <dt className="text-fg-muted">{l.description}</dt>
              <dd className="shrink-0 tabular-nums">{formatPaise(l.taxableMinor)}</dd>
            </div>
          ))}
          <div className="flex justify-between gap-3">
            <dt className="text-fg-muted">GST 18%</dt>
            <dd className="tabular-nums">{formatPaise(p.cgstMinor + p.sgstMinor + p.igstMinor)}</dd>
          </div>
          <div className="flex justify-between gap-3 border-t border-border pt-1 font-semibold">
            <dt>Total</dt>
            <dd className="tabular-nums">{formatPaise(p.totalMinor)}</dd>
          </div>
        </dl>
        {p.status === 'created' ? (
          <div className="mt-6 space-y-3">
            <SandboxPayButton
              action={paySandboxAction.bind(null, slug, p.id)}
              total={formatPaise(p.totalMinor)}
            />
            <Link href={back} className="block text-center text-sm text-fg-muted underline">
              Cancel and go back
            </Link>
          </div>
        ) : (
          <p className="mt-6 text-sm">
            This payment was closed.{' '}
            <Link href={back} className="text-primary underline">
              Back to Billing
            </Link>
          </p>
        )}
      </div>
    </main>
  );
}
