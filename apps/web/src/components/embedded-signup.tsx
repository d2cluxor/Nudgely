'use client';

import { useEffect, useRef, useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { Loader2, MessageCircle, Smartphone, Sparkles } from 'lucide-react';
import {
  parseSignupMessage,
  signupExtras,
  signupStepLabel,
  type SignupVersion,
} from '@nudgely/core';
import type { SignupResult } from '@/app/channel-actions';

type FB = {
  init(o: { appId: string; autoLogAppEvents: boolean; xfbml: boolean; version: string }): void;
  login(
    cb: (r: { authResponse?: { code?: string } | null; status?: string }) => void,
    o: Record<string, unknown>,
  ): void;
};
declare global {
  interface Window {
    FB?: FB;
    fbAsyncInit?: () => void;
  }
}

export interface SignupConfig {
  appId: string;
  configId: string;
  version: SignupVersion;
  graphVersion: string;
  sdkUrl: string;
}

type Mode = 'new' | 'app';
type Finish = {
  wabaId: string;
  phoneNumberId: string | null;
  businessId: string | null;
  coexistence: boolean;
};

let sdkPromise: Promise<FB> | null = null;
export function loadSdk(cfg: Pick<SignupConfig, 'appId' | 'graphVersion' | 'sdkUrl'>): Promise<FB> {
  if (sdkPromise) return sdkPromise;
  sdkPromise = new Promise<FB>((resolve, reject) => {
    const ready = () => {
      if (!window.FB) return reject(new Error('sdk'));
      window.FB.init({
        appId: cfg.appId,
        autoLogAppEvents: true,
        xfbml: false,
        version: cfg.graphVersion,
      });
      resolve(window.FB);
    };
    if (window.FB) return ready();
    window.fbAsyncInit = ready;
    const s = document.createElement('script');
    s.src = cfg.sdkUrl;
    s.async = true;
    s.defer = true;
    s.crossOrigin = 'anonymous';
    s.onerror = () => {
      sdkPromise = null;
      reject(new Error('sdk'));
    };
    document.body.appendChild(s);
  });
  return sdkPromise;
}

/**
 * "Connect with Facebook": Meta's Embedded Signup popup. The customer logs in, picks or creates
 * their business and WhatsApp account, and adds a new number or keeps their WhatsApp Business app
 * number (coexistence). We get a short-lived code and the ids, and the server finishes the job.
 */
export function EmbeddedSignup({
  config,
  complete,
  abandoned,
  from,
}: {
  config: SignupConfig;
  complete: (input: Finish & { code: string; from?: string }) => Promise<SignupResult>;
  abandoned: (o: { kind: 'cancel' | 'error'; detail: string }) => Promise<void>;
  from?: 'setup';
}) {
  const router = useRouter();
  const [mode, setMode] = useState<Mode>('app');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [saving, startSaving] = useTransition();
  const finish = useRef<Finish | null>(null);
  const code = useRef<string | null>(null);

  // Meta's popup posts the ids (and cancel/error) to this window.
  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      const m = parseSignupMessage(e.origin, e.data);
      if (m.kind === 'finish') {
        finish.current = {
          wabaId: m.wabaId,
          phoneNumberId: m.phoneNumberId,
          businessId: m.businessId,
          coexistence: m.coexistence,
        };
        submit();
      } else if (m.kind === 'cancel') {
        setNote(
          `You closed the Meta window while ${signupStepLabel(m.step)}. Nothing was saved; click Connect to pick up again.`,
        );
        void abandoned({ kind: 'cancel', detail: m.step ?? '' });
      } else if (m.kind === 'error') {
        setError(
          `Meta reported a problem: ${m.message}${m.code ? ` (error ${m.code})` : ''}. Try again, or use the manual setup below.`,
        );
        void abandoned({ kind: 'error', detail: `${m.code ?? ''} ${m.message}`.trim() });
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
    // submit only reads refs; the listener lives for the component's lifetime.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // The code (from FB.login) and the ids (from postMessage) arrive in either order.
  function submit() {
    const f = finish.current;
    const c = code.current;
    if (!f || !c) return;
    finish.current = null;
    code.current = null;
    startSaving(async () => {
      const r = await complete({ ...f, code: c, ...(from ? { from } : {}) });
      setBusy(false);
      if (r.error) setError(r.error);
      else if (r.redirectTo) router.push(r.redirectTo);
    });
  }

  async function start() {
    setError(null);
    setNote(null);
    setBusy(true);
    let fb: FB;
    try {
      fb = await loadSdk(config);
    } catch {
      setBusy(false);
      setError(
        'Could not load Facebook’s sign-in. Check that an ad blocker or privacy extension is not blocking facebook.net, then try again.',
      );
      return;
    }
    fb.login(
      (r) => {
        const c = r.authResponse?.code;
        if (!c) {
          setBusy(false);
          if (!finish.current)
            setNote((n) => n ?? 'The Meta window closed before setup finished. Nothing was saved.');
          return;
        }
        code.current = c;
        submit();
      },
      {
        config_id: config.configId,
        response_type: 'code',
        override_default_response_type: true,
        extras: signupExtras(config.version, { coexistence: mode === 'app' }),
      },
    );
  }

  const working = busy || saving;
  return (
    <div
      className="space-y-4 rounded-lg border border-border bg-bg p-4"
      data-testid="embedded-signup"
    >
      <fieldset>
        <legend className="text-sm font-medium">Which number will you use?</legend>
        <div className="mt-2 grid gap-2 sm:grid-cols-2">
          {(
            [
              [
                'app',
                Smartphone,
                'My WhatsApp Business app number',
                'Keep chatting from the app on your phone. Your contacts and up to 6 months of chats come across.',
              ],
              [
                'new',
                Sparkles,
                'A new number',
                'A number not on WhatsApp yet (or one you have deleted from WhatsApp). It works only through Nudgely.',
              ],
            ] as const
          ).map(([value, Icon, title, body]) => (
            <label
              key={value}
              className={`flex cursor-pointer gap-3 rounded-md border p-3 text-sm ${mode === value ? 'border-primary bg-primary/5 ring-2 ring-primary/20' : 'border-border hover:bg-surface-2'}`}
            >
              <input
                type="radio"
                name="es-mode"
                value={value}
                checked={mode === value}
                onChange={() => setMode(value)}
                className="sr-only"
              />
              <Icon aria-hidden className="mt-0.5 size-4 shrink-0 text-primary" />
              <span>
                <span className="block font-medium">{title}</span>
                <span className="mt-0.5 block text-fg-muted">{body}</span>
              </span>
            </label>
          ))}
        </div>
      </fieldset>
      {mode === 'app' ? (
        <p className="rounded-md bg-surface-2 p-3 text-xs text-fg-muted">
          Update the WhatsApp Business app first. In the Meta window choose “Connect your existing
          WhatsApp Business app”, then scan the QR code shown there with the app (Settings → Linked
          devices). Sending is limited to 20 messages a second, and some app features stop: groups,
          broadcast lists, calls, labels, quick replies and away messages.
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="rounded-md bg-danger-bg p-3 text-sm text-danger">
          {error}
        </p>
      ) : null}
      {note ? (
        <p role="status" className="rounded-md bg-warning-bg p-3 text-sm text-warning">
          {note}
        </p>
      ) : null}
      <button
        type="button"
        onClick={start}
        disabled={working}
        data-testid="es-connect"
        className="inline-flex min-h-11 w-full items-center justify-center gap-2 rounded-md bg-[#1877F2] px-4 font-semibold text-white hover:bg-[#166FE5] disabled:opacity-60"
      >
        {working ? (
          <Loader2 aria-hidden className="size-4 animate-spin" />
        ) : (
          <MessageCircle aria-hidden className="size-4" />
        )}
        {saving
          ? 'Finishing setup with Meta…'
          : busy
            ? 'Waiting for the Meta window…'
            : 'Connect with Facebook'}
      </button>
      <p className="text-xs text-fg-muted">
        A Meta window opens. Allow pop-ups for this site if nothing appears. You will need to add a
        payment method in Meta before you can send marketing messages.
      </p>
    </div>
  );
}
