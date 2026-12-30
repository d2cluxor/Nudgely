import type { Metadata } from 'next';
import { RIGHTS_KIND_LABELS } from '@nudgely/core';
import { verifyPublicRightsRequest } from '@nudgely/db';
import { appPool } from '@/lib/db';

export const metadata: Metadata = { title: 'Confirm privacy request', robots: { index: false } };
export const dynamic = 'force-dynamic';

const dateFmt = new Intl.DateTimeFormat('en-IN', { dateStyle: 'long', timeZone: 'Asia/Kolkata' });

export default async function VerifyPrivacyRequestPage({
  params,
}: {
  params: Promise<{ token: string }>;
}) {
  const { token } = await params;
  const r = await verifyPublicRightsRequest(appPool(), token);
  if (!r)
    return (
      <>
        <h1>This link does not work</h1>
        <p>
          It may have expired (links last 24 hours) or been copied incompletely. Send the request
          again from the form.
        </p>
      </>
    );
  return (
    <>
      <h1>Request confirmed</h1>
      <p>
        {r.already ? 'You already confirmed this request.' : 'Thank you for confirming.'}{' '}
        {r.brandName} has your request ({RIGHTS_KIND_LABELS[r.kind]}) and will answer by{' '}
        {dateFmt.format(new Date(r.dueAt))}, by email.
      </p>
    </>
  );
}
