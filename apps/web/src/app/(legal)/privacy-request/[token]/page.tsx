import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { RIGHTS_KINDS, RIGHTS_KIND_LABELS } from '@nudgely/core';
import { publicRightsBrand } from '@nudgely/db';
import { submitPublicRequestAction } from '@/app/privacy-actions';
import { DpdpForm } from '@/components/dpdp-forms';
import { appPool } from '@/lib/db';

export const metadata: Metadata = { title: 'Privacy request', robots: { index: false } };
export const dynamic = 'force-dynamic';

const input = 'mt-1 block w-full rounded-md border border-border-input bg-bg px-3 py-2';

// A brand's no-login privacy request form (DPDP rights). The person confirms by an emailed link;
// the page says the same thing whether or not they are the brand's customer.
export default async function PrivacyRequestPage({
  params,
}: {
  params: Promise<{ token: string }>;
}) {
  const { token } = await params;
  const brand = await publicRightsBrand(appPool(), token);
  if (!brand) notFound();
  return (
    <>
      <h1>Privacy request to {brand.name}</h1>
      <p>
        Use this form to ask {brand.name} to show you the personal data it holds about you, correct
        it, delete it, stop messages, or to make a complaint. {brand.name} answers within{' '}
        {brand.dueDays} days of you confirming the request.
      </p>
      <DpdpForm
        action={submitPublicRequestAction.bind(null, token)}
        label="Privacy request"
        submit="Send request"
        once
      >
        <div>
          <label htmlFor="pr-kind" className="block text-sm font-medium">
            What would you like to do?
          </label>
          <select id="pr-kind" name="kind" className={input} defaultValue="access">
            {RIGHTS_KINDS.map((k) => (
              <option key={k} value={k}>
                {RIGHTS_KIND_LABELS[k]}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label htmlFor="pr-email" className="block text-sm font-medium">
            Your email address
          </label>
          <input
            id="pr-email"
            name="email"
            type="email"
            required
            maxLength={200}
            autoComplete="email"
            className={input}
            aria-describedby="pr-email-help"
          />
          <p id="pr-email-help" className="mt-1 text-xs text-fg-muted">
            We email you a link to confirm it is you.
          </p>
        </div>
        <div>
          <label htmlFor="pr-phone" className="block text-sm font-medium">
            Phone number you use with {brand.name} (optional)
          </label>
          <input
            id="pr-phone"
            name="phone"
            type="tel"
            maxLength={20}
            autoComplete="tel"
            className={input}
          />
        </div>
        <div>
          <label htmlFor="pr-name" className="block text-sm font-medium">
            Your name (optional)
          </label>
          <input id="pr-name" name="name" maxLength={120} autoComplete="name" className={input} />
        </div>
        <div>
          <label htmlFor="pr-details" className="block text-sm font-medium">
            Details (optional)
          </label>
          <textarea id="pr-details" name="details" rows={4} maxLength={4000} className={input} />
        </div>
      </DpdpForm>
      {brand.grievanceName || brand.grievanceEmail || brand.grievancePhone ? (
        <>
          <h2>Grievance Officer</h2>
          <p>
            {[brand.grievanceName, brand.grievanceEmail, brand.grievancePhone]
              .filter(Boolean)
              .join(' · ')}
          </p>
        </>
      ) : null}
      <p className="text-sm text-fg-muted">
        If you are not satisfied with the answer, you can complain to the Data Protection Board of
        India. This form is run by Nudgely for {brand.name}.
      </p>
    </>
  );
}
