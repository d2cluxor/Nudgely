import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { can } from '@nudgely/core';
import { getJourneyEditor, usableDiscountPools } from '@nudgely/db';
import {
  discardJourneyDraftAction,
  publishJourneyAction,
  renameJourneyAction,
  restoreJourneyVersionAction,
  saveJourneyDraftAction,
} from '@/app/journey-editor-actions';
import { uploadJourneyMediaAction } from '@/app/journey-media-actions';
import { JourneyCanvas } from '@/components/journey-canvas';
import { TopBar } from '@/components/top-bar';
import { appPool } from '@/lib/db';
import { requireMembership } from '@/lib/session';
import { VIEW_AS_LIVE_PUBLISH_NOTE, viewAsBlocksLiveJourneyChange } from '@/lib/view-as';

export const metadata: Metadata = { title: 'Edit journey' };

export default async function JourneyEditPage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string; id: string }>;
  searchParams: Promise<{ v?: string; published?: string; live?: string; d?: string }>;
}) {
  const { slug, id } = await params;
  const { v, published, live, d } = await searchParams;
  const { user, membership, viewAs } = await requireMembership(slug);
  if (!can(membership.role, 'journeys.read')) notFound();
  const actor = { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
  const version = Number(v);
  const e = await getJourneyEditor(
    appPool(),
    actor,
    id,
    Number.isInteger(version) && version > 0 ? { version } : {},
  );
  if (!e) notFound();
  // G2: code pools a send step can use.
  const discountPools = can(membership.role, 'campaigns.read')
    ? (await usableDiscountPools(appPool(), actor)).map(({ id: poolId, name, description }) => ({
        id: poolId,
        name,
        description,
      }))
    : [];

  return (
    <>
      <TopBar title={`Edit: ${e.name}`} />
      <JourneyCanvas
        // A new version, a discarded draft or another version to look at starts the canvas afresh.
        key={`${e.version}:${e.viewing ?? ''}:${e.draft ? 'draft' : 'clean'}:${d ?? ''}`}
        slug={slug}
        journeyId={e.id}
        name={e.name}
        status={e.status}
        version={e.version}
        baseVersion={e.draft?.baseVersion ?? e.version}
        viewing={e.viewing}
        definition={e.definition}
        layout={e.layout}
        draft={
          e.draft
            ? { savedAt: e.draft.savedAt.toISOString(), by: e.draft.by, stale: e.draft.stale }
            : null
        }
        problems={e.problems}
        stats={e.stats}
        versions={e.versions}
        options={{
          templates: e.templates,
          emailTemplates: e.emailTemplates,
          smsTemplates: e.smsTemplates,
          triggers: e.triggers,
          discountPools,
          media: e.media.map((m) => ({
            id: m.id,
            kind: m.kind,
            mime: m.mime,
            filename: m.filename,
          })),
          mediaBase: `/w/${slug}/media`,
          ...(e.canEdit ? { uploadMedia: uploadJourneyMediaAction.bind(null, slug) } : {}),
        }}
        canEdit={e.canEdit}
        canPublish={e.canPublish}
        publishBlockedNote={
          viewAsBlocksLiveJourneyChange(viewAs, e.status) ? VIEW_AS_LIVE_PUBLISH_NOTE : null
        }
        justPublished={
          Number(published) > 0 ? { version: Number(published), live: live === '1' } : null
        }
        actions={{
          save: saveJourneyDraftAction.bind(null, slug, e.id),
          publish: publishJourneyAction.bind(null, slug, e.id),
          discard: discardJourneyDraftAction.bind(null, slug, e.id),
          restore: restoreJourneyVersionAction.bind(null, slug, e.id),
          rename: renameJourneyAction.bind(null, slug, e.id),
        }}
      />
    </>
  );
}
