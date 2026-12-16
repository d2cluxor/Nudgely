import { notFound } from 'next/navigation';
import { EmptyState } from '@/components/empty-state';
import { TopBar } from '@/components/top-bar';
import { findArea } from '@/lib/nav';

export default async function AreaPage({
  params,
}: {
  params: Promise<{ slug: string; area: string }>;
}) {
  const { area: areaSlug } = await params;
  const area = findArea(areaSlug);
  if (!area || !area.slug) notFound();
  return (
    <>
      <TopBar title={area.label} />
      <main className="p-4 lg:p-6">
        <EmptyState
          icon={area.icon}
          title={area.label}
          body={area.description}
          note={`Planned for sprint ${area.sprint} (doc 16).`}
        />
      </main>
    </>
  );
}
