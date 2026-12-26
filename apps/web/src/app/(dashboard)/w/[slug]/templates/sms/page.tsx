import type { Metadata } from 'next';
import Link from 'next/link';
import { BadgeCheck, CircleDashed, MessageSquareText, Sparkles } from 'lucide-react';
import { can } from '@nudgely/core';
import { listRcsAgents, listSmsSenders, listSmsTemplates } from '@nudgely/db';
import { removeRcsCardAction, saveRcsCardAction, testRcsCardAction } from '@/app/rcs-actions';
import {
  archiveSmsTemplateAction,
  saveSmsTemplateAction,
  testSmsTemplateAction,
} from '@/app/sms-actions';
import { ActionButton } from '@/components/forms';
import { RcsCardForm, RcsTestForm } from '@/components/rcs-forms';
import { SmsTemplateForm, SmsTestForm } from '@/components/sms-forms';
import { TemplateTabs } from '@/components/template-tabs';
import { TopBar } from '@/components/top-bar';
import { appPool } from '@/lib/db';
import { requireMembership } from '@/lib/session';

export const metadata: Metadata = { title: 'SMS templates' };

export default async function SmsTemplatesPage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<{ open?: string; new?: string }>;
}) {
  const { slug } = await params;
  const sp = await searchParams;
  const { user, membership } = await requireMembership(slug);
  const actor = { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
  const canWrite = can(membership.role, 'templates.write');
  const channels = can(membership.role, 'channels.read');
  const [templates, senders, agents] = await Promise.all([
    listSmsTemplates(appPool(), actor),
    channels ? listSmsSenders(appPool(), actor) : Promise.resolve([]),
    channels ? listRcsAgents(appPool(), actor) : Promise.resolve([]),
  ]);
  const hasSender = senders.some((s) => s.status === 'active');
  const agent =
    agents.find((a) => a.status === 'active' && a.provider !== 'rcs_sandbox') ??
    agents.find((a) => a.status === 'active');
  const brand = membership.name || 'Your brand';

  return (
    <>
      <TopBar title="Templates" />
      <main className="max-w-6xl space-y-6 p-4 lg:p-6">
        <TemplateTabs slug={slug} current="sms" />
        <p className="max-w-3xl text-sm text-fg-muted">
          Write the SMS, register the text we show you on your DLT portal, then paste the template
          id here. Use SMS as a journey step, or as the backup when a WhatsApp message cannot be
          delivered. Promotions go out only between 10 am and 9 pm.
        </p>
        {!hasSender ? (
          <p className="rounded-md bg-info-bg p-3 text-sm text-info">
            You can write SMS now. To send them,{' '}
            <Link href={`/w/${slug}/settings/channels`} className="font-medium underline">
              connect an SMS provider
            </Link>
            .
          </p>
        ) : null}

        {templates.length ? (
          <ul className="space-y-3" aria-label="Your SMS">
            {templates.map((t) => (
              <li
                key={t.id}
                className="rounded-lg border border-border bg-surface"
                data-testid="sms-template"
              >
                <details open={sp.open === t.id}>
                  <summary className="flex cursor-pointer flex-wrap items-center gap-3 p-4">
                    <MessageSquareText aria-hidden className="size-4 text-primary" />
                    <span className="font-semibold">{t.name}</span>
                    <span className="text-xs text-fg-muted">
                      {t.purpose === 'marketing' ? 'Promotion' : 'Order update'} ·{' '}
                      {t.stats.sent30d.toLocaleString('en-IN')} sent (30 days)
                      {t.stats.sent30d
                        ? ` · ${Math.round((100 * t.stats.delivered30d) / t.stats.sent30d)}% delivered`
                        : ''}
                    </span>
                    <span className="flex-1" />
                    {t.rcsCard ? (
                      <span
                        className="inline-flex items-center gap-1 rounded-full bg-primary/10 px-2 py-0.5 text-xs font-medium text-primary"
                        data-testid="sms-has-rcs"
                      >
                        <Sparkles aria-hidden className="size-3.5" /> RCS card
                        {t.stats.rcs30d
                          ? ` · ${t.stats.rcs30d.toLocaleString('en-IN')} delivered`
                          : ''}
                      </span>
                    ) : null}
                    {!t.dltTemplateId ? (
                      <span className="inline-flex items-center gap-1 rounded-full bg-warning-bg px-2 py-0.5 text-xs font-medium text-warning">
                        <CircleDashed aria-hidden className="size-3.5" /> Needs DLT id
                      </span>
                    ) : t.verifiedAt ? (
                      <span
                        className="inline-flex items-center gap-1 rounded-full bg-success-bg px-2 py-0.5 text-xs font-medium text-success"
                        data-testid="sms-verified"
                      >
                        <BadgeCheck aria-hidden className="size-3.5" /> Tested
                      </span>
                    ) : (
                      <span className="rounded-full bg-info-bg px-2 py-0.5 text-xs font-medium text-info">
                        {t.lastTestStatus ? `Test: ${t.lastTestStatus}` : 'Send a test'}
                      </span>
                    )}
                  </summary>
                  <div className="space-y-4 border-t border-border p-4">
                    {canWrite ? (
                      <>
                        <SmsTemplateForm
                          action={saveSmsTemplateAction.bind(null, slug, t.id)}
                          initial={{
                            name: t.name,
                            purpose: t.purpose,
                            body: t.body,
                            dltTemplateId: t.dltTemplateId ?? '',
                          }}
                          brand={brand}
                        />
                        {t.dltTemplateId && hasSender ? (
                          <div className="rounded-lg border border-border p-3">
                            <SmsTestForm action={testSmsTemplateAction.bind(null, slug, t.id)} />
                            <p className="mt-2 text-xs text-fg-muted">
                              A test with sample values checks that the header, template id and text
                              match DLT.
                            </p>
                          </div>
                        ) : null}
                        <section
                          aria-label="RCS card"
                          className="rounded-lg border border-border bg-surface-2/50 p-3"
                          data-testid="rcs-card-section"
                        >
                          <div className="mb-2 flex items-center gap-2">
                            <Sparkles aria-hidden className="size-4 text-primary" />
                            <h3 className="flex-1 font-semibold">RCS card (optional)</h3>
                            {t.rcsCard ? (
                              <ActionButton
                                action={removeRcsCardAction.bind(null, slug, t.id)}
                                label="Remove card"
                                tone="danger"
                                confirmText="Remove the RCS card? Everyone gets the plain SMS."
                              />
                            ) : null}
                          </div>
                          <p className="mb-3 text-sm text-fg-muted">
                            Android phones with RCS get a branded card with a picture and buttons
                            instead of this SMS. If the phone has no RCS, or the card is not
                            delivered in time, the SMS above goes instead — never both.
                          </p>
                          {agent ? (
                            <>
                              <RcsCardForm
                                action={saveRcsCardAction.bind(null, slug, t.id)}
                                initial={t.rcsCard}
                                waitSeconds={t.rcsWaitSeconds}
                                brand={brand}
                                agentName={
                                  agent.provider === 'rcs_sandbox' ? brand : agent.displayName
                                }
                              />
                              {t.rcsCard ? (
                                <div className="mt-3 border-t border-border pt-3">
                                  <RcsTestForm action={testRcsCardAction.bind(null, slug, t.id)} />
                                </div>
                              ) : null}
                            </>
                          ) : (
                            <p className="rounded-md bg-info-bg p-3 text-sm text-info">
                              To add a card,{' '}
                              <Link
                                href={`/w/${slug}/settings/channels`}
                                className="font-medium underline"
                              >
                                connect an RCS agent
                              </Link>{' '}
                              first.
                            </p>
                          )}
                        </section>
                        <ActionButton
                          action={archiveSmsTemplateAction.bind(null, slug, t.id)}
                          label="Delete"
                          tone="danger"
                          confirmText="Delete this SMS? Journey steps that use it stop sending it."
                        />
                      </>
                    ) : (
                      <p className="whitespace-pre-wrap text-sm">{t.body}</p>
                    )}
                  </div>
                </details>
              </li>
            ))}
          </ul>
        ) : null}

        {canWrite ? (
          <section
            aria-labelledby="new-sms"
            className="rounded-lg border border-dashed border-border p-4"
          >
            <h2 id="new-sms" className="mb-3 text-h3 font-semibold">
              New SMS
            </h2>
            <SmsTemplateForm action={saveSmsTemplateAction.bind(null, slug, null)} brand={brand} />
          </section>
        ) : null}
      </main>
    </>
  );
}
