import Link from 'next/link';
import {
  ArrowDownLeft,
  ArrowUpRight,
  CircleAlert,
  CircleCheck,
  CircleX,
  Flag,
  PhoneCall,
  Play,
  ShoppingBag,
  StickyNote,
  type LucideIcon,
} from 'lucide-react';
import type { TimelineItem } from '@nudgely/db';

const timeFmt = new Intl.DateTimeFormat('en-IN', {
  dateStyle: 'medium',
  timeStyle: 'short',
  timeZone: 'Asia/Kolkata',
});
const shortTime = new Intl.DateTimeFormat('en-IN', {
  timeStyle: 'short',
  timeZone: 'Asia/Kolkata',
});
const dayFmt = new Intl.DateTimeFormat('en-IN', {
  weekday: 'short',
  day: 'numeric',
  month: 'short',
  year: 'numeric',
  timeZone: 'Asia/Kolkata',
});

const STATUS: Record<string, string> = {
  queued: 'Waiting to send',
  sending: 'Sending',
  sent: 'Sent',
  delivered: 'Delivered',
  read: 'Read',
  failed: 'Not delivered',
  cancelled: 'Cancelled',
  suppressed: 'Not sent',
};
const INTENT: Record<string, string> = {
  stop: 'Opted out by keyword',
  start: 'Subscribed again by keyword',
  button_reply: 'Tapped a button',
  quick_reply: 'Tapped a button',
  free_text: 'Sent a message',
  other: 'Sent a message',
};
const CHOICE: Record<string, string> = {
  confirm: 'confirmed',
  cancel: 'asked to cancel',
  change_address: 'asked to change the address',
};

function Row({
  icon: Icon,
  tone,
  title,
  at,
  children,
}: {
  icon: LucideIcon;
  tone: string;
  title: React.ReactNode;
  at: Date;
  children?: React.ReactNode;
}) {
  return (
    <li className="flex gap-3 py-3">
      <span className={`mt-0.5 grid size-7 shrink-0 place-items-center rounded-full ${tone}`}>
        <Icon aria-hidden className="size-4" />
      </span>
      <div className="min-w-0 flex-1 text-sm">
        <p className="flex flex-wrap items-baseline gap-x-2">
          <span className="font-medium">{title}</span>
          <time dateTime={at.toISOString()} className="text-xs text-fg-muted">
            {shortTime.format(at)}
          </time>
        </p>
        {children}
      </div>
    </li>
  );
}

function Bubble({ text, mine }: { text: string; mine: boolean }) {
  return (
    <p
      className={`mt-1 max-w-xl whitespace-pre-wrap rounded-lg px-3 py-2 ${mine ? 'bg-surface-2' : 'border border-border bg-bg'}`}
    >
      {text}
    </p>
  );
}

function Item({ item, slug }: { item: TimelineItem; slug: string }) {
  switch (item.kind) {
    case 'sent': {
      const what = item.template ? (
        <>
          Sent <code className="text-xs">{item.template}</code>
        </>
      ) : item.source.type === 'ai' ? (
        `${item.source.name} (AI) replied${item.source.handoff ? ' and handed the chat to your team' : ''}`
      ) : item.source.type === 'agent' ? (
        'Your team replied'
      ) : item.source.type === 'app' ? (
        item.source.name === 'imported' ? (
          'Replied in the WhatsApp Business app (imported)'
        ) : (
          'Replied from the WhatsApp Business app'
        )
      ) : item.source.type === 'auto_reply' ? (
        'Sent a confirmation reply'
      ) : (
        'Sent a reply'
      );
      const from =
        item.source.type === 'campaign' && item.source.id ? (
          <>
            {' '}
            · campaign{' '}
            <Link
              href={`/w/${slug}/campaigns/${item.source.id}`}
              className="text-primary hover:underline"
            >
              {item.source.name}
            </Link>
          </>
        ) : item.source.type === 'journey' && item.source.id ? (
          <>
            {' '}
            · journey{' '}
            <Link
              href={`/w/${slug}/journeys/${item.source.id}`}
              className="text-primary hover:underline"
            >
              {item.source.name}
            </Link>
          </>
        ) : null;
      const steps = [
        STATUS[item.status] ?? item.status,
        item.deliveredAt && item.status === 'read'
          ? `delivered ${shortTime.format(item.deliveredAt)}`
          : null,
        item.readAt ? `read ${shortTime.format(item.readAt)}` : null,
        item.clickedAt ? `link opened ${timeFmt.format(item.clickedAt)}` : null,
      ].filter(Boolean);
      return (
        <Row
          icon={item.problem ? CircleAlert : ArrowUpRight}
          tone={item.problem ? 'bg-danger-bg text-danger' : 'bg-info-bg text-info'}
          title={what}
          at={item.at}
        >
          <p className="text-fg-muted">
            {item.channel === 'whatsapp' ? 'WhatsApp' : item.channel}
            {from}
          </p>
          {item.text ? <Bubble text={item.text} mine /> : null}
          {item.buttons.length ? (
            <p className="mt-1 flex flex-wrap gap-1">
              {item.buttons.map((b) => (
                <span key={b} className="rounded-full border border-border px-2 py-0.5 text-xs">
                  {b}
                </span>
              ))}
            </p>
          ) : null}
          <p className={`mt-1 text-xs ${item.problem ? 'text-danger' : 'text-fg-muted'}`}>
            {item.problem ?? steps.join(' · ')}
          </p>
        </Row>
      );
    }
    case 'received':
      return (
        <Row
          icon={ArrowDownLeft}
          tone="bg-success-bg text-success"
          title={INTENT[item.intent] ?? 'Sent a message'}
          at={item.at}
        >
          {item.button ? (
            <p className="mt-1">
              <span className="rounded-full border border-border px-2 py-0.5 text-xs">
                {item.button}
              </span>
            </p>
          ) : item.cart ? (
            <p className="mt-1 text-sm">
              🛒 Cart: {item.cart.count} {item.cart.count === 1 ? 'item' : 'items'}
              {item.cart.total ? `, ${item.cart.total}` : ''} ·{' '}
              {item.cart.items.map((i) => `${i.quantity} × ${i.name ?? i.retailerId}`).join(', ')}
            </p>
          ) : item.text ? (
            <Bubble text={item.text} mine={false} />
          ) : item.hidden ? (
            <p className="text-xs text-fg-subtle">Message text is hidden for your role.</p>
          ) : null}
          {item.journey ? (
            <p className="mt-1 text-xs text-fg-muted">
              Answer to {item.journey.name}
              {CHOICE[item.journey.choice] ? `: ${CHOICE[item.journey.choice]}` : ''}
            </p>
          ) : null}
        </Row>
      );
    case 'journey_started':
      return (
        <Row
          icon={Play}
          tone="bg-surface-2 text-fg-muted"
          title={
            <>
              Started{' '}
              <Link
                href={`/w/${slug}/journeys/${item.journeyId}`}
                className="text-primary hover:underline"
              >
                {item.journey}
              </Link>
            </>
          }
          at={item.at}
        />
      );
    case 'journey_ended':
      return (
        <Row
          icon={Flag}
          tone="bg-surface-2 text-fg-muted"
          title={
            <>
              Left{' '}
              <Link
                href={`/w/${slug}/journeys/${item.journeyId}`}
                className="text-primary hover:underline"
              >
                {item.journey}
              </Link>
            </>
          }
          at={item.at}
        >
          <p className="text-fg-muted">{item.reason}</p>
        </Row>
      );
    case 'cod_decision':
      return (
        <Row
          icon={item.decision === 'confirmed' ? CircleCheck : CircleX}
          tone={
            item.decision === 'confirmed'
              ? 'bg-success-bg text-success'
              : 'bg-danger-bg text-danger'
          }
          title={`Your team ${item.decision === 'confirmed' ? 'confirmed' : 'cancelled'} order ${item.number ?? ''}`.trim()}
          at={item.at}
        >
          <p className="text-fg-muted">
            <Link href={`/w/${slug}/cod`} className="text-primary hover:underline">
              COD orders
            </Link>
          </p>
        </Row>
      );
    case 'voice_call':
      return (
        <Row
          icon={PhoneCall}
          tone="bg-info-bg text-info"
          title={`AI voice agent ${item.direction === 'inbound' ? 'answered a call' : 'called'}`}
          at={item.at}
        >
          <p className="text-fg-muted">{item.summary}</p>
          <p className="text-fg-muted">
            <Link href={`/w/${slug}/calls`} className="text-primary hover:underline">
              Calls
            </Link>
          </p>
        </Row>
      );
    case 'note':
      return (
        <Row
          icon={StickyNote}
          tone="bg-warning-bg text-warning"
          title={`Internal note by ${item.author}`}
          at={item.at}
        >
          <p className="whitespace-pre-wrap text-fg-muted">{item.body}</p>
        </Row>
      );
    case 'order':
      return (
        <Row
          icon={ShoppingBag}
          tone="bg-warning-bg text-warning"
          title={`Placed order ${item.number ?? ''}`.trim()}
          at={item.at}
        >
          <p className="text-fg-muted">
            {new Intl.NumberFormat('en-IN', { style: 'currency', currency: item.currency }).format(
              Number(item.total),
            )}
            {item.payment === 'cod'
              ? ' · Cash on delivery'
              : item.payment === 'prepaid'
                ? ' · Paid online'
                : ''}
            {item.test ? ' · Test order' : ''}
            {item.cancelled ? ' · Cancelled' : ''}
          </p>
        </Row>
      );
  }
}

/** Activity grouped by day (IST), newest first. */
export function ContactTimeline({
  items,
  slug,
  olderHref,
  newestHref,
}: {
  items: TimelineItem[];
  slug: string;
  olderHref: string | null;
  newestHref: string | null;
}) {
  const days: Array<{ day: string; items: TimelineItem[] }> = [];
  for (const it of items) {
    const day = dayFmt.format(it.at);
    if (days.at(-1)?.day !== day) days.push({ day, items: [] });
    days.at(-1)!.items.push(it);
  }
  return (
    <div>
      {days.length === 0 ? (
        <p className="mt-2 text-sm text-fg-muted">No messages, replies or journeys yet.</p>
      ) : (
        days.map((d) => (
          <div key={d.day} className="mt-3">
            <h3 className="text-xs font-semibold uppercase tracking-wide text-fg-muted">{d.day}</h3>
            <ol className="divide-y divide-border">
              {d.items.map((it) => (
                <Item key={`${it.kind}:${it.id}`} item={it} slug={slug} />
              ))}
            </ol>
          </div>
        ))
      )}
      {olderHref || newestHref ? (
        <p className="mt-3 flex gap-4 text-sm">
          {newestHref ? (
            <Link href={newestHref} className="text-primary hover:underline">
              Back to newest
            </Link>
          ) : null}
          {olderHref ? (
            <Link href={olderHref} className="text-primary hover:underline">
              Older activity
            </Link>
          ) : null}
        </p>
      ) : null}
    </div>
  );
}
