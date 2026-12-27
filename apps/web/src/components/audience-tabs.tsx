import Link from 'next/link';

/** Sub-navigation for the Audience area. */
export function AudienceTabs({
  slug,
  current,
  canImport,
}: {
  slug: string;
  current: 'contacts' | 'segments' | 'rfm' | 'predictions' | 'import' | 'move-in';
  canImport: boolean;
}) {
  const base = `/w/${slug}/audience`;
  const tabs = [
    { key: 'contacts', label: 'Contacts', href: base },
    { key: 'segments', label: 'Segments', href: `${base}/segments` },
    { key: 'rfm', label: 'RFM', href: `${base}/rfm` },
    { key: 'predictions', label: 'Predictions', href: `${base}/predictions` },
    ...(canImport ? [{ key: 'import', label: 'Import CSV', href: `${base}/import` }] : []),
    ...(canImport ? [{ key: 'move-in', label: 'Move in', href: `${base}/move-in` }] : []),
  ];
  return (
    <nav aria-label="Audience" className="flex gap-1 border-b border-border">
      {tabs.map((t) => (
        <Link
          key={t.key}
          href={t.href}
          aria-current={current === t.key ? 'page' : undefined}
          data-testid={t.key === 'predictions' ? 'predictions-link' : undefined}
          className={`-mb-px inline-flex min-h-11 items-center border-b-2 px-3 text-sm font-medium ${current === t.key ? 'border-primary text-primary' : 'border-transparent text-fg-muted hover:text-fg'}`}
        >
          {t.label}
        </Link>
      ))}
    </nav>
  );
}
