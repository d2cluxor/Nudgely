import type { Metadata } from 'next';
import Link from 'next/link';
import { ArrowLeft } from 'lucide-react';
import { can } from '@nudgely/core';
import { getCallingSetup } from '@nudgely/db';
import {
  simulateCustomerAnswerAction,
  simulateCustomerHangUpAction,
  simulateInboundCallAction,
  simulatePermissionReplyAction,
  testPhoneCallsAction,
} from '@/app/call-actions';
import { TestPhone } from '@/components/test-phone';
import { TopBar } from '@/components/top-bar';
import { callIceServers } from '@/lib/call-ice';
import { appPool } from '@/lib/db';
import { sandboxChannelEnabled } from '@/lib/flags';
import { requireMembership } from '@/lib/session';

export const metadata: Metadata = { title: 'Test phone' };
export const dynamic = 'force-dynamic';

export default async function TestPhonePage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const { user, membership } = await requireMembership(slug);
  const actor = { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
  const allowed = sandboxChannelEnabled() && can(membership.role, 'inbox.reply');
  const setup = allowed ? await getCallingSetup(appPool(), actor).catch(() => null) : null;
  const ready = setup?.provider === 'sandbox';

  return (
    <>
      <TopBar title="Test phone" />
      <main className="max-w-4xl space-y-5 p-4 lg:p-6">
        <Link
          href={`/w/${slug}/settings/channels#calling`}
          className="inline-flex items-center gap-1.5 text-sm text-fg-muted hover:text-fg"
        >
          <ArrowLeft aria-hidden className="size-4" />
          Back to WhatsApp calling
        </Link>
        {!ready ? (
          <p className="rounded-md bg-surface-2 p-4 text-sm text-fg-muted">
            {!sandboxChannelEnabled()
              ? 'Test numbers are turned off on this server.'
              : !allowed
                ? 'Your role cannot use the test phone.'
                : 'The test phone works only with a test WhatsApp number. Add one in Settings → Channels.'}
          </p>
        ) : (
          <div className="grid gap-6 lg:grid-cols-[1fr_360px]">
            <div className="space-y-3 text-sm text-fg-muted">
              <h2 className="text-h4 font-semibold text-fg">Try calling without Meta</h2>
              <p>
                This page acts as your customer’s phone on the test number {setup.phone ?? ''}. Keep
                your inbox open in another tab (or another browser) to be the agent.
              </p>
              <ol className="list-decimal space-y-1 pl-5">
                <li>Switch calling on in Settings → Channels → WhatsApp calling.</li>
                <li>
                  Tap <strong>Call the business</strong>. The call bar rings in your other tab;
                  answer it there and talk.
                </li>
                <li>
                  To test calling a customer: in the inbox chat tap <strong>Ask to call</strong>,
                  then <strong>Allow calls for 7 days</strong> here, then <strong>Call</strong> in
                  the inbox and answer here.
                </li>
              </ol>
              <p>Both tabs ask for the microphone. Use headphones to avoid echo.</p>
            </div>
            <TestPhone
              iceServers={callIceServers()}
              actions={{
                call: simulateInboundCallAction.bind(null, slug),
                list: testPhoneCallsAction.bind(null, slug),
                answer: simulateCustomerAnswerAction.bind(null, slug),
                hangUp: simulateCustomerHangUpAction.bind(null, slug),
                permission: simulatePermissionReplyAction.bind(null, slug),
              }}
            />
          </div>
        )}
      </main>
    </>
  );
}
