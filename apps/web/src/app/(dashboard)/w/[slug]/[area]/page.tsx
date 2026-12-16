import { notFound } from 'next/navigation';
import { EmptyState } from '@/components/empty-state';
import { TopBar } from '@/components/top-bar';
import { NAV_AREAS, findArea } from '@/lib/nav';

export function generateStaticParams() {
  return NAV_AREAS.filter((a) => a.slug).map((a) => ({ area: a.slug }));
}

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
