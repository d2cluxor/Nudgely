import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { ArrowLeft } from 'lucide-react';
import {
  CHURN_RISK_INFO,
  RFM_COHORTS,
  RFM_INFO,
  can,
  type RfmCohort,
  type SegmentRule,
} from '@nudgely/core';

const RISKS = ['low', 'medium', 'high'] as const;
type Risk = (typeof RISKS)[number];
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
  searchParams: Promise<{ rfm?: string; risk?: string }>;
}) {
  const { slug } = await params;
  const { rfm, risk: riskParam } = await searchParams;
  const cohort = (RFM_COHORTS as readonly string[]).includes(rfm ?? '') ? (rfm as RfmCohort) : null;
  const risk =
    !cohort && (RISKS as readonly string[]).includes(riskParam ?? '') ? (riskParam as Risk) : null;
  const firstRule: SegmentRule = cohort
    ? { field: 'rfm_segment', op: 'is', value: cohort }
    : risk
      ? { field: 'churn_risk', op: 'is', value: risk }
      : { field: 'consent', channel: 'whatsapp', purpose: 'marketing', op: 'is', value: 'granted' };
  const prefilled = Boolean(cohort || risk);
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
            name: cohort
              ? `${RFM_INFO[cohort].label} (RFM)`
              : risk
                ? `${CHURN_RISK_INFO[risk].label} (predicted)`
                : '',
            description: '',
            kind: 'dynamic',
            definition: {
              match: 'all',
              rules: prefilled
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
