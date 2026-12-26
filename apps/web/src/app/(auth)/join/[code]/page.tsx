import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { agencyByCode } from '@nudgely/db';
import { appPool } from '@/lib/db';

export const metadata: Metadata = { title: 'Join Nudgely' };

/** An agency's invite page: the visitor signs up (or signs in) and their new brand is linked. */
export default async function JoinPage({ params }: { params: Promise<{ code: string }> }) {
  const { code } = await params;
  const agency = await agencyByCode(appPool(), code);
  if (!agency) notFound();
  return (
    <div data-testid="join-page">
      <h1 className="text-h3 font-semibold">{agency.name} invited you to Nudgely</h1>
      <p className="mt-2 text-sm text-fg-muted">
        WhatsApp, email and SMS for your Shopify store: order updates, cart reminders, COD
        confirmation and campaigns. Your 14-day trial starts when you create your brand.
      </p>
      <p className="mt-2 text-sm text-fg-muted">
        Your brand will be linked to {agency.name}. You decide what they can see or do in Settings →
        Agency, and you can remove them at any time.
      </p>
      <Link
        href={`/join/${encodeURIComponent(agency.code)}/start`}
        prefetch={false}
        className="mt-5 flex min-h-11 w-full items-center justify-center rounded-md bg-primary px-4 text-sm font-medium text-white hover:bg-primary-hover"
      >
        Create my brand
      </Link>
    </div>
  );
}
