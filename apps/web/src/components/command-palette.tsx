'use client';

import {
  ArrowRight,
  FileText,
  Layers,
  Megaphone,
  Plus,
  Search,
  User,
  Workflow,
  type LucideIcon,
} from 'lucide-react';
import { useParams, useRouter } from 'next/navigation';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { SearchHit, SearchKind } from '@nudgely/db';
import { matchesPage, type PalettePage } from '@/lib/palette-pages';

interface Item {
  key: string;
  group: string;
  label: string;
  detail: string | null;
  href: string;
  icon: LucideIcon;
}

const KIND: Record<SearchKind, { group: string; icon: LucideIcon }> = {
  contact: { group: 'Contacts', icon: User },
  campaign: { group: 'Campaigns', icon: Megaphone },
  journey: { group: 'Journeys', icon: Workflow },
  template: { group: 'Templates', icon: FileText },
  segment: { group: 'Segments', icon: Layers },
};
const MIN_CHARS = 2;

/**
 * Command palette (doc 09 §4.2): ⌘K / Ctrl+K or the Search button. Jump to any page the role can
 * open, start something new, or find a contact, campaign, journey, template or segment.
 * Arrow keys move, Enter opens, Escape closes. Built on <dialog>, so focus stays inside.
 */
export function CommandPalette() {
  const params = useParams<{ slug?: string }>();
  const slug = typeof params.slug === 'string' ? params.slug : null;
  const router = useRouter();
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const listId = useId();
  const [q, setQ] = useState('');
  const [pages, setPages] = useState<PalettePage[] | null>(null);
  const [hits, setHits] = useState<{ q: string; items: SearchHit[] } | null>(null);
  const [failed, setFailed] = useState(false);
  const [active, setActive] = useState(0);

  const show = useCallback(() => {
    const d = dialog.current;
    if (!d || d.open) return;
    setQ('');
    setActive(0);
    d.showModal();
    input.current?.focus();
    if (!pages && slug)
      fetch(`/w/${slug}/search`, { cache: 'no-store' })
        .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
        .then((d: { pages: PalettePage[] }) => setPages(d.pages))
        .catch(() => setFailed(true));
  }, [pages, slug]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        if (dialog.current?.open) dialog.current.close();
        else show();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [show]);

  // Records: debounced, and only the latest answer counts.
  useEffect(() => {
    const term = q.trim();
    if (!slug || term.length < MIN_CHARS) return;
    const ctl = new AbortController();
    const t = setTimeout(() => {
      fetch(`/w/${slug}/search?q=${encodeURIComponent(term)}`, {
        cache: 'no-store',
        signal: ctl.signal,
      })
        .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
        .then((d: { hits: SearchHit[] }) => {
          setHits({ q: term, items: d.hits });
          setFailed(false);
        })
        .catch((e: unknown) => {
          if (!(e instanceof DOMException && e.name === 'AbortError')) setFailed(true);
        });
    }, 200);
    return () => {
      clearTimeout(t);
      ctl.abort();
    };
  }, [q, slug]);

  const term = q.trim();
  const items: Item[] = useMemo(() => {
    const fromPages = (pages ?? [])
      .filter((p) => (term ? matchesPage(p, term) : p.group === 'Go to'))
      .slice(0, term ? 8 : 12)
      .map((p) => ({
        key: `p:${p.path}`,
        group: p.group,
        label: p.label,
        detail: null,
        href: p.path,
        icon: p.group === 'Create' ? Plus : ArrowRight,
      }));
    const fromHits =
      term.length >= MIN_CHARS && hits?.q === term
        ? hits.items.map((h) => ({
            key: `${h.kind}:${h.id}`,
            group: KIND[h.kind].group,
            label: h.title,
            detail: h.detail,
            href: h.href,
            icon: KIND[h.kind].icon,
          }))
        : [];
    return [...fromPages, ...fromHits];
  }, [pages, hits, term]);
  const current = Math.min(active, Math.max(items.length - 1, 0));
  const searching = term.length >= MIN_CHARS && hits?.q !== term && !failed;

  const go = (item: Item | undefined) => {
    if (!item) return;
    dialog.current?.close();
    router.push(item.href);
  };

  const onInputKey = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (!items.length) return;
      const next = (current + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
      setActive(next);
      document.getElementById(`${listId}-${next}`)?.scrollIntoView({ block: 'nearest' });
    } else if (e.key === 'Enter') {
      e.preventDefault();
      go(items[current]);
    }
  };

  if (!slug) return null;
  let lastGroup = '';
  return (
    <>
      <button
        type="button"
        onClick={show}
        aria-label="Search and go to (Ctrl+K)"
        aria-keyshortcuts="Control+K Meta+K"
        className="flex min-h-9 items-center gap-2 rounded-md border-border-input px-2 text-sm text-fg-muted hover:bg-surface-2 md:border md:px-3"
      >
        <Search aria-hidden className="size-4" />
        <span className="hidden md:inline">Search</span>
        <kbd className="hidden font-mono text-xs md:inline">⌘K</kbd>
      </button>
      <dialog
        ref={dialog}
        aria-label="Search and go to"
        onClick={(e) => {
          if (e.target === dialog.current) dialog.current.close();
        }}
        className="mx-auto mt-[12vh] w-[min(40rem,calc(100vw-2rem))] rounded-lg border border-border bg-bg p-0 text-fg shadow-xl backdrop:bg-black/40"
      >
        <div className="flex items-center gap-2 border-b-2 border-border px-4 focus-within:border-focus-ring">
          <Search aria-hidden className="size-4 shrink-0 text-fg-muted" />
          <input
            ref={input}
            value={q}
            onChange={(e) => {
              setQ(e.target.value);
              setActive(0);
            }}
            onKeyDown={onInputKey}
            role="combobox"
            aria-expanded={items.length > 0}
            aria-controls={listId}
            aria-activedescendant={items.length ? `${listId}-${current}` : undefined}
            aria-autocomplete="list"
            aria-label="Search pages, contacts, campaigns, journeys, templates and segments"
            placeholder="Search pages, contacts, campaigns…"
            className="min-h-12 flex-1 bg-transparent text-base placeholder:text-fg-subtle focus-visible:outline-none!"
          />
          <kbd className="hidden rounded border border-border px-1.5 font-mono text-xs text-fg-muted sm:inline">
            Esc
          </kbd>
        </div>
        <ul
          id={listId}
          role="listbox"
          aria-label="Results"
          className="max-h-[60vh] overflow-y-auto py-2"
        >
          {items.map((item, i) => {
            const heading = item.group !== lastGroup ? item.group : null;
            lastGroup = item.group;
            const Icon = item.icon;
            return (
              <li key={item.key} role="presentation">
                {heading ? (
                  <p
                    role="presentation"
                    className="px-4 pt-2 pb-1 text-xs font-medium text-fg-muted"
                  >
                    {heading}
                  </p>
                ) : null}
                <div
                  id={`${listId}-${i}`}
                  role="option"
                  aria-selected={i === current}
                  onMouseMove={() => setActive(i)}
                  onClick={() => go(item)}
                  className={`mx-2 flex cursor-pointer items-center gap-3 rounded-md px-2 py-2 ${i === current ? 'bg-surface-2' : ''}`}
                >
                  <Icon aria-hidden className="size-4 shrink-0 text-fg-muted" />
                  <span className="min-w-0 flex-1 truncate text-sm">
                    {item.label}
                    {item.detail ? <span className="text-fg-muted"> · {item.detail}</span> : null}
                  </span>
                </div>
              </li>
            );
          })}
        </ul>
        <p aria-live="polite" className="px-4 pb-3 text-sm text-fg-muted empty:hidden">
          {failed
            ? 'Search isn’t working right now. Try again in a moment.'
            : searching
              ? 'Searching…'
              : term && items.length === 0
                ? `Nothing matches “${term}”.`
                : term.length === 1
                  ? 'Type one more letter to search contacts and records.'
                  : ''}
        </p>
      </dialog>
    </>
  );
}
