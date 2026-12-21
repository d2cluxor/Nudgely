'use client';

import {
  ArrowLeft,
  BadgeCheck,
  Camera,
  EllipsisVertical,
  FileText,
  Image as ImageIcon,
  Mic,
  Paperclip,
  Phone,
  Smile,
  Video,
} from 'lucide-react';
import { fillVariables, formatWhatsApp, type TemplateDraft } from '@nudgely/core/templates';
import { Avatar, WaBubble, WaDayChip, WaText, type WaButton } from './wa-chat';

const MEDIA = { image: ImageIcon, video: Video, document: FileText } as const;

/**
 * How the customer sees the template on their phone: a chat with the brand, the message as an
 * incoming bubble with its buttons. Light and dark follow WhatsApp's two chat themes.
 */
export function WhatsAppPreview({
  draft,
  mode,
  theme,
  businessName = 'Your brand',
}: {
  draft: TemplateDraft;
  mode: 'samples' | 'names';
  theme: 'light' | 'dark';
  businessName?: string;
}) {
  const varBg = theme === 'dark' ? '#4b3b0a' : '#fef3c7';
  const body = formatWhatsApp(
    fillVariables(draft.body || 'Your message appears here.', 'body', draft, mode),
  );
  const header =
    draft.header.type === 'text' ? fillVariables(draft.header.text, 'header', draft, mode) : null;
  const Media =
    draft.header.type !== 'none' && draft.header.type !== 'text' ? MEDIA[draft.header.type] : null;
  const quick = draft.buttons.filter((b) => b.type === 'quick_reply');
  const cta = draft.buttons.filter((b) => b.type !== 'quick_reply');
  // WhatsApp shows up to 3 buttons and folds the rest into "See all options" [EXT-VERIFY].
  const visible = [...cta, ...quick];
  const shown: WaButton[] = (visible.length > 3 ? visible.slice(0, 2) : visible).map((b) => ({
    text: b.type === 'copy_code' ? 'Copy offer code' : b.text || 'Button',
    kind:
      b.type === 'url'
        ? 'url'
        : b.type === 'phone'
          ? 'phone'
          : b.type === 'copy_code'
            ? 'copy'
            : 'reply',
  }));
  if (visible.length > 3) shown.push({ text: 'See all options', kind: 'reply' });

  return (
    <figure
      aria-label="Message preview"
      className={`${theme === 'dark' ? 'wa-dark' : 'wa-light'} mx-auto w-full max-w-[360px]`}
    >
      <div className="rounded-[2.4rem] bg-neutral-900 p-2.5 shadow-xl ring-1 ring-black/10">
        <div className="relative overflow-hidden rounded-[1.9rem] bg-wa-wall">
          {/* status bar */}
          <div className="flex h-7 items-center justify-between bg-wa-header px-6 text-[0.6875rem] font-semibold text-wa-header-fg">
            <span>10:42</span>
            <span
              className="absolute left-1/2 top-1.5 h-4 w-20 -translate-x-1/2 rounded-full bg-neutral-900"
              aria-hidden
            />
            <span aria-hidden>●●● 5G ▮</span>
          </div>
          {/* chat header */}
          <div className="flex items-center gap-2 bg-wa-header px-2 pb-2 text-wa-header-fg">
            <ArrowLeft aria-hidden className="size-5" />
            <Avatar name={businessName} size={34} />
            <div className="min-w-0 flex-1 leading-tight">
              <p className="flex items-center gap-1 truncate text-[0.9375rem] font-medium">
                {businessName}
                <BadgeCheck
                  aria-label="Business account"
                  className="size-4 shrink-0 fill-wa-accent text-wa-header"
                />
              </p>
              <p className="text-[0.6875rem] opacity-80">Business account</p>
            </div>
            <Video aria-hidden className="size-5" />
            <Phone aria-hidden className="size-[18px]" />
            <EllipsisVertical aria-hidden className="size-5" />
          </div>
          {/* chat */}
          <div className="wa-wall min-h-[380px] px-3 pb-3">
            <WaDayChip>Today</WaDayChip>
            <WaBubble
              side="in"
              time="10:42 am"
              buttons={shown}
              media={
                Media ? (
                  <div className="grid h-40 place-items-center rounded-md bg-black/10 text-wa-meta">
                    <Media aria-hidden className="size-10" />
                    <span className="sr-only">{draft.header.type} header</span>
                  </div>
                ) : undefined
              }
              footer={draft.footer || undefined}
            >
              {header ? (
                <p className="mb-1 font-semibold">
                  <WaText
                    tokens={header.map((p) => ({ text: p.text, variable: p.variable }))}
                    varBg={varBg}
                  />
                </p>
              ) : null}
              <WaText tokens={body} varBg={varBg} />
            </WaBubble>
          </div>
          {/* input bar (decorative) */}
          <div aria-hidden className="flex items-center gap-2 bg-wa-wall px-2 pb-3 pt-1">
            <div className="flex h-10 flex-1 items-center gap-2 rounded-full bg-wa-in px-3 text-wa-meta">
              <Smile className="size-5" />
              <span className="flex-1 text-sm">Message</span>
              <Paperclip className="size-5" />
              <Camera className="size-5" />
            </div>
            <span className="grid size-10 place-items-center rounded-full bg-wa-accent text-white">
              <Mic className="size-5" />
            </span>
          </div>
        </div>
      </div>
      <figcaption className="sr-only">
        {mode === 'samples' ? 'Shown with sample values' : 'Shown with variable numbers'}
      </figcaption>
    </figure>
  );
}
