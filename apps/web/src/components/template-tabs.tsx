import Link from 'next/link';

/** WhatsApp / Email / SMS / Forms switch at the top of Templates. */
export function TemplateTabs({
  slug,
  current,
}: {
  slug: string;
  current: 'whatsapp' | 'email' | 'sms' | 'forms';
}) {
  const tabs = [
    ['whatsapp', 'WhatsApp', `/w/${slug}/templates`],
    ['email', 'Email', `/w/${slug}/templates/email`],
    ['sms', 'SMS', `/w/${slug}/templates/sms`],
    ['forms', 'Forms', `/w/${slug}/templates/forms`],
  ] as const;
  return (
    <nav aria-label="Template channel" className="flex gap-1 border-b border-border">
      {tabs.map(([key, label, href]) => (
        <Link
          key={key}
          href={href}
          aria-current={current === key ? 'page' : undefined}
          className={`-mb-px min-h-11 border-b-2 px-4 py-2.5 text-sm font-medium ${current === key ? 'border-primary text-fg' : 'border-transparent text-fg-muted hover:text-fg'}`}
        >
          {label}
        </Link>
      ))}
    </nav>
  );
}
