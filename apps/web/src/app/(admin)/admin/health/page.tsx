import type { Metadata } from 'next';
import Link from 'next/link';
import { platformHealth } from '@nudgely/db';
import { AutoRefresh } from '@/components/auto-refresh';
import { Card, PageHead, Stat, fmtTime } from '@/components/admin-ui';
import { appPool } from '@/lib/db';
import { requireStaff } from '@/lib/staff';

export const metadata: Metadata = { title: 'System health' };

export default async function HealthPage() {
  const { user } = await requireStaff(['owner', 'developer']);
  const h = await platformHealth(appPool(), user.id);
  const total = h.messages_sent_24h + h.messages_failed_24h;
  const failRate = total ? Math.round((h.messages_failed_24h / total) * 1000) / 10 : 0;
  return (
    <>
      <PageHead
        title="System health"
        subtitle={`All brands, last 24 hours · database ${h.db_size}`}
      >
        <AutoRefresh seconds={60} />
      </PageHead>
      <div className="space-y-6 p-4 lg:p-8">
        <div className="grid grid-cols-2 gap-3 md:grid-cols-4" data-testid="health-stats">
          <Stat label="Messages sent" value={h.messages_sent_24h} />
          <Stat
            label="Failed"
            value={h.messages_failed_24h}
            note={`${failRate}% of attempts`}
            tone={failRate > 5 ? 'bad' : failRate > 1 ? 'warn' : undefined}
          />
          <Stat label="Waiting to send" value={h.messages_queued} />
          <Stat
            label="Unmatched webhooks"
            value={h.unrouted_24h}
            tone={h.unrouted_24h ? 'warn' : undefined}
            note="Events no brand claimed"
          />
          <Stat
            label="Brand webhooks failing"
            value={h.webhooks_failing}
            tone={h.webhooks_failing ? 'warn' : undefined}
          />
          <Stat
            label="WhatsApp numbers in error"
            value={h.channels_broken.length}
            tone={h.channels_broken.length ? 'bad' : undefined}
          />
          <Stat
            label="Stores in error"
            value={h.stores_broken.length}
            tone={h.stores_broken.length ? 'bad' : undefined}
          />
          <Stat
            label="AI replies failed"
            value={h.ai_failed_24h}
            note={`${h.gateways_broken} payment gateway keys broken`}
          />
        </div>
        <div className="grid gap-6 lg:grid-cols-2">
          <Card title="Scheduled jobs (last run)">
            {h.schedules.length ? (
              <table className="w-full text-sm">
                <tbody className="divide-y divide-border">
                  {h.schedules.map((s) => (
                    <tr key={s.task}>
                      <td className="py-1.5 font-mono text-xs">{s.task}</td>
                      <td className="py-1.5 text-right text-fg-muted">{fmtTime(s.last)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : (
              <p className="text-sm text-danger">
                No scheduled job ran in two days. Is the worker running?
              </p>
            )}
          </Card>
          <Card title="Top send errors">
            {h.top_errors.length ? (
              <ul className="space-y-1 text-sm">
                {h.top_errors.map((e) => (
                  <li key={e.code} className="flex justify-between">
                    <span className="font-mono text-xs">{e.code}</span>
                    <span className="tabular-nums">{e.n}</span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-sm text-fg-muted">No failed messages.</p>
            )}
          </Card>
          <Card title="Broken connections">
            <ul className="space-y-1 text-sm">
              {h.channels_broken.map((c, i) => (
                <li key={`c${i}`}>
                  <Link
                    href={`/admin/brands/${c.workspace_id}`}
                    className="text-primary hover:underline"
                  >
                    {c.brand}
                  </Link>{' '}
                  · WhatsApp {c.phone ?? ''} {c.status}
                </li>
              ))}
              {h.stores_broken.map((s, i) => (
                <li key={`s${i}`}>
                  <Link
                    href={`/admin/brands/${s.workspace_id}`}
                    className="text-primary hover:underline"
                  >
                    {s.brand}
                  </Link>{' '}
                  · store {s.domain ?? ''} error
                </li>
              ))}
              {h.channels_broken.length + h.stores_broken.length === 0 ? (
                <li className="text-fg-muted">None.</li>
              ) : null}
            </ul>
          </Card>
          <Card title="Unmatched incoming events">
            {h.unrouted_recent.length ? (
              <ul className="space-y-1 text-sm">
                {h.unrouted_recent.map((u, i) => (
                  <li key={i}>
                    <span className="text-fg-muted">{fmtTime(u.at)}</span> · {u.provider}{' '}
                    {u.topic ?? ''} · {u.reason}
                    {u.signature_valid ? '' : ' · bad signature'}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-sm text-fg-muted">None.</p>
            )}
          </Card>
        </div>
      </div>
    </>
  );
}
