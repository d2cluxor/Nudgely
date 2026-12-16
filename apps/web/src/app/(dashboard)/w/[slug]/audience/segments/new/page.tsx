import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { ArrowLeft } from 'lucide-react';
import { can } from '@nudgely/core';
import { previewSegmentAction, saveSegmentAction } from '@/app/segment-actions';
import { SegmentBuilder } from '@/components/segment-builder';
import { TopBar } from '@/components/top-bar';
import { requireMembership } from '@/lib/session';

export const metadata: Metadata = { title: 'New segment' };

export default async function NewSegmentPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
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
            name: '',
            description: '',
            kind: 'dynamic',
            definition: {
              match: 'all',
              rules: [
                {
                  field: 'consent',
                  channel: 'whatsapp',
                  purpose: 'marketing',
                  op: 'is',
                  value: 'granted',
                },
              ],
            },
          }}
          preview={previewSegmentAction.bind(null, slug)}
          save={saveSegmentAction.bind(null, slug, null)}
        />
      </main>
    </>
  );
}
