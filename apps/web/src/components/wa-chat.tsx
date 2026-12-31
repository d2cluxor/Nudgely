import {
  Bot,
  CircleAlert,
  Download,
  Loader2,
  Mic,
  Clock3,
  Copy,
  ExternalLink,
  FileText,
  Flag,
  ImageIcon,
  Lock,
  Megaphone,
  MousePointerClick,
  Phone,
  Play,
  Reply,
  ShoppingBag,
  Smartphone,
  Sparkles,
  StickyNote,
  UserRound,
  Zap,
  type LucideIcon,
  ShoppingCart,
  ClipboardList,
} from 'lucide-react';
import {
  fillVariables,
  formatWhatsApp,
  type TemplateDraft,
  type TextToken,
} from '@nudgely/core/templates';
import { formatBytes, mediaLabel } from '@nudgely/core';
import type { MediaRef, TimelineItem } from '@nudgely/db';

/**
 * Chat building blocks with the familiar WhatsApp look: wallpaper, bubbles with tails, delivery
 * ticks, day chips and system notes. Used by the inbox, the contact page and template previews.
 * Colours come from the --wa-* tokens in globals.css (light and dark).
 */
const IST = 'Asia/Kolkata';
const timeFmt = new Intl.DateTimeFormat('en-IN', {
  hour: 'numeric',
  minute: '2-digit',
  hour12: true,
  timeZone: IST,
});
const dayKeyFmt = new Intl.DateTimeFormat('en-CA', { timeZone: IST });
const dayFmt = new Intl.DateTimeFormat('en-IN', {
  day: 'numeric',
  month: 'long',
  year: 'numeric',
  timeZone: IST,
});
const weekdayFmt = new Intl.DateTimeFormat('en-IN', { weekday: 'long', timeZone: IST });

export const chatTime = (d: Date) => timeFmt.format(d).toLowerCase();

/** "Today", "Yesterday", a weekday within a week, else the date (as WhatsApp labels days). */
export function dayLabel(d: Date, now = new Date()): string {
  const key = dayKeyFmt.format(d);
  if (key === dayKeyFmt.format(now)) return 'Today';
  if (key === dayKeyFmt.format(new Date(now.getTime() - 86_400_000))) return 'Yesterday';
  if (now.getTime() - d.getTime() < 6 * 86_400_000) return weekdayFmt.format(d);
  return dayFmt.format(d);
}

/** List time: clock time today, "Yesterday", weekday, or a short date. */
export function listTime(d: Date, now = new Date()): string {
  const label = dayLabel(d, now);
  if (label === 'Today') return chatTime(d);
  if (label === 'Yesterday') return label;
  if (now.getTime() - d.getTime() < 6 * 86_400_000) return label;
  return new Intl.DateTimeFormat('en-IN', {
    day: '2-digit',
    month: '2-digit',
    year: '2-digit',
    timeZone: IST,
  }).format(d);
}

// ---------------------------------------------------------------------------
// Avatar
// ---------------------------------------------------------------------------
const AVATAR_COLORS = [
  '#0ea5e9',
  '#8b5cf6',
  '#ec4899',
  '#f97316',
  '#14b8a6',
  '#6366f1',
  '#84cc16',
  '#e11d48',
  '#0891b2',
  '#a855f7',
];

export function Avatar({
  name,
  size = 40,
  className = '',
}: {
  name: string | null;
  size?: number;
  className?: string;
}) {
  const label = (name ?? '').trim();
  const initials = label
    ? label
        .split(/\s+/)
        .slice(0, 2)
        .map((w) => w[0]!.toUpperCase())
        .join('')
    : '#';
  let h = 0;
  for (const ch of label) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return (
    <span
      aria-hidden
      className={`grid shrink-0 place-items-center rounded-full font-semibold text-white ${className}`}
      style={{
        width: size,
        height: size,
        fontSize: size * 0.38,
        background: label ? AVATAR_COLORS[h % AVATAR_COLORS.length] : '#94a3b8',
      }}
    >
      {initials}
    </span>
  );
}

// ---------------------------------------------------------------------------
// Text and ticks
// ---------------------------------------------------------------------------
const URL_RE = /(https?:\/\/[^\s]+)/g;

function Token({ t, varBg }: { t: TextToken; varBg?: string }) {
  const style: React.CSSProperties = {
    fontWeight: t.bold ? 600 : undefined,
    fontStyle: t.italic ? 'italic' : undefined,
    textDecoration: t.strike ? 'line-through' : undefined,
    fontFamily: t.mono ? 'ui-monospace, monospace' : undefined,
    background: t.variable ? (varBg ?? '#fef3c7') : undefined,
    borderRadius: t.variable ? 3 : undefined,
  };
  const pieces = t.text.split(URL_RE);
  return (
    <span style={style}>
      {pieces.map((p, i) =>
        /^https?:\/\//.test(p) ? (
          <span key={i} className="break-all text-wa-link underline">
            {p}
          </span>
        ) : (
          p
        ),
      )}
    </span>
  );
}

/** WhatsApp formatting (*bold*, _italic_, ~strike~, ```mono```) with links coloured. */
export function WaText({
  text,
  tokens,
  varBg,
}: {
  text?: string;
  tokens?: TextToken[];
  varBg?: string;
}) {
  const list = tokens ?? formatWhatsApp([{ text: text ?? '', variable: false }]);
  return (
    <span className="whitespace-pre-wrap break-words">
      {list.map((t, i) => (
        <Token key={i} t={t} varBg={varBg} />
      ))}
    </span>
  );
}

function DoubleCheck({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 18 11"
      className={className}
      aria-hidden
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M1 6l3.2 3.2L11 2" />
      <path d="M7.5 8.6l.6.6L15 2" />
    </svg>
  );
}
function SingleCheck({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 12 11"
      className={className}
      aria-hidden
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M1.5 6l3.2 3.2L10.5 2" />
    </svg>
  );
}

const STATUS_LABEL: Record<string, string> = {
  queued: 'Waiting to send',
  sending: 'Sending',
  sent: 'Sent',
  delivered: 'Delivered',
  read: 'Read',
  failed: 'Not delivered',
  cancelled: 'Cancelled',
  suppressed: 'Not sent',
};

/** Clock while waiting, ✓ sent, ✓✓ delivered, blue ✓✓ read, red ! failed. */
export function Ticks({ status }: { status: string }) {
  const label = STATUS_LABEL[status] ?? status;
  if (status === 'queued' || status === 'sending')
    return <Clock3 role="img" aria-label={label} className="size-3.5 text-wa-meta" />;
  if (status === 'sent')
    return (
      <span role="img" aria-label={label}>
        <SingleCheck className="h-[11px] w-3 text-wa-meta" />
      </span>
    );
  if (status === 'delivered')
    return (
      <span role="img" aria-label={label}>
        <DoubleCheck className="h-[11px] w-[18px] text-wa-meta" />
      </span>
    );
  if (status === 'read')
    return (
      <span role="img" aria-label={label}>
        <DoubleCheck className="h-[11px] w-[18px] text-wa-tick-read" />
      </span>
    );
  return <CircleAlert role="img" aria-label={label} className="size-3.5 text-danger" />;
}

// ---------------------------------------------------------------------------
// Bubbles
// ---------------------------------------------------------------------------
function Tail({ side }: { side: 'in' | 'out' }) {
  return (
    <svg
      aria-hidden
      viewBox="0 0 8 13"
      className={`absolute top-0 h-[13px] w-2 ${side === 'out' ? '-right-2 text-wa-out' : '-left-2 text-wa-in'}`}
    >
      <path
        fill="currentColor"
        d={
          side === 'out'
            ? 'M0 0h8L1.5 9.5C1 10.3 0 10 0 9V0z'
            : 'M8 0H0l6.5 9.5c.5.8 1.5.5 1.5-.5V0z'
        }
      />
    </svg>
  );
}

export interface WaButton {
  text: string;
  kind?: 'reply' | 'url' | 'phone' | 'copy' | 'form';
}
const BUTTON_ICON: Record<NonNullable<WaButton['kind']>, LucideIcon> = {
  reply: Reply,
  url: ExternalLink,
  phone: Phone,
  copy: Copy,
  form: ClipboardList,
};

export function WaBubble({
  side,
  time,
  status,
  tail = true,
  label,
  media,
  children,
  buttons = [],
  footer,
  problem,
}: {
  side: 'in' | 'out';
  time?: string;
  status?: string;
  tail?: boolean;
  /** Small line at the top of the bubble (who or what sent it). */
  label?: React.ReactNode;
  media?: React.ReactNode;
  children: React.ReactNode;
  buttons?: WaButton[];
  footer?: React.ReactNode;
  problem?: string | null;
}) {
  const bg = side === 'out' ? 'bg-wa-out' : 'bg-wa-in';
  return (
    <div
      className={`flex ${side === 'out' ? 'justify-end' : 'justify-start'} ${tail ? 'mt-2' : 'mt-0.5'}`}
    >
      <div className="max-w-[85%] sm:max-w-[65%]">
        <div
          className={`relative ${bg} rounded-lg text-wa-text shadow-[0_1px_0.5px_rgb(11_20_26/0.13)] ${tail ? (side === 'out' ? 'rounded-tr-none' : 'rounded-tl-none') : ''} ${buttons.length ? 'rounded-b-none' : ''}`}
        >
          {tail ? <Tail side={side} /> : null}
          {media ? <div className="p-1 pb-0">{media}</div> : null}
          <div className="px-2 pt-1.5 pb-2 text-[0.9375rem] leading-[1.35]">
            {label ? (
              <div className="mb-0.5 flex items-center gap-1 text-xs font-medium text-wa-meta">
                {label}
              </div>
            ) : null}
            {children}
            {footer ? <div className="mt-1 text-[0.8125rem] text-wa-meta">{footer}</div> : null}
            {time ? (
              <>
                {/* Invisible spacer reserves room on the last line, so the time never overflows. */}
                <span
                  aria-hidden
                  className={`inline-block h-3 align-middle ${status && side === 'out' ? 'w-[4.75rem]' : 'w-14'}`}
                />
                <span className="absolute right-2 bottom-1 inline-flex items-center gap-1 text-[0.6875rem] text-wa-meta">
                  {time}
                  {status && side === 'out' ? <Ticks status={status} /> : null}
                </span>
              </>
            ) : null}
          </div>
        </div>
        {buttons.length ? (
          <div
            className={`divide-y divide-black/5 overflow-hidden rounded-b-lg ${bg} shadow-[0_1px_0.5px_rgb(11_20_26/0.13)] dark:divide-white/10`}
          >
            {buttons.map((b, i) => {
              const Icon = BUTTON_ICON[b.kind ?? 'reply'];
              return (
                <div
                  key={i}
                  className="flex min-h-10 items-center justify-center gap-1.5 px-3 text-sm font-medium text-wa-link"
                >
                  <Icon aria-hidden className="size-4" />
                  {b.text}
                </div>
              );
            })}
          </div>
        ) : null}
        {problem ? (
          <p
            className={`mt-1 flex items-center gap-1 text-xs text-danger ${side === 'out' ? 'justify-end' : ''}`}
          >
            <CircleAlert aria-hidden className="size-3.5" />
            {problem}
          </p>
        ) : null}
      </div>
    </div>
  );
}

export function WaDayChip({ children }: { children: React.ReactNode }) {
  return (
    <div className="sticky top-2 z-10 my-3 flex justify-center">
      <span className="rounded-lg bg-wa-chip px-3 py-1 text-xs font-medium text-wa-meta uppercase shadow-[0_1px_0.5px_rgb(11_20_26/0.13)]">
        {children}
      </span>
    </div>
  );
}

export function WaNote({ icon: Icon, children }: { icon?: LucideIcon; children: React.ReactNode }) {
  return (
    <div className="my-2 flex justify-center">
      <span className="inline-flex max-w-[90%] items-center gap-1.5 rounded-lg bg-wa-note px-3 py-1.5 text-center text-xs text-wa-note-fg shadow-[0_1px_0.5px_rgb(11_20_26/0.13)]">
        {Icon ? <Icon aria-hidden className="size-3.5 shrink-0" /> : null}
        <span>{children}</span>
      </span>
    </div>
  );
}

/** Green header bar of a chat: avatar, name, a status line, actions on the right. */
export function WaHeader({
  name,
  sub,
  right,
  avatar,
}: {
  name: string;
  sub?: React.ReactNode;
  right?: React.ReactNode;
  avatar?: React.ReactNode;
}) {
  return (
    <div className="flex min-h-14 flex-wrap items-center gap-x-3 gap-y-2 bg-wa-header px-4 py-2 text-wa-header-fg sm:flex-nowrap">
      {avatar ?? <Avatar name={name} size={40} />}
      <div className="min-w-0 flex-1 basis-32">
        <p className="truncate font-medium">{name}</p>
        {sub ? <p className="truncate text-xs opacity-80">{sub}</p> : null}
      </div>
      {right}
    </div>
  );
}

// ---------------------------------------------------------------------------
// A contact's whole conversation from timeline items
// ---------------------------------------------------------------------------
const CHOICE: Record<string, string> = {
  confirm: 'confirmed',
  cancel: 'asked to cancel',
  change_address: 'asked to change the address',
};

function sourceLabel(m: Extract<TimelineItem, { kind: 'sent' }>): React.ReactNode {
  if (m.source.type === 'campaign')
    return (
      <>
        <Megaphone aria-hidden className="size-3" />
        {m.source.name ?? 'Campaign'}
      </>
    );
  if (m.source.type === 'journey')
    return (
      <>
        <Zap aria-hidden className="size-3" />
        {m.source.name ?? 'Journey'}
      </>
    );
  if (m.source.type === 'ai')
    return (
      <>
        <Sparkles aria-hidden className="size-3" />
        {m.source.name} · AI
      </>
    );
  if (m.source.type === 'agent')
    return (
      <>
        <UserRound aria-hidden className="size-3" />
        Team reply
      </>
    );
  if (m.source.type === 'app')
    return (
      <>
        <Smartphone aria-hidden className="size-3" />
        {m.source.name === 'imported' ? 'Business app · imported' : 'Business app'}
      </>
    );
  if (m.source.type === 'auto_reply')
    return (
      <>
        <Bot aria-hidden className="size-3" />
        {m.template ? 'Automatic reply' : 'Reply'}
      </>
    );
  return null;
}

/** Renders timeline items (any order) as a chat, oldest at the top. */
const MEDIA_NOUN: Record<string, string> = {
  image: 'Photo',
  video: 'Video',
  audio: 'Audio',
  sticker: 'Sticker',
  document: 'Document',
};

/** A photo, video, voice note, sticker or document inside a bubble. `base` is the media route. */
export function WaMedia({ media, base }: { media: MediaRef; base: string }) {
  const noun =
    media.kind === 'audio' && media.voice ? 'Voice message' : (MEDIA_NOUN[media.kind] ?? 'File');
  const href = `${base}/${media.id}`;
  if (media.status !== 'stored') {
    const note =
      media.status === 'pending'
        ? `${noun} loading…`
        : media.status === 'too_large'
          ? `${noun} too big to keep here (over 16 MB). It is still in the chat on the phone.`
          : media.status === 'purged'
            ? `${noun} removed after the storage period`
            : `${noun} could not be downloaded`;
    return (
      <div
        className="flex min-h-14 items-center gap-2 rounded-md bg-black/5 px-3 py-2 text-sm text-wa-meta dark:bg-white/10"
        data-testid="wa-media"
        data-status={media.status}
      >
        {media.status === 'pending' ? (
          <Loader2 aria-hidden className="size-4 shrink-0 animate-spin" />
        ) : (
          <ImageIcon aria-hidden className="size-4 shrink-0" />
        )}
        {note}
      </div>
    );
  }
  if (media.kind === 'image' || media.kind === 'sticker')
    return (
      <a
        href={href}
        target="_blank"
        rel="noopener"
        className="block"
        data-testid="wa-media"
        data-status="stored"
      >
        {/* eslint-disable-next-line @next/next/no-img-element -- private, per-user file route */}
        <img
          src={href}
          alt={media.kind === 'sticker' ? 'Sticker' : 'Photo'}
          loading="lazy"
          className={
            media.kind === 'sticker'
              ? 'size-32 object-contain'
              : 'max-h-80 w-full min-w-48 rounded-md bg-black/5 object-cover'
          }
        />
      </a>
    );
  if (media.kind === 'audio')
    return (
      <div
        className="flex items-center gap-2 px-1 pt-1"
        data-testid="wa-media"
        data-status="stored"
      >
        <span className="grid size-9 shrink-0 place-items-center rounded-full bg-wa-accent text-white">
          <Mic aria-hidden className="size-4" />
        </span>
        <audio controls preload="none" src={href} className="h-9 min-w-52 flex-1">
          <a href={href}>Download the {noun.toLowerCase()}</a>
        </audio>
      </div>
    );
  if (media.kind === 'video')
    return (
      <video
        controls
        preload="metadata"
        src={href}
        className="max-h-80 w-full min-w-48 rounded-md bg-black"
        data-testid="wa-media"
        data-status="stored"
      />
    );
  return (
    <a
      href={href}
      className="flex min-w-56 items-center gap-3 rounded-md bg-black/5 px-3 py-2.5 hover:bg-black/10 dark:bg-white/10"
      data-testid="wa-media"
      data-status="stored"
    >
      <span className="grid size-10 shrink-0 place-items-center rounded-md bg-danger text-white">
        <FileText aria-hidden className="size-5" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm font-medium">{media.filename ?? 'Document'}</span>
        <span className="block text-xs text-wa-meta">
          {[media.mime === 'application/pdf' ? 'PDF' : null, formatBytes(media.sizeBytes)]
            .filter(Boolean)
            .join(' · ')}
        </span>
      </span>
      <Download aria-hidden className="size-4 shrink-0 text-wa-meta" />
      <span className="sr-only">
        Download {mediaLabel(media.kind, { filename: media.filename })}
      </span>
    </a>
  );
}

export function WaConversation({
  items,
  empty,
  mediaBase,
  noteActions,
  sentActions,
  channelLabel = 'WhatsApp',
  translations,
  translationLabel = 'Translated',
}: {
  /** AI copilot (A1): inbound message id -> translation in the agent's language (shown under it). */
  translations?: Record<string, string>;
  translationLabel?: string;
  /** Shown in the banner: "WhatsApp", or "Instagram and WhatsApp". */
  channelLabel?: string;
  items: TimelineItem[];
  empty?: React.ReactNode;
  /** Where files are served from, e.g. /w/acme/media. */
  mediaBase?: string;
  /** Team inbox: controls shown on an internal note (e.g. delete). */
  noteActions?: (note: Extract<TimelineItem, { kind: 'note' }>) => React.ReactNode;
  /** Team inbox: controls under a message we sent (e.g. retry a failed one). */
  sentActions?: (m: Extract<TimelineItem, { kind: 'sent' }>) => React.ReactNode;
}) {
  const sorted = [...items].sort(
    (a, b) => a.at.getTime() - b.at.getTime() || a.id.localeCompare(b.id),
  );
  const out: React.ReactNode[] = [];
  let lastDay = '';
  let lastSide: string | null = null;
  for (const it of sorted) {
    const day = dayKeyFmt.format(it.at);
    if (day !== lastDay) {
      out.push(<WaDayChip key={`d-${day}`}>{dayLabel(it.at)}</WaDayChip>);
      lastDay = day;
      lastSide = null;
    }
    if (it.kind === 'sent') {
      out.push(
        <WaBubble
          key={it.id}
          side="out"
          tail={lastSide !== 'out'}
          time={chatTime(it.at)}
          status={it.status}
          label={sourceLabel(it)}
          media={it.media && mediaBase ? <WaMedia media={it.media} base={mediaBase} /> : undefined}
          buttons={it.buttons.map((t) => ({ text: t }))}
          footer={
            it.clickedAt ? (
              <span className="inline-flex items-center gap-1">
                <MousePointerClick aria-hidden className="size-3" />
                Link opened {chatTime(it.clickedAt)}
              </span>
            ) : undefined
          }
          problem={it.problem}
        >
          {it.text ? (
            <WaText text={it.text} />
          ) : it.media ? null : (
            <span className="italic text-wa-meta">
              {it.template ? `Template “${it.template}”` : 'Message'}
            </span>
          )}
        </WaBubble>,
      );
      lastSide = 'out';
      const actions = sentActions ? sentActions(it) : null;
      if (actions)
        out.push(
          <div key={`a-${it.id}`} className="-mt-0.5 flex justify-end">
            {actions}
          </div>,
        );
      if (it.source.type === 'ai' && it.source.handoff) {
        out.push(
          <WaNote key={`h-${it.id}`} icon={UserRound}>
            {it.source.name} handed this chat to your team
          </WaNote>,
        );
        lastSide = null;
      }
    } else if (it.kind === 'received') {
      if (it.ad) {
        out.push(
          <WaNote key={`ad-${it.id}`} icon={Megaphone}>
            Started from your ad{it.ad.headline ? ` “${it.ad.headline}”` : ''} (ad {it.ad.id})
          </WaNote>,
        );
        lastSide = null;
      }
      const content = it.hidden ? (
        <span className="inline-flex items-center gap-1 italic text-wa-meta">
          <Lock aria-hidden className="size-3.5" />
          Message hidden: your role cannot see personal data
        </span>
      ) : it.cart ? (
        <WaCart cart={it.cart} />
      ) : it.button ? (
        <span className="inline-flex items-center gap-1.5">
          <Reply aria-hidden className="size-3.5 text-wa-meta" />
          {it.button}
        </span>
      ) : (
        <WaText text={it.text ?? ''} />
      );
      out.push(
        <WaBubble
          key={it.id}
          side="in"
          tail={lastSide !== 'in'}
          time={chatTime(it.at)}
          media={it.media && mediaBase ? <WaMedia media={it.media} base={mediaBase} /> : undefined}
          footer={it.keyword ? `Keyword “${it.keyword}”` : undefined}
        >
          {it.media && !it.text ? null : content}
          {translations?.[it.id] && !it.hidden ? (
            <span
              className="mt-1 block border-t border-black/10 pt-1 text-[0.8125rem] text-wa-meta dark:border-white/10"
              data-testid="wa-translation"
            >
              <span className="mr-1 text-[0.6875rem] font-medium uppercase">
                {translationLabel}:
              </span>
              {translations[it.id]}
            </span>
          ) : null}
        </WaBubble>,
      );
      lastSide = 'in';
      if (it.journey?.choice && CHOICE[it.journey.choice])
        out.push(
          <WaNote key={`${it.id}-c`} icon={Zap}>
            {it.journey.name}: customer {CHOICE[it.journey.choice]}
          </WaNote>,
        );
    } else {
      lastSide = null;
      if (it.kind === 'journey_started')
        out.push(
          <WaNote key={it.id} icon={Play}>
            Entered journey “{it.journey}”
          </WaNote>,
        );
      else if (it.kind === 'journey_ended')
        out.push(
          <WaNote key={it.id} icon={Flag}>
            Left “{it.journey}”: {it.reason}
          </WaNote>,
        );
      else if (it.kind === 'order')
        out.push(
          <WaNote key={it.id} icon={ShoppingBag}>
            Order {it.number ?? ''} ·{' '}
            {new Intl.NumberFormat('en-IN', { style: 'currency', currency: it.currency }).format(
              Number(it.total),
            )}
            {it.payment === 'cod' ? ' · Cash on delivery' : ''}
            {it.cancelled ? ' · Cancelled' : ''}
          </WaNote>,
        );
      else if (it.kind === 'note')
        out.push(
          <div key={it.id} className="my-2 flex justify-center" data-testid="wa-internal-note">
            <div className="w-full max-w-md rounded-lg border border-dashed border-warning/50 bg-warning-bg px-3 py-2 text-sm text-fg shadow-sm">
              <div className="mb-0.5 flex items-center gap-1.5 text-xs font-medium text-warning">
                <StickyNote aria-hidden className="size-3.5" />
                <span className="flex-1">
                  Internal note by {it.author} · only your team sees this
                </span>
                <span className="font-normal text-fg-subtle">{chatTime(it.at)}</span>
                {noteActions ? noteActions(it) : null}
              </div>
              <p className="whitespace-pre-wrap break-words">{it.body}</p>
            </div>
          </div>,
        );
      else if (it.kind === 'voice_call')
        out.push(
          <WaNote key={it.id} icon={Phone}>
            {it.summary}
          </WaNote>,
        );
      else if (it.kind === 'cod_decision')
        out.push(
          <WaNote key={it.id} icon={ShoppingBag}>
            Team {it.decision} COD order {it.number ?? ''}
          </WaNote>,
        );
    }
  }
  return (
    <div className="px-3 pb-4 sm:px-[6%]">
      <WaNote icon={Lock}>
        Messages to and from this customer on {channelLabel}, with your journeys and orders in
        between.
      </WaNote>
      {out.length ? out : empty}
    </div>
  );
}

/** A template draft as the customer would see it, with sample values filled in. */
/** A cart the customer sent from the WhatsApp catalog. */
export function WaCart({
  cart,
}: {
  cart: NonNullable<Extract<TimelineItem, { kind: 'received' }>['cart']>;
}) {
  return (
    <div className="min-w-56" data-testid="wa-cart">
      <p className="flex items-center gap-1.5 font-semibold">
        <ShoppingCart aria-hidden className="size-4 text-wa-accent" />
        Cart · {cart.count} {cart.count === 1 ? 'item' : 'items'}
      </p>
      <ul className="mt-1 divide-y divide-black/10 text-[0.875rem] dark:divide-white/10">
        {cart.items.map((i) => (
          <li key={i.retailerId} className="flex gap-2 py-1">
            <span className="min-w-0 flex-1">
              <span className="block truncate">{i.name ?? i.retailerId}</span>
              <span className="block text-xs text-wa-meta">
                {i.quantity} × {i.price ?? '—'}
              </span>
            </span>
            <span className="tabular-nums">{i.lineTotal ?? ''}</span>
          </li>
        ))}
      </ul>
      {cart.total ? (
        <p className="mt-1 flex justify-between border-t border-black/10 pt-1 font-semibold dark:border-white/10">
          <span>Total</span>
          <span className="tabular-nums">{cart.total}</span>
        </p>
      ) : null}
      {cart.note ? <p className="mt-1 text-[0.875rem] italic">“{cart.note}”</p> : null}
    </div>
  );
}

export function WaTemplateBubble({
  draft,
  time = '10:42 am',
}: {
  draft: TemplateDraft;
  time?: string;
}) {
  const h = draft.header;
  const media =
    h.type === 'image' || h.type === 'video' || h.type === 'document' ? (
      <div className="flex aspect-[1.9] items-center justify-center rounded-md bg-black/5 text-wa-meta dark:bg-white/10">
        {h.type === 'document' ? (
          <FileText aria-hidden className="size-8" />
        ) : h.type === 'video' ? (
          <Play aria-hidden className="size-8" />
        ) : (
          <ImageIcon aria-hidden className="size-8" />
        )}
      </div>
    ) : undefined;
  const buttons: WaButton[] = draft.buttons.map((b) =>
    b.type === 'quick_reply'
      ? { text: b.text, kind: 'reply' }
      : b.type === 'url'
        ? { text: b.text, kind: 'url' }
        : b.type === 'phone'
          ? { text: b.text, kind: 'phone' }
          : b.type === 'form'
            ? { text: b.text, kind: 'form' }
            : { text: 'Copy code', kind: 'copy' },
  );
  return (
    <WaBubble side="in" time={time} media={media} buttons={buttons}>
      {h.type === 'text' && h.text ? (
        <div className="mb-1 font-semibold">
          <WaText tokens={formatWhatsApp(fillVariables(h.text, 'header', draft, 'samples'))} />
        </div>
      ) : null}
      {draft.offer ? (
        <div className="mb-1 rounded-md bg-black/5 px-2 py-1 font-semibold dark:bg-white/10">
          🎁 {draft.offer.text || 'Limited-time offer'}
        </div>
      ) : null}
      <WaText tokens={formatWhatsApp(fillVariables(draft.body, 'body', draft, 'samples'))} />
      {draft.carousel ? (
        <div className="mt-1 text-[0.8125rem] text-wa-meta">
          + {draft.carousel.cards.length} scrolling cards
        </div>
      ) : null}
      {draft.footer ? (
        <div className="mt-1 text-[0.8125rem] text-wa-meta">{draft.footer}</div>
      ) : null}
    </WaBubble>
  );
}
