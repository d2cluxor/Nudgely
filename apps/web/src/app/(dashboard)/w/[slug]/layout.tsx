import { Sidebar } from '@/components/sidebar';

export default async function WorkspaceLayout({
  children,
  params,
}: {
  children: React.ReactNode;
  params: Promise<{ slug: string }>;
}) {
  const { slug } = await params;
  // Workspace lookup + membership check arrive with auth in Sprint 1; the slug is display-only for now.
  const workspaceName = slug === 'demo' ? 'Demo Brand' : slug;
  return (
    <div className="flex min-h-dvh">
      <Sidebar workspaceSlug={slug} workspaceName={workspaceName} />
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="border-b border-border bg-warning-bg px-4 py-1.5 text-center text-sm text-warning lg:px-6">
          Trial: 14 days left ·{' '}
          <span className="font-medium underline underline-offset-2">Choose a plan</span>
        </div>
        {children}
      </div>
    </div>
  );
}
