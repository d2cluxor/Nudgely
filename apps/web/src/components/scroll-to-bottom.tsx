'use client';

import { useEffect, useRef } from 'react';

/** Keeps a chat scrolled to the newest message when it opens or a message arrives. */
export function ScrollToBottom({ signal }: { signal: string }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    ref.current?.scrollIntoView({ block: 'end' });
  }, [signal]);
  return <div ref={ref} aria-hidden />;
}
