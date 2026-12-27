import clsx from 'clsx';
import { Fragment } from 'react';
import {
  MD_LINK_REL,
  RELEASE_CATEGORY_LABELS,
  parseReleaseMarkdown,
  type MdInline,
  type ReleaseCategory,
} from '@nudgely/core';

// Release note body (E9): the markdown subset from @nudgely/core rendered as React elements.
// Nothing from the body is ever inserted as HTML; links are checked in the parser.

function Inline({ c }: { c: MdInline[] }) {
  return (
    <>
      {c.map((x, i) =>
        x.t === 'text' ? (
          <Fragment key={i}>{x.v}</Fragment>
        ) : x.t === 'code' ? (
          <code key={i} className="rounded bg-surface-2 px-1 py-0.5 font-mono text-[0.9em]">
            {x.v}
          </code>
        ) : x.t === 'bold' ? (
          <strong key={i}>
            <Inline c={x.c} />
          </strong>
        ) : (
          <a
            key={i}
            href={x.href}
            rel={MD_LINK_REL}
            target="_blank"
            className="font-medium text-primary underline underline-offset-2"
          >
            <Inline c={x.c} />
          </a>
        ),
      )}
    </>
  );
}

export function ReleaseMarkdown({ body, className }: { body: string; className?: string }) {
  const blocks = parseReleaseMarkdown(body);
  if (!blocks.length) return null;
  return (
    <div className={clsx('space-y-3 text-sm leading-relaxed', className)}>
      {blocks.map((b, i) => {
        if (b.t === 'h') {
          const Tag = `h${b.level + 1}` as 'h3' | 'h4' | 'h5';
          return (
            <Tag key={i} className={clsx('font-semibold', b.level === 2 ? 'text-h4' : 'text-body')}>
              <Inline c={b.c} />
            </Tag>
          );
        }
        if (b.t === 'p')
          return (
            <p key={i}>
              <Inline c={b.c} />
            </p>
          );
        const List = b.t;
        return (
          <List
            key={i}
            className={clsx('ml-5 space-y-1', b.t === 'ul' ? 'list-disc' : 'list-decimal')}
          >
            {b.items.map((item, j) => (
              <li key={j}>
                <Inline c={item} />
              </li>
            ))}
          </List>
        );
      })}
    </div>
  );
}

const CATEGORY_CLS: Record<ReleaseCategory, string> = {
  new: 'bg-primary/10 text-primary',
  improved: 'bg-success-bg text-success',
  fixed: 'bg-info-bg text-info',
  action_needed: 'bg-warning-bg text-warning',
};

export function CategoryBadge({ category }: { category: ReleaseCategory }) {
  return (
    <span
      className={clsx(
        'inline-flex rounded-full px-2 py-0.5 text-xs font-semibold',
        CATEGORY_CLS[category],
      )}
    >
      {RELEASE_CATEGORY_LABELS[category]}
    </span>
  );
}
