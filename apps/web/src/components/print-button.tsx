'use client';

import { Printer } from 'lucide-react';

export function PrintButton() {
  return (
    <button
      type="button"
      onClick={() => window.print()}
      className="inline-flex min-h-11 items-center gap-2 rounded-md border border-border-input bg-surface px-4 font-medium hover:bg-surface-2"
    >
      <Printer aria-hidden className="size-4" /> Print or save as PDF
    </button>
  );
}
