import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { CheckCircle2, Circle, CircleDot } from 'lucide-react';
import { SETUP_STEP_SHORT, SETUP_STEPS, type SetupStepKey } from '@nudgely/core';
import {
  brandDetail,
  brandSetupProgress,
  currentViewAs,
  listStaff,
  viewAsBrandHistory,
  type BrandSetup,
} from '@nudgely/db';
import {
  assignBrandAction,
  leaveBrandAction,
  openBrandAction,
  openBrandSetupAction,
  setSuspendedAction,
  startViewAsAction,
  unassignBrandAction,
} from '@/app/staff-actions';
import { ViewAsCard } from './view-as-card';
import { BrandStatus, Card, PageHead, Stat, fmtDate, fmtTime, inr } from '@/components/admin-ui';
import { ActionButton } from '@/components/forms';
import { AssignForm, ReasonForm } from '@/components/staff-forms';
import type { FormState } from '@/app/actions';
import { appPool } from '@/lib/db';
import { can, requireStaff } from '@/lib/staff';

export const metadata: Metadata = { title: 'Brand' };

const ACTION_LABEL: Record<string, string> = {
  'brand.open': 'Opened the dashboard',
  'brand.leave': 'Left the dashboard',
  'brand.suspend': 'Suspended',
  'brand.reactivate': 'Reactivated',
  'brand.assign': 'Sales person assigned',
  'brand.unassign': 'Sales person removed',
  'brand.view_as_start': 'Started viewing as the brand',
  'brand.view_as_end': 'Stopped viewing as the brand',
  'brand.view_as_page': 'Viewed a page as the brand',
  'brand.view_as_action': 'Used an action as the brand',
  'brand.view_as_write': 'Changed data as the brand',
};

export default async function BrandPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ viewAs?: string }>;
}) {
  const { id } = await params;
  const { viewAs: viewAsParam } = await searchParams;
  const { user, staff } = await requireStaff();
  const [b, setup, viewAsHistory, myViewAs] = await Promise.all([
    brandDetail(appPool(), user.id, id),
    brandSetupProgress(appPool(), user.id, id),
    viewAsBrandHistory(appPool(), user.id, id),
    currentViewAs(appPool(), user.id),
  ]);
  if (!b || !setup) notFound();
  const sales = can.assign(staff.level)
    ? (await listStaff(appPool(), user.id)).filter(
        (s) => s.level === 'sales' && !b.assigned.some((a) => a.id === s.id),
      )
    : [];
  const readRate = b.counts.sent_30d
    ? Math.round((b.counts.read_30d / b.counts.sent_30d) * 100)
    : null;

  return (
    <>
      <PageHead
        title={b.name}
        subtitle={`/${b.slug} · joined ${fmtDate(b.created_at)}${b.legal_name ? ` · ${b.legal_name}` : ''}`}
      >
        <div className="flex items-center gap-3">
          <BrandStatus status={b.status} />
          {b.joined ? (
            <Link
              href={`/w/${b.slug}`}
              className="inline-flex min-h-11 items-center rounded-md bg-primary px-4 font-medium text-primary-fg hover:bg-primary-hover"
            >
              Open dashboard →
            </Link>
          ) : null}
        </div>
      </PageHead>
      <div className="space-y-6 p-4 lg:p-8">
        <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
          <Stat label="Contacts" value={b.counts.contacts} />
          <Stat
            label="Orders, 30 days"
            value={b.counts.orders_30d}
            note={`${inr(b.counts.revenue_30d)} revenue`}
          />
          <Stat
            label="Messages sent, 30 days"
            value={b.counts.sent_30d}
            note={
              readRate !== null ? `${readRate}% read · ${b.counts.failed_30d} failed` : undefined
            }
          />
          <Stat
            label="Journeys on"
            value={b.counts.journeys_on}
            note={`${b.counts.campaigns_30d} campaigns in 30 days`}
          />
        </div>

        <SetupCard
          setup={setup}
          slug={b.slug}
          joined={b.joined}
          canOpen={can.openBrand(staff.level)}
          open={openBrandSetupAction.bind(null, b.id)}
        />

        <div className="grid gap-6 lg:grid-cols-2">
          <Card title="Plan">
            {b.plan ? (
              <p>
                <span className="font-medium">{b.plan.name}</span> · {b.plan.status}
                {b.plan.price_inr ? ` · ${inr(b.plan.price_inr)}/month` : ''}
              </p>
            ) : (
              <p className="text-fg-muted">No plan.</p>
            )}
            {b.status === 'trialing' ? (
              <p className="mt-1 text-sm text-fg-muted">Trial ends {fmtDate(b.trial_ends_at)}</p>
            ) : null}
            {b.gstin ? <p className="mt-1 text-sm text-fg-muted">GSTIN {b.gstin}</p> : null}
          </Card>
          <Card title="Connections">
            <ul className="space-y-1.5 text-sm">
              {b.channels.map((c, i) => (
                <li key={i}>
                  WhatsApp {c.phone ?? c.name} · {c.provider === 'sandbox' ? 'sandbox' : c.status}
                  {c.quality ? ` · quality ${c.quality}` : ''}
                </li>
              ))}
              {b.channels.length === 0 ? (
                <li className="text-fg-muted">No WhatsApp number yet</li>
              ) : null}
              {b.stores.map((s, i) => (
                <li key={`s${i}`}>
                  Store {s.domain ?? '—'} · {s.status}
                  {s.synced ? ` · synced ${fmtTime(s.synced)}` : ''}
                </li>
              ))}
              {b.stores.length === 0 ? <li className="text-fg-muted">No store connected</li> : null}
              <li>
                {b.gateway
                  ? `Payment gateway · ${b.gateway.mode} mode · ${b.gateway.status}`
                  : 'No payment gateway'}
              </li>
            </ul>
          </Card>
        </div>

        <div className="grid gap-6 lg:grid-cols-2">
          <Card title="Brand team">
            <ul className="divide-y divide-border text-sm">
              {b.members.map((m) => (
                <li key={m.email} className="flex items-center justify-between gap-2 py-2">
                  <span className="min-w-0">
                    <span className="block truncate font-medium">{m.name ?? m.email}</span>
                    <span className="block truncate text-xs text-fg-subtle">
                      {m.email}
                      {m.verified ? '' : ' · email not verified'}
                    </span>
                  </span>
                  <span className="shrink-0 text-xs capitalize text-fg-muted">
                    {m.platform_staff ? 'Nudgely team' : m.role}
                  </span>
                </li>
              ))}
            </ul>
          </Card>
          <Card title="Sales person">
            {b.assigned.length ? (
              <ul className="mb-3 space-y-1 text-sm">
                {b.assigned.map((a) => (
                  <li key={a.id} className="flex items-center justify-between">
                    <span>{a.name ?? a.email}</span>
                    {can.assign(staff.level) ? (
                      <ActionButton
                        action={unassignBrandAction.bind(null, b.id, a.id)}
                        label="Remove"
                        tone="danger"
                      />
                    ) : null}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="mb-3 text-sm text-fg-muted">Nobody assigned.</p>
            )}
            {can.assign(staff.level) ? (
              <AssignForm
                action={assignBrandAction.bind(null, b.id)}
                options={sales.map((s) => ({
                  id: s.id,
                  label: s.name ? `${s.name} (${s.email})` : s.email,
                }))}
              />
            ) : null}
          </Card>
        </div>

        <ViewAsCard
          workspaceId={b.id}
          joined={b.joined}
          level={staff.level}
          allowChanges={viewAsHistory.allowChanges}
          allowInbox={viewAsHistory.allowInbox}
          inboxShowContacts={viewAsHistory.inboxShowContacts}
          sessions={viewAsHistory.sessions}
          mine={myViewAs}
          ended={viewAsParam === 'ended'}
          start={startViewAsAction.bind(null, b.id)}
        />

        {can.openBrand(staff.level) ? (
          <Card title={b.joined ? 'You are in this brand' : 'Open this brand’s dashboard'}>
            {b.joined ? (
              <div className="flex flex-wrap items-center gap-3 text-sm">
                <p className="text-fg-muted">You appear on their Team page as “Nudgely team”.</p>
                <ActionButton
                  action={leaveBrandAction.bind(null, b.id)}
                  label="Leave brand"
                  tone="danger"
                />
              </div>
            ) : (
              <ReasonForm
                action={openBrandAction.bind(null, b.id)}
                label="Open dashboard"
                placeholder="e.g. Helping set up the COD confirmation journey"
                hint="You join as an admin marked “Nudgely team”. The brand sees this in its audit log, with your reason."
                testId="open-brand"
              />
            )}
          </Card>
        ) : null}

        {can.suspend(staff.level) ? (
          <Card title={b.status === 'suspended' ? 'Reactivate' : 'Suspend'}>
            {b.status === 'suspended' ? (
              <ReasonForm
                action={setSuspendedAction.bind(null, b.id, false)}
                label="Reactivate brand"
                placeholder="e.g. Issue resolved with the brand"
                hint="Sending starts again. Paused campaigns stay paused until the brand resumes them."
                done="Reactivated."
                testId="reactivate"
              />
            ) : (
              <ReasonForm
                action={setSuspendedAction.bind(null, b.id, true)}
                label="Suspend brand"
                placeholder="e.g. Repeated spam complaints from Meta"
                hint="Every message stops at once; running campaigns pause. The brand can still sign in and sees a notice."
                tone="danger"
                done="Suspended."
                testId="suspend"
              />
            )}
          </Card>
        ) : null}

        <Card title="Console history">
          {b.history.length ? (
            <ul className="space-y-1.5 text-sm">
              {b.history.map((h, i) => (
                <li key={i}>
                  <span className="text-fg-muted">{fmtTime(h.at)}</span> ·{' '}
                  {ACTION_LABEL[h.action] ?? h.action} by {h.by ?? '—'}
                  {h.reason && h.reason !== h.action ? (
                    <span className="text-fg-muted"> — {h.reason}</span>
                  ) : null}
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-sm text-fg-muted">Nothing yet.</p>
          )}
        </Card>
      </div>
    </>
  );
}

function stepNote(k: SetupStepKey, s: BrandSetup): string | null {
  if (k === 'store' && s.test_store) return 'Test store: orders are made up.';
  if (k === 'whatsapp' && s.test_number) return 'Test number: nothing reaches customers yet.';
  if (k === 'approval' && s.waiting_meta)
    return 'Templates sent to Meta; the journey switches on when they are approved.';
  if (k === 'live' && s.first_delivered_at)
    return `First delivered ${fmtTime(s.first_delivered_at)}.`;
  return null;
}

function SetupCard({
  setup,
  slug,
  joined,
  canOpen,
  open,
}: {
  setup: BrandSetup;
  slug: string;
  joined: boolean;
  canOpen: boolean;
  open: (prev: FormState, form: FormData) => Promise<FormState>;
}) {
  const { stuck, age_days: days } = setup;
  return (
    <Card title="Guided setup">
      <div className="grid gap-6 md:grid-cols-[1fr_20rem]" data-testid="brand-setup">
        <div>
          <p className="mb-3 text-sm">
            <span className="font-semibold">{setup.done} of 6 steps done</span>
            {setup.complete ? (
              <span className="text-success"> · the brand is live</span>
            ) : (
              <span className={stuck ? 'text-warning' : 'text-fg-muted'}>
                {' '}
                · next: {SETUP_STEP_SHORT[setup.next]}
                {stuck ? ` · signed up ${days} days ago` : ''}
              </span>
            )}
          </p>
          <ol className="space-y-2">
            {SETUP_STEPS.map((k, i) => {
              const st = setup.states[k];
              const note = stepNote(k, setup);
              return (
                <li key={k} className="flex gap-2.5 text-sm" data-step={k} data-state={st}>
                  {st === 'done' ? (
                    <CheckCircle2
                      className="mt-0.5 size-4 shrink-0 text-success"
                      aria-hidden="true"
                    />
                  ) : st === 'current' ? (
                    <CircleDot className="mt-0.5 size-4 shrink-0 text-primary" aria-hidden="true" />
                  ) : (
                    <Circle className="mt-0.5 size-4 shrink-0 text-fg-subtle" aria-hidden="true" />
                  )}
                  <span>
                    <span className={st === 'todo' ? 'text-fg-muted' : 'font-medium'}>
                      {i + 1}. {SETUP_STEP_SHORT[k]}
                    </span>
                    <span className="sr-only">
                      {st === 'done' ? ' (done)' : st === 'current' ? ' (next)' : ' (not yet)'}
                    </span>
                    {note ? <span className="block text-xs text-fg-muted">{note}</span> : null}
                  </span>
                </li>
              );
            })}
          </ol>
        </div>
        <div className="space-y-2 text-sm">
          {canOpen ? (
            joined ? (
              <>
                <Link
                  href={`/w/${slug}/setup`}
                  className="inline-flex min-h-11 items-center rounded-md bg-primary px-4 font-medium text-primary-fg hover:bg-primary-hover"
                >
                  Open setup wizard →
                </Link>
                <p className="text-fg-muted">
                  You are in this brand, so you can finish steps with them.
                </p>
              </>
            ) : (
              <>
                <p className="text-fg-muted">
                  Help from inside the brand: you land on its setup wizard on the step it is on.
                </p>
                <ReasonForm
                  action={open}
                  label="Open setup wizard"
                  placeholder="e.g. On a call with the owner to connect WhatsApp"
                  hint="You join as an admin marked “Nudgely team”. The brand sees this in its audit log, with your reason."
                  testId="open-setup"
                />
              </>
            )
          ) : (
            <p className="text-fg-muted">
              Read only. A developer or the brand’s sales person can open the wizard.
            </p>
          )}
        </div>
      </div>
    </Card>
  );
}
