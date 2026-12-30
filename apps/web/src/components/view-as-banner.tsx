'use client';

import { useEffect, useState } from 'react';
import { minutesLeft, viewAsBannerText } from '@/lib/view-as';

/**
 * Across the whole brand app while a Nudgely staff member views it (migration 103):
 * "Viewing as Ghee Co — read only — ends in 24 min — End". The countdown updates every 15 s and
 * the page reloads when time is up (the server then ends the session and sends staff back).
 */
export function ViewAsBanner({
  brand,
  mode,
  expiresAt,
  end,
}: {
  brand: string;
  mode: 'read' | 'write';
  expiresAt: string;
  end: () => Promise<void>;
}) {
  const [now, setNow] = useState<number | null>(null);
  useEffect(() => {
    const tick = () => {
      const t = Date.now();
      setNow(t);
      if (minutesLeft(expiresAt, t) === 0) window.location.reload();
    };
    tick();
    const id = setInterval(tick, 15_000);
    return () => clearInterval(id);
  }, [expiresAt]);

  // The first (server) paint has no clock, so it leaves the countdown out.
  const text =
    now === null
      ? `Viewing as ${brand} — ${mode === 'write' ? 'can make changes' : 'read only'}`
      : viewAsBannerText(brand, mode, expiresAt, now);
  return (
    <div
      role="status"
      data-testid="view-as-banner"
      className={`flex flex-wrap items-center justify-center gap-x-3 gap-y-1 border-b px-4 py-1.5 text-center text-sm font-medium lg:px-6 ${
        mode === 'write'
          ? 'border-danger bg-danger-bg text-danger'
          : 'border-slate-800 bg-slate-900 text-slate-100'
      }`}
    >
      <span>{text}</span>
      <form action={end}>
        <button
          type="submit"
          className="min-h-8 rounded-md border border-current px-3 text-xs font-semibold underline-offset-2 hover:underline"
        >
          End
        </button>
      </form>
    </div>
  );
}
