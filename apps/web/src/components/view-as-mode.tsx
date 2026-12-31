'use client';

import { createContext, useContext, type ReactNode } from 'react';

/** The view-as mode of the current page ('read' | 'write'), or null for the brand's own users. */
const ViewAsModeContext = createContext<'read' | 'write' | null>(null);

export function ViewAsModeProvider({
  mode,
  children,
}: {
  mode: 'read' | 'write' | null;
  children: ReactNode;
}) {
  return <ViewAsModeContext.Provider value={mode}>{children}</ViewAsModeContext.Provider>;
}

export function useViewAsMode(): 'read' | 'write' | null {
  return useContext(ViewAsModeContext);
}
