'use client';

import {
  Copy,
  ExternalLink,
  FileText,
  Image as ImageIcon,
  Phone,
  Reply,
  Video,
} from 'lucide-react';
import {
  fillVariables,
  formatWhatsApp,
  type TemplateDraft,
  type TextToken,
} from '@nudgely/core/templates';

// Preview colours approximate WhatsApp's chat look (doc 09 §9.4); preview-only, not brand tokens.
const THEMES = {
  light: {
    wall: '#EFEAE2',
    bubble: '#FFFFFF',
    text: '#111B21',
    meta: '#667781',
    link: '#027EB5',
    divider: '#E9EDEF',
    varBg: '#FEF3C7',
  },
  dark: {
    wall: '#0B141A',
    bubble: '#202C33',
    text: '#E9EDEF',
    meta: '#8696A0',
    link: '#53BDEB',
    divider: '#2A3942',
    varBg: '#4B3B0A',
  },
} as const;

function Tokens({ tokens, varBg }: { tokens: TextToken[]; varBg: string }) {
  return (
    <>
      {tokens.map((t, i) => {
        const style: React.CSSProperties = {
          fontWeight: t.bold ? 600 : undefined,
          fontStyle: t.italic ? 'italic' : undefined,
          textDecoration: t.strike ? 'line-through' : undefined,
          fontFamily: t.mono ? 'ui-monospace, monospace' : undefined,
          background: t.variable ? varBg : undefined,
          borderRadius: t.variable ? 3 : undefined,
        };
        return (
          <span key={i} style={style}>
            {t.text}
          </span>
        );
      })}
    </>
  );
}

const MEDIA = { image: ImageIcon, video: Video, document: FileText } as const;

export function WhatsAppPreview({
  draft,
  mode,
  theme,
}: {
  draft: TemplateDraft;
  mode: 'samples' | 'names';
  theme: 'light' | 'dark';
}) {
  const c = THEMES[theme];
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
  const shown = visible.length > 3 ? visible.slice(0, 2) : visible;

  return (
    <figure aria-label="Message preview" className="rounded-xl p-4" style={{ background: c.wall }}>
      <div
        className="max-w-[20rem] overflow-hidden rounded-lg shadow-sm"
        style={{ background: c.bubble, color: c.text }}
      >
        {Media ? (
          <div
            className="grid h-36 place-items-center"
            style={{ background: c.divider, color: c.meta }}
          >
            <Media aria-hidden className="size-10" />
            <span className="sr-only">{draft.header.type} header</span>
          </div>
        ) : null}
        <div className="space-y-1 px-2.5 pb-1.5 pt-2 text-[0.9rem] leading-snug">
          {header ? (
            <p className="font-semibold">
              <Tokens
                tokens={header.map((p) => ({ text: p.text, variable: p.variable }))}
                varBg={c.varBg}
              />
            </p>
          ) : null}
          <p className="whitespace-pre-wrap break-words">
            <Tokens tokens={body} varBg={c.varBg} />
          </p>
          {draft.footer ? (
            <p className="text-[0.8rem]" style={{ color: c.meta }}>
              {draft.footer}
            </p>
          ) : null}
          <p className="text-right text-[0.7rem]" style={{ color: c.meta }}>
            10:42
          </p>
        </div>
        {shown.map((b, i) => {
          const Icon =
            b.type === 'url'
              ? ExternalLink
              : b.type === 'phone'
                ? Phone
                : b.type === 'copy_code'
                  ? Copy
                  : Reply;
          const label = b.type === 'copy_code' ? 'Copy offer code' : b.text || 'Button';
          return (
            <div
              key={i}
              className="flex min-h-10 items-center justify-center gap-1.5 border-t text-[0.9rem] font-medium"
              style={{ borderColor: c.divider, color: c.link }}
            >
              <Icon aria-hidden className="size-4" />
              {label}
            </div>
          );
        })}
        {visible.length > 3 ? (
          <div
            className="flex min-h-10 items-center justify-center border-t text-[0.9rem] font-medium"
            style={{ borderColor: c.divider, color: c.link }}
          >
            See all options
          </div>
        ) : null}
      </div>
      <figcaption className="sr-only">
        {mode === 'samples' ? 'Shown with sample values' : 'Shown with variable numbers'}
      </figcaption>
    </figure>
  );
}
