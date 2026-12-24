import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { can } from '@nudgely/core';
import { getChatMenu } from '@nudgely/db';
import { saveChatMenuAction } from '@/app/chat-menu-actions';
import { ChatMenuForm } from '@/components/chat-menu-form';
import { TopBar } from '@/components/top-bar';
import { appPool } from '@/lib/db';
import { requireMembership } from '@/lib/session';

export const metadata: Metadata = { title: 'Chat menu' };
export const dynamic = 'force-dynamic';

export default async function ChatMenuPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const { user, membership } = await requireMembership(slug);
  if (!can(membership.role, 'workspace.settings.read')) notFound();
  const menu = await getChatMenu(appPool(), {
    workspaceId: membership.workspaceId,
    userId: user.id,
    role: membership.role,
  });
  return (
    <>
      <TopBar title="Chat menu" />
      <main className="max-w-5xl space-y-6 p-4 lg:p-6">
        <Link href={`/w/${slug}/settings`} className="text-sm text-primary hover:underline">
          ← Settings
        </Link>
        <p className="max-w-2xl text-fg-muted">
          A tap-to-choose menu on WhatsApp. Customers write “hi” or “menu”, pick an option, and get
          an answer straight away — order status, returns, or a person from your team. Your team can
          also send it from the inbox.
        </p>
        <ChatMenuForm
          action={saveChatMenuAction.bind(null, slug)}
          initial={menu}
          brand={membership.name}
          canEdit={can(membership.role, 'workspace.settings.edit')}
        />
      </main>
    </>
  );
}
