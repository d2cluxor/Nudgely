import type { Metadata } from 'next';
import { BellRing, Download, Link2, Smartphone } from 'lucide-react';
import { listMobileSessions } from '@nudgely/db';
import { createPhonePairingAction, revokePhoneAction } from '@/app/phone-app-actions';
import { LinkedPhones, PhonePairing } from '@/components/phone-app';
import { TopBar } from '@/components/top-bar';
import { appPool } from '@/lib/db';
import { requireMembership } from '@/lib/session';

export const metadata: Metadata = { title: 'Phone app' };
export const dynamic = 'force-dynamic';

const when = (d: Date) =>
  new Intl.DateTimeFormat('en-IN', {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: 'Asia/Kolkata',
  }).format(d);

export default async function PhoneAppPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const { user } = await requireMembership(slug);
  const sessions = await listMobileSessions(appPool(), user.id);

  return (
    <>
      <TopBar title="Phone app" />
      <main className="max-w-3xl space-y-6 p-4 lg:p-6">
        <div className="flex items-start gap-3">
          <span className="grid size-10 shrink-0 place-items-center rounded-full bg-success-bg text-success">
            <Smartphone aria-hidden className="size-5" />
          </span>
          <p className="text-fg-muted">
            Reply to customers from your phone with the Nudgely app: the team inbox, saved replies
            and notes, and a notification the moment a customer writes or a chat is given to you.
            Linking is just for you; it works for every brand you are part of.
          </p>
        </div>

        <section
          aria-labelledby="install-title"
          className="rounded-lg border border-border bg-surface p-5"
        >
          <h2 id="install-title" className="flex items-center gap-2 text-h3 font-semibold">
            <Download aria-hidden className="size-5 text-fg-muted" /> 1. Install the app
          </h2>
          <p className="mt-2 text-sm text-fg-muted">
            Coming to the Play Store and the App Store. Search for “Nudgely” there once it is
            listed.
          </p>
          <p className="mt-2 text-xs text-fg-subtle">
            Testing before release: open the Nudgely test build in the Expo Go app, using the link
            your Nudgely contact shared.
          </p>
        </section>

        <section
          aria-labelledby="link-title"
          className="rounded-lg border border-border bg-surface p-5"
        >
          <h2 id="link-title" className="flex items-center gap-2 text-h3 font-semibold">
            <Link2 aria-hidden className="size-5 text-fg-muted" /> 2. Link this phone
          </h2>
          <p className="mb-4 mt-2 text-sm text-fg-muted">
            Show a code here and scan it with the app. You stay signed in on the phone while you use
            it at least once a month (up to 90 days), and you can sign it out from this page any
            time.
          </p>
          <PhonePairing
            create={createPhonePairingAction.bind(null, slug)}
            phones={sessions.length}
          />
        </section>

        <section
          aria-labelledby="phones-title"
          className="rounded-lg border border-border bg-surface"
        >
          <h2 id="phones-title" className="border-b border-border px-5 py-3 text-h3 font-semibold">
            Linked phones
          </h2>
          <LinkedPhones
            phones={sessions.map((s) => ({
              id: s.id,
              device: s.device,
              platform: s.platform,
              appVersion: s.appVersion,
              added: when(s.createdAt),
              lastUsed: when(s.lastSeenAt),
              expires: when(s.expiresAt),
            }))}
            revoke={revokePhoneAction.bind(null, slug)}
          />
        </section>

        <p className="flex items-center gap-2 text-sm text-fg-muted">
          <BellRing aria-hidden className="size-4" /> Notifications on the phone follow the same
          choices as on the web (Settings → Phone and notifications); turn them on or off per brand
          in the app.
        </p>
      </main>
    </>
  );
}
