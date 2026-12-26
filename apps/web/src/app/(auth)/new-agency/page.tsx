import type { Metadata } from 'next';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { PARTNER_TIER_INFO, suggestPartnerCode } from '@nudgely/core';
import { myAgency } from '@nudgely/db';
import { createAgencyAction } from '@/app/partner-actions';
import { PartnerForm } from '@/components/partner-forms';
import { appPool } from '@/lib/db';
import { requireUser } from '@/lib/session';

export const metadata: Metadata = { title: 'Start an agency account' };

export default async function NewAgencyPage() {
  const user = await requireUser('/new-agency');
  if (await myAgency(appPool(), user.id)) redirect('/agency');
  const tiers = Object.values(PARTNER_TIER_INFO);
  return (
    <>
      <h1 className="text-h2 font-semibold">Start an agency account</h1>
      <p className="mt-1 text-sm text-fg-muted">
        Run all your client brands from one dashboard, invite brands with your own link, and earn{' '}
        {tiers[0]!.ratePercent}–{tiers[tiers.length - 1]!.ratePercent}% of their plan for the first
        year.
      </p>
      <div className="mt-5">
        <PartnerForm
          action={createAgencyAction}
          testId="new-agency-form"
          submit="Create agency account"
          fields={[
            { name: 'name', label: 'Agency name', required: true, maxLength: 120, wide: true },
            {
              name: 'code',
              label: 'Your partner code',
              required: true,
              maxLength: 20,
              placeholder: suggestPartnerCode('Your Agency'),
              hint: '4–20 letters or numbers. Brands type it to link to you; it is in your invite link.',
              wide: true,
            },
            {
              name: 'website',
              label: 'Website (optional)',
              placeholder: 'youragency.in',
              wide: true,
            },
            {
              kind: 'email',
              name: 'contactEmail',
              label: 'Payout and billing email (optional)',
              defaultValue: user.email,
              wide: true,
            },
          ]}
        />
      </div>
      <p className="mt-4 text-xs text-fg-subtle">
        Commission is paid by Nudgely by bank transfer each quarter. Program terms are shared when
        your first brand starts paying.
      </p>
      <Link href="/workspaces" className="mt-4 block text-sm text-primary hover:underline">
        ← Back to workspaces
      </Link>
    </>
  );
}
