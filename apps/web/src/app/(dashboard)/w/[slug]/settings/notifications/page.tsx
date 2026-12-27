import type { Metadata } from 'next';
import Link from 'next/link';
import { BellRing, Smartphone } from 'lucide-react';
import { can } from '@nudgely/core';
import { webPushConfigFromEnv } from '@nudgely/adapters';
import { getPushSettings } from '@nudgely/db';
import {
  removePushDeviceAction,
  removeThisDeviceAction,
  savePushPrefsAction,
  savePushSubscriptionAction,
  sendTestPushAction,
} from '@/app/push-actions';
import { InstallCard } from '@/components/pwa';
import { PushDevicePanel, PushPrefsForm } from '@/components/push-settings';
import { TopBar } from '@/components/top-bar';
import { appPool } from '@/lib/db';
import { requireMembership } from '@/lib/session';

export const metadata: Metadata = { title: 'Phone and notifications' };
export const dynamic = 'force-dynamic';

const when = (d: Date) =>
  new Intl.DateTimeFormat('en-IN', {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: 'Asia/Kolkata',
  }).format(d);

export default async function NotificationSettingsPage({
  params,
}: {
  params: Promise<{ slug: string }>;
}) {
  const { slug } = await params;
  const { user, membership } = await requireMembership(slug);
  const actor = { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
  const canReply = can(membership.role, 'inbox.reply');
  const settings = canReply ? await getPushSettings(appPool(), actor) : null;
  const vapid = webPushConfigFromEnv()?.vapid.publicKey ?? null;

  return (
    <>
      <TopBar title="Phone and notifications" />
      <main className="max-w-3xl space-y-6 p-4 lg:p-6">
        <section
          aria-labelledby="install-title"
          className="rounded-lg border border-border bg-surface p-5"
        >
          <div className="mb-3 flex items-start gap-3">
            <span className="grid size-10 shrink-0 place-items-center rounded-full bg-success-bg text-success">
              <Smartphone aria-hidden className="size-5" />
            </span>
            <div>
              <h2 id="install-title" className="text-h3 font-semibold">
                Nudgely on your phone
              </h2>
              <p className="text-sm text-fg-muted">
                Install Nudgely like an app: it opens full screen from your home screen, with the
                inbox one tap away. Nothing to download from an app store.
              </p>
            </div>
          </div>
          <InstallCard />
          <p className="mt-3 text-sm">
            <Link
              href={`/w/${slug}/settings/phone-app`}
              className="text-primary underline"
              data-testid="phone-app-link"
            >
              Get notifications in the Nudgely phone app
            </Link>
          </p>
        </section>

        <section
          aria-labelledby="push-title"
          className="rounded-lg border border-border bg-surface p-5"
        >
          <div className="mb-4 flex items-start gap-3">
            <span className="grid size-10 shrink-0 place-items-center rounded-full bg-info-bg text-info">
              <BellRing aria-hidden className="size-5" />
            </span>
            <div>
              <h2 id="push-title" className="text-h3 font-semibold">
                New chat notifications
              </h2>
              <p className="text-sm text-fg-muted">
                Get a ping on this phone or computer when a customer writes on WhatsApp, even when
                Nudgely is closed. These settings are yours alone, for {membership.name}.
              </p>
            </div>
          </div>
          {settings ? (
            <div className="grid gap-6 md:grid-cols-2">
              <PushDevicePanel
                vapidPublicKey={vapid}
                devices={settings.devices.map((d) => ({
                  id: d.id,
                  device: d.device,
                  endpoint: d.endpoint,
                  added: when(d.createdAt),
                  lastUsed: d.lastSuccessAt ? when(d.lastSuccessAt) : null,
                  lastError: d.lastError,
                }))}
                actions={{
                  save: savePushSubscriptionAction.bind(null, slug),
                  removeThis: removeThisDeviceAction.bind(null, slug),
                  removeDevice: removePushDeviceAction.bind(null, slug),
                  test: sendTestPushAction.bind(null, slug),
                }}
              />
              <div>
                <p className="mb-1 text-sm font-medium">Notify me about</p>
                <PushPrefsForm
                  action={savePushPrefsAction.bind(null, slug)}
                  prefs={settings.prefs}
                />
                {!settings.available ? (
                  <p className="mt-2 text-xs text-fg-muted">
                    You are not taking chats right now. Switch it on at the top of the{' '}
                    <Link href={`/w/${slug}/inbox`} className="text-primary underline">
                      inbox
                    </Link>
                    .
                  </p>
                ) : null}
              </div>
            </div>
          ) : (
            <p className="text-sm text-fg-muted">
              Chat notifications are for teammates who reply to customers. Your role does not reply
              to chats.
            </p>
          )}
        </section>
      </main>
    </>
  );
}
