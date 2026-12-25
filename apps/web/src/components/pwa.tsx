'use client';

import { useEffect, useState, useSyncExternalStore } from 'react';
import { Download, Share, SquarePlus } from 'lucide-react';

/** Registers the service worker once per page load (installable app, push, offline page). */
export function ServiceWorkerRegister() {
  useEffect(() => {
    if (!('serviceWorker' in navigator) || !window.isSecureContext) return;
    navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => {});
  }, []);
  return null;
}

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

export type InstallState = 'installed' | 'prompt' | 'ios' | 'manual';

export function isStandalone(): boolean {
  if (typeof window === 'undefined') return false;
  return (
    window.matchMedia('(display-mode: standalone)').matches ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true
  );
}

export function isIos(): boolean {
  if (typeof navigator === 'undefined') return false;
  return (
    /iPhone|iPad|iPod/.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
  );
}

const noSubscribe = () => () => {};
/** A value only the browser knows (feature checks); `server` during server rendering. */
export function useBrowserValue<T>(get: () => T, server: T): T {
  return useSyncExternalStore(noSubscribe, get, () => server);
}

/** Tracks whether the app can be installed here, and how. */
export function useInstall(): { state: InstallState; install: () => Promise<void> } {
  const [deferred, setDeferred] = useState<BeforeInstallPromptEvent | null>(null);
  const [event, setEvent] = useState<'prompt' | 'installed' | 'dismissed' | null>(null);
  const base = useBrowserValue<InstallState>(
    () => (isStandalone() ? 'installed' : isIos() ? 'ios' : 'manual'),
    'manual',
  );
  useEffect(() => {
    const onPrompt = (e: Event) => {
      e.preventDefault();
      setDeferred(e as BeforeInstallPromptEvent);
      setEvent('prompt');
    };
    const onInstalled = () => setEvent('installed');
    window.addEventListener('beforeinstallprompt', onPrompt);
    window.addEventListener('appinstalled', onInstalled);
    return () => {
      window.removeEventListener('beforeinstallprompt', onPrompt);
      window.removeEventListener('appinstalled', onInstalled);
    };
  }, []);
  const state: InstallState =
    event === 'installed' ? 'installed' : event === 'prompt' && deferred ? 'prompt' : base;
  return {
    state,
    install: async () => {
      if (!deferred) return;
      await deferred.prompt();
      const choice = await deferred.userChoice;
      setDeferred(null);
      setEvent(choice.outcome === 'accepted' ? 'installed' : 'dismissed');
    },
  };
}

/** "Put Nudgely on your home screen" with the right steps for this phone. */
export function InstallCard() {
  const { state, install } = useInstall();
  return (
    <div data-testid="install-card" data-state={state} className="space-y-3 text-sm">
      {state === 'installed' ? (
        <p className="rounded-md bg-success-bg px-3 py-2 text-success">
          You are using the installed app.
        </p>
      ) : state === 'prompt' ? (
        <button
          type="button"
          onClick={() => void install()}
          className="inline-flex min-h-11 items-center gap-2 rounded-md bg-primary px-4 font-medium text-primary-fg hover:bg-primary-hover"
        >
          <Download aria-hidden className="size-4" /> Install the Nudgely app
        </button>
      ) : state === 'ios' ? (
        <ol className="list-decimal space-y-1.5 pl-5 text-fg-muted">
          <li>
            Open this page in <strong>Safari</strong>.
          </li>
          <li>
            Tap <Share aria-label="Share" className="inline size-4 align-text-bottom" />{' '}
            <strong>Share</strong>, then{' '}
            <SquarePlus aria-label="" className="inline size-4 align-text-bottom" />{' '}
            <strong>Add to Home Screen</strong>.
          </li>
          <li>Open Nudgely from your home screen and turn notifications on there.</li>
        </ol>
      ) : (
        <p className="text-fg-muted">
          In Chrome or Edge, open the browser menu (⋮) and choose <strong>Install app</strong> or{' '}
          <strong>Add to Home screen</strong>.
        </p>
      )}
    </div>
  );
}
