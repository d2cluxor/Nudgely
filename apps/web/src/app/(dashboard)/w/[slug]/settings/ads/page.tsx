import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { adsProviderFor, adsSandboxMode } from '@nudgely/adapters';
import { can } from '@nudgely/core';
import { adAccountChoices, adsMetaMessage, getAdsSetup, listChannelAccounts } from '@nudgely/db';
import {
  chooseAdAccountAction,
  completeAdsLoginAction,
  connectAdsSandboxAction,
  connectAdsWithWhatsAppAction,
  disconnectAdAccountAction,
  saveAdsCapAction,
} from '@/app/ad-actions';
import {
  AdsCapForm,
  AdsLoginButton,
  ChooseAdAccountForm,
  UseWhatsAppConnectionForm,
} from '@/components/ad-promotion-forms';
import { ActionButton } from '@/components/forms';
import { TopBar } from '@/components/top-bar';
import { adsLoginConfig } from '@/lib/ads';
import { appPool } from '@/lib/db';
import { credentialVault } from '@/lib/keys';
import { requireMembership } from '@/lib/session';

export const metadata: Metadata = { title: 'Ads' };
export const dynamic = 'force-dynamic';

const timeFmt = new Intl.DateTimeFormat('en-IN', {
  dateStyle: 'medium',
  timeStyle: 'short',
  timeZone: 'Asia/Kolkata',
});

// Phase H1: the brand's Meta ad account for "Promote a winning message", and its daily cap.
export default async function AdsSettingsPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const { user, membership, viewAs } = await requireMembership(slug);
  if (!can(membership.role, 'campaigns.read')) notFound();
  const actor = { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
  const setup = await getAdsSetup(appPool(), actor);
  const canConnect = can(membership.role, 'channels.manage') && !viewAs;
  const canCap = can(membership.role, 'workspace.settings.edit') && !viewAs;
  const account = setup.account;
  let choices: Awaited<ReturnType<typeof adAccountChoices>> = null;
  let choicesError: string | null = null;
  if (account?.status === 'pending' && canConnect) {
    try {
      choices = await adAccountChoices(appPool(), credentialVault(), actor, adsProviderFor);
    } catch (err) {
      choicesError = adsMetaMessage(err, 'list your ad accounts');
    }
  }
  const numbers = can(membership.role, 'channels.read')
    ? (await listChannelAccounts(appPool(), actor)).filter(
        (n) => n.provider === 'meta_cloud' && n.status !== 'disconnected',
      )
    : [];
  const login = adsLoginConfig();
  const sandbox = adsSandboxMode();

  return (
    <>
      <TopBar title="Ads" />
      <main className="max-w-3xl space-y-6 p-4 lg:p-6">
        <Link href={`/w/${slug}/settings`} className="text-sm text-primary hover:underline">
          ← Settings
        </Link>

        <section
          aria-labelledby="how-title"
          className="rounded-lg border border-border bg-surface p-5"
        >
          <h2 id="how-title" className="font-semibold">
            Promote a winning message as a Meta ad
          </h2>
          <ul className="mt-2 list-disc space-y-1 pl-5 text-sm text-fg-muted">
            <li>
              Turn a campaign that did well into a Click-to-WhatsApp ad on Facebook and Instagram,
              or a WhatsApp Status ad.
            </li>
            <li>
              Ads are paid from your own Meta ad account, in rupees. Nudgely never adds a charge on
              top.
            </li>
            <li>
              Nothing is spent until an owner or admin approves the ad here and types the most it
              can spend.
            </li>
            <li>
              Chats and orders that come from the ad show on its report.{' '}
              <Link href={`/w/${slug}/ads`} className="text-primary hover:underline">
                Go to ads
              </Link>
            </li>
          </ul>
        </section>

        <section
          aria-labelledby="acc-title"
          className="rounded-lg border border-border bg-surface p-5"
        >
          <h2 id="acc-title" className="font-semibold">
            Meta ad account
          </h2>
          {account?.status === 'connected' ? (
            <div className="mt-2 space-y-3 text-sm">
              <p>
                <strong>{account.adAccountName}</strong> (act_{account.adAccountId},{' '}
                {account.currency ?? 'currency not shown'}) with the Page{' '}
                <strong>{account.pageName}</strong>.
                {account.provider === 'sandbox'
                  ? ' This is a test account: nothing goes to Meta and nothing is spent.'
                  : ''}
              </p>
              <p className="text-fg-muted">
                Connected{account.connectedAt ? ` ${timeFmt.format(account.connectedAt)}` : ''}
                {account.connectedBy ? ` by ${account.connectedBy}` : ''}
                {account.credentialShared ? ', using the WhatsApp number’s Meta connection' : ''}.
              </p>
              {account.currency && account.currency !== 'INR' ? (
                <p className="rounded-md bg-warning-bg p-3 text-warning">
                  This ad account bills in {account.currency}. Budgets here are in rupees; connect
                  an INR ad account.
                </p>
              ) : null}
              {account.lastError ? (
                <p className="rounded-md bg-danger-bg p-3 text-danger">{account.lastError}</p>
              ) : null}
              {canConnect ? (
                <ActionButton
                  action={disconnectAdAccountAction.bind(null, slug)}
                  label="Disconnect"
                  tone="danger"
                  confirmText="Disconnect the ad account? Ads already on Meta keep their settings; pause running ads first."
                />
              ) : null}
            </div>
          ) : account?.status === 'pending' ? (
            <div className="mt-3 space-y-3">
              <p className="text-sm text-fg-muted">
                Choose the ad account and the Facebook Page your ads run from.
              </p>
              {choicesError ? (
                <p className="rounded-md bg-danger-bg p-3 text-sm text-danger">{choicesError}</p>
              ) : null}
              {choices ? (
                <ChooseAdAccountForm
                  action={chooseAdAccountAction.bind(null, slug)}
                  adAccounts={choices.adAccounts}
                  pages={choices.pages}
                />
              ) : null}
              {!canConnect ? (
                <p className="text-sm text-fg-muted">An owner or admin finishes this step.</p>
              ) : null}
            </div>
          ) : canConnect ? (
            <div className="mt-3 space-y-5 text-sm">
              <p className="text-fg-muted">
                Log in with a Facebook account that can advertise for your brand. Nudgely asks for
                permission to create and read ads (ads_management, ads_read) and to use your Page
                for ads.
              </p>
              {login ? (
                <AdsLoginButton config={login} complete={completeAdsLoginAction.bind(null, slug)} />
              ) : null}
              {numbers.length ? (
                <div className="space-y-2">
                  <p className="font-medium">Or use your WhatsApp number’s Meta connection</p>
                  <p className="text-fg-muted">
                    Works only if the Facebook login that connected the number also allowed ads.
                  </p>
                  <UseWhatsAppConnectionForm
                    action={connectAdsWithWhatsAppAction.bind(null, slug)}
                    numbers={numbers.map((n) => ({
                      id: n.id,
                      name: `${n.displayName}${n.phone ? ` (${n.phone})` : ''}`,
                    }))}
                  />
                </div>
              ) : null}
              {sandbox ? (
                <div className="space-y-2">
                  <p className="font-medium">Try it with a test ad account</p>
                  <p className="text-fg-muted">
                    Nothing goes to Meta and nothing is spent. Results are made up so you can see
                    the report.
                  </p>
                  <ActionButton
                    action={connectAdsSandboxAction.bind(null, slug)}
                    label="Connect a test ad account"
                  />
                </div>
              ) : null}
              {!login && !numbers.length && !sandbox ? (
                <p className="text-fg-muted">Meta ads are not set up on this server yet.</p>
              ) : null}
            </div>
          ) : (
            <p className="mt-2 text-sm text-fg-muted">
              No ad account is connected. An owner or admin can connect one.
            </p>
          )}
        </section>

        <section
          aria-labelledby="cap-title"
          className="rounded-lg border border-border bg-surface p-5"
        >
          <h2 id="cap-title" className="font-semibold">
            Daily cap
          </h2>
          <p className="mb-3 text-sm text-fg-muted">
            All your running promotions together cannot have a daily budget above this. Running now:
            ₹{setup.runningDailyInr.toLocaleString('en-IN')} a day. Changing it does not change ads
            already on Meta.
          </p>
          <AdsCapForm
            action={saveAdsCapAction.bind(null, slug)}
            cap={setup.capInr}
            canEdit={canCap}
          />
        </section>
      </main>
    </>
  );
}
