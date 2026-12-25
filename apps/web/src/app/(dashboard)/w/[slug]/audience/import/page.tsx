import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { can } from '@nudgely/core';
import { getCampaign, listImports, liveNotices } from '@nudgely/db';
import { previewImportAction, runImportAction } from '@/app/import-actions';
import { AudienceTabs } from '@/components/audience-tabs';
import { ImportWizard } from '@/components/import-wizard';
import { TopBar } from '@/components/top-bar';
import { appPool } from '@/lib/db';
import { requireMembership } from '@/lib/session';

export const metadata: Metadata = { title: 'Import contacts' };

const timeFmt = new Intl.DateTimeFormat('en-IN', {
  dateStyle: 'medium',
  timeStyle: 'short',
  timeZone: 'Asia/Kolkata',
});

export default async function ImportPage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<{ campaign?: string }>;
}) {
  const { slug } = await params;
  const { campaign: campaignId } = await searchParams;
  const { user, membership } = await requireMembership(slug);
  if (!can(membership.role, 'contacts.import')) notFound();
  const actor = { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
  const [imports, notices] = await Promise.all([
    listImports(appPool(), actor),
    liveNotices(appPool(), actor),
  ]);
  // "Upload a list" from a draft campaign: the file becomes that campaign's audience.
  const draft = campaignId
    ? await getCampaign(appPool(), actor, campaignId).catch(() => null)
    : null;
  const campaign = draft && draft.status === 'draft' ? { id: draft.id, name: draft.name } : null;

  return (
    <>
      <TopBar title="Audience" />
      <main className="max-w-4xl space-y-8 p-4 lg:p-6">
        <AudienceTabs slug={slug} current="import" canImport />
        <ImportWizard
          slug={slug}
          canDeclareConsent={can(membership.role, 'consents.opt_in')}
          notices={{
            whatsapp: notices['whatsapp:marketing'],
            email: notices['email:marketing'],
          }}
          preview={previewImportAction.bind(null, slug)}
          run={runImportAction.bind(null, slug)}
          campaign={campaign}
        />
        {imports.length ? (
          <section aria-labelledby="history-title">
            <h2 id="history-title" className="text-h3 font-semibold">
              Past imports
            </h2>
            <table className="mt-3 w-full text-left text-sm">
              <thead className="text-fg-muted">
                <tr>
                  <th scope="col" className="py-2 pr-4 font-medium">
                    File
                  </th>
                  <th scope="col" className="py-2 pr-4 font-medium">
                    Result
                  </th>
                  <th scope="col" className="py-2 pr-4 font-medium">
                    Consent declared
                  </th>
                  <th scope="col" className="py-2 font-medium">
                    By
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {imports.map((i) => (
                  <tr key={i.id}>
                    <td className="py-2 pr-4">
                      {i.fileName}
                      <div className="text-xs text-fg-muted">{timeFmt.format(i.createdAt)}</div>
                    </td>
                    <td className="py-2 pr-4">
                      {i.status === 'failed' ? (
                        <span className="text-danger">
                          Stopped part way: {i.created} new, {i.updated} updated
                        </span>
                      ) : (
                        <>
                          {i.created} new · {i.updated} updated · {i.skipped} skipped
                        </>
                      )}
                      {i.issueCount ? (
                        <div>
                          <a
                            href={`/w/${slug}/audience/import/${i.id}/report`}
                            className="text-xs text-primary hover:underline"
                          >
                            Row report ({i.issueCount})
                          </a>
                        </div>
                      ) : null}
                    </td>
                    <td className="py-2 pr-4">
                      {i.channels.length
                        ? i.channels
                            .map((c) => (c === 'whatsapp' ? 'WhatsApp' : 'Email'))
                            .join(', ')
                        : 'None'}
                    </td>
                    <td className="py-2 text-fg-muted">{i.by ?? '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        ) : null}
      </main>
    </>
  );
}
