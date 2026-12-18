'use client';

import { useParams, usePathname } from 'next/navigation';
import { useCallback, useEffect, useRef, useState } from 'react';

const POLL_MS = 60_000;

/**
 * Shared by the top-bar bell and health pill: the workspace slug from the URL, data from a
 * workspace route loaded on arrival, on each page change and once a minute while the tab is
 * visible, and a panel that closes on Escape (focus back to its button) or a click outside.
 */
export function useTopBarPanel<T>(path: string) {
  const params = useParams<{ slug?: string }>();
  const slug = typeof params.slug === 'string' ? params.slug : null;
  const pathname = usePathname();
  const [open, setOpen] = useState(false);
  const [data, setData] = useState<T | null>(null);
  const [failed, setFailed] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);

  const load = useCallback(async () => {
    if (!slug) return;
    try {
      const r = await fetch(`/w/${slug}/${path}`, { cache: 'no-store' });
      if (!r.ok) throw new Error(String(r.status));
      setData((await r.json()) as T);
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, [slug, path]);

  useEffect(() => {
    const first = setTimeout(() => void load(), 0);
    const t = setInterval(() => {
      if (document.visibilityState === 'visible') void load();
    }, POLL_MS);
    return () => {
      clearTimeout(first);
      clearInterval(t);
    };
  }, [load, pathname]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (wrap.current && !wrap.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpen(false);
        button.current?.focus();
      }
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  return { slug, open, setOpen, data, setData, failed, load, wrap, button };
}
