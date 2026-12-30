import type { Metadata } from 'next';
import Link from 'next/link';
import { SUBPROCESSOR_NOTICE_DAYS } from '@nudgely/core';
import { publicSubprocessors } from '@nudgely/db';
import { appPool } from '@/lib/db';

export const metadata: Metadata = { title: 'Sub-processors' };
export const dynamic = 'force-dynamic';

const dateFmt = new Intl.DateTimeFormat('en-IN', { dateStyle: 'long', timeZone: 'Asia/Kolkata' });
const CHANGE: Record<string, string> = { added: 'New', changed: 'Changed', removed: 'Removed' };

export default async function SubprocessorsPage() {
  const list = await publicSubprocessors(appPool());
  const upcoming = list.changes.filter((c) => c.upcoming);
  const past = list.changes.filter((c) => !c.upcoming);
  return (
    <>
      <h1>Sub-processors</h1>
      <p>
        Service providers Nudgely uses to run the service and that may process personal data for the
        brands that use Nudgely. Under our <Link href="/legal/dpa">Data Processing Agreement</Link>{' '}
        we give brands at least {SUBPROCESSOR_NOTICE_DAYS} days’ notice before adding or changing
        one, in the app and by email to the brand owner.
      </p>
      <p className="text-sm text-fg-muted">
        Services a brand connects with its own account (its Shopify store, WhatsApp Business
        account, payment gateway or SMS provider) are the brand’s own providers and are not listed
        here.
      </p>

      {upcoming.length ? (
        <>
          <h2>Coming changes</h2>
          <ul>
            {upcoming.map((c) => (
              <li key={c.id}>
                <strong>
                  {CHANGE[c.change]}: {c.name}
                </strong>{' '}
                from {dateFmt.format(new Date(c.effectiveAt))}. {c.summary} (Purpose: {c.purpose};
                data: {c.dataCategories}; location: {c.location}.) Announced{' '}
                {dateFmt.format(new Date(c.announcedAt))}.
              </li>
            ))}
          </ul>
        </>
      ) : null}

      <h2>Current list</h2>
      <div className="overflow-x-auto">
        <table className="w-full text-left text-sm">
          <thead>
            <tr className="border-b border-border">
              <th className="py-2 pr-4">Sub-processor</th>
              <th className="py-2 pr-4">Purpose</th>
              <th className="py-2 pr-4">Personal data</th>
              <th className="py-2">Location</th>
            </tr>
          </thead>
          <tbody>
            {list.current.map((p) => (
              <tr key={p.id} className="border-b border-border align-top">
                <td className="py-2 pr-4 font-medium">{p.name}</td>
                <td className="py-2 pr-4">{p.purpose}</td>
                <td className="py-2 pr-4">{p.dataCategories}</td>
                <td className="py-2">{p.location}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {past.length ? (
        <>
          <h2>Changes in the last year</h2>
          <ul>
            {past.map((c) => (
              <li key={c.id}>
                {dateFmt.format(new Date(c.effectiveAt))}: {CHANGE[c.change]} {c.name}. {c.summary}
              </li>
            ))}
          </ul>
        </>
      ) : null}
    </>
  );
}
