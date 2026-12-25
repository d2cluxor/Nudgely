import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { GST_STATES, amountInWords, can, formatPaise } from '@nudgely/core';
import { getInvoice } from '@nudgely/db';
import { PrintButton } from '@/components/print-button';
import { appPool } from '@/lib/db';
import { requireMembership } from '@/lib/session';

export const metadata: Metadata = { title: 'Invoice' };
export const dynamic = 'force-dynamic';

const day = (d: Date | string) =>
  new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium', timeZone: 'Asia/Kolkata' }).format(
    new Date(d),
  );
const state = (code: string) => `${GST_STATES[code] ?? code} (${code})`;

/** A GST tax invoice, laid out to print or save as PDF from the browser. */
export default async function InvoicePage({
  params,
}: {
  params: Promise<{ slug: string; id: string }>;
}) {
  const { slug, id } = await params;
  const { user, membership } = await requireMembership(slug);
  if (!can(membership.role, 'invoices.read')) notFound();
  const inv = await getInvoice(
    appPool(),
    { workspaceId: membership.workspaceId, userId: user.id, role: membership.role },
    id,
  );
  if (!inv) notFound();
  const b = inv.buyer;
  return (
    <main className="mx-auto max-w-3xl p-4 lg:p-8 print:p-0">
      <div className="mb-4 flex items-center justify-between print:hidden">
        <Link
          href={`/w/${slug}/settings/billing#invoices`}
          className="text-sm text-primary underline"
        >
          ← Billing
        </Link>
        <PrintButton />
      </div>
      <article
        className="rounded-lg border border-border bg-white p-8 text-sm text-slate-900 print:border-0"
        data-testid="invoice"
      >
        <header className="flex flex-wrap justify-between gap-4 border-b border-slate-200 pb-4">
          <div>
            <h1 className="text-xl font-bold">Tax invoice</h1>
            <p className="font-mono">{inv.number}</p>
            <p>Date: {day(inv.issuedAt)}</p>
            {inv.paidAt ? (
              <p className="font-medium text-green-700">Paid on {day(inv.paidAt)}</p>
            ) : null}
          </div>
          <div className="text-right">
            <p className="font-semibold">{inv.supplier.legalName}</p>
            <p className="max-w-xs whitespace-pre-line">{inv.supplier.address}</p>
            {inv.supplier.gstin ? (
              <p>GSTIN {inv.supplier.gstin}</p>
            ) : (
              <p className="text-amber-700">GSTIN not set</p>
            )}
            <p>State {state(inv.supplier.stateCode)}</p>
            {inv.supplier.email ? <p>{inv.supplier.email}</p> : null}
          </div>
        </header>
        <section className="grid gap-4 border-b border-slate-200 py-4 sm:grid-cols-2">
          <div>
            <h2 className="text-xs font-semibold uppercase tracking-wide text-slate-500">
              Billed to
            </h2>
            {b ? (
              <>
                <p className="font-semibold">{b.legalName}</p>
                <p>{b.addressLine1}</p>
                {b.addressLine2 ? <p>{b.addressLine2}</p> : null}
                <p>
                  {b.city} {b.pincode}
                </p>
                {b.gstin ? <p>GSTIN {b.gstin}</p> : <p>Unregistered (no GSTIN)</p>}
              </>
            ) : null}
          </div>
          <div className="sm:text-right">
            <p>Place of supply: {state(inv.placeOfSupply)}</p>
            {inv.sac ? <p>SAC {inv.sac}</p> : null}
            {inv.periodStart && inv.periodEnd ? (
              <p>
                Service period: {day(inv.periodStart)} – {day(inv.periodEnd)}
              </p>
            ) : null}
            <p>Reverse charge: No</p>
          </div>
        </section>
        <table className="my-4 w-full">
          <thead>
            <tr className="border-b border-slate-200 text-left text-xs uppercase text-slate-500">
              <th className="py-2">#</th>
              <th className="py-2">Description</th>
              <th className="py-2 text-right">Taxable value</th>
            </tr>
          </thead>
          <tbody>
            {inv.lines.map((l) => (
              <tr key={l.no} className="border-b border-slate-100">
                <td className="py-2 align-top">{l.no}</td>
                <td className="py-2">{l.description}</td>
                <td className="py-2 text-right tabular-nums">{formatPaise(l.taxableMinor)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <dl className="ml-auto max-w-xs space-y-1">
          <div className="flex justify-between">
            <dt>Taxable value</dt>
            <dd className="tabular-nums">{formatPaise(inv.taxableMinor)}</dd>
          </div>
          {inv.igstMinor ? (
            <div className="flex justify-between">
              <dt>IGST 18%</dt>
              <dd className="tabular-nums">{formatPaise(inv.igstMinor)}</dd>
            </div>
          ) : (
            <>
              <div className="flex justify-between">
                <dt>CGST 9%</dt>
                <dd className="tabular-nums">{formatPaise(inv.cgstMinor)}</dd>
              </div>
              <div className="flex justify-between">
                <dt>SGST 9%</dt>
                <dd className="tabular-nums">{formatPaise(inv.sgstMinor)}</dd>
              </div>
            </>
          )}
          <div className="flex justify-between border-t border-slate-300 pt-1 text-base font-bold">
            <dt>Total</dt>
            <dd className="tabular-nums">{formatPaise(inv.totalMinor)}</dd>
          </div>
        </dl>
        <p className="mt-4 text-slate-600">In words: {amountInWords(inv.totalMinor)}</p>
        <p className="mt-6 text-xs text-slate-500">
          This is a computer-generated invoice and needs no signature.
        </p>
      </article>
    </main>
  );
}
