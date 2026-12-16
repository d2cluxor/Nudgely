import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { ArrowLeft } from 'lucide-react';
import { RFM_COHORTS, RFM_INFO, can, type RfmCohort, type SegmentRule } from '@nudgely/core';
import { previewSegmentAction, saveSegmentAction } from '@/app/segment-actions';
import { SegmentBuilder } from '@/components/segment-builder';
import { TopBar } from '@/components/top-bar';
import { requireMembership } from '@/lib/session';

export const metadata: Metadata = { title: 'New segment' };

export default async function NewSegmentPage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<{ rfm?: string }>;
}) {
  const { slug } = await params;
  const { rfm } = await searchParams;
  const cohort = (RFM_COHORTS as readonly string[]).includes(rfm ?? '') ? (rfm as RfmCohort) : null;
  const firstRule: SegmentRule = cohort
    ? { field: 'rfm_segment', op: 'is', value: cohort }
    : { field: 'consent', channel: 'whatsapp', purpose: 'marketing', op: 'is', value: 'granted' };
  const { membership } = await requireMembership(slug);
  if (!can(membership.role, 'segments.write')) notFound();
  return (
    <>
      <TopBar title="New segment" />
      <main className="max-w-7xl space-y-6 p-4 lg:p-6">
        <Link
          href={`/w/${slug}/audience/segments`}
          className="inline-flex items-center gap-1 text-sm text-primary hover:underline"
        >
          <ArrowLeft aria-hidden className="size-4" /> Segments
        </Link>
        <SegmentBuilder
          mode="create"
          initial={{
            name: cohort ? `${RFM_INFO[cohort].label} (RFM)` : '',
            description: '',
            kind: 'dynamic',
            definition: {
              match: 'all',
              rules: cohort
                ? [
                    firstRule,
                    {
                      field: 'consent',
                      channel: 'whatsapp',
                      purpose: 'marketing',
                      op: 'is',
                      value: 'granted',
                    },
                  ]
                : [firstRule],
            },
          }}
          preview={previewSegmentAction.bind(null, slug)}
          save={saveSegmentAction.bind(null, slug, null)}
        />
      </main>
    </>
  );
}
