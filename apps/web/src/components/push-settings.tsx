'use client';

import { useActionState, useCallback, useEffect, useState, useTransition } from 'react';
import { BellOff, BellRing, Laptop, Smartphone, Trash2 } from 'lucide-react';
import type { PushPrefs } from '@nudgely/core';
import type { FormState } from '@/app/actions';
import { isIos, isStandalone, useBrowserValue } from './pwa';

type Result = { ok?: boolean; error?: string; sent?: number; failed?: number };

export interface PushDeviceView {
  id: string;
  device: string;
  endpoint: string;
  added: string;
  lastUsed: string | null;
  lastError: string | null;
}

function keyBytes(base64url: string): Uint8Array<ArrayBuffer> {
  const pad = '='.repeat((4 - (base64url.length % 4)) % 4);
  const raw = atob((base64url + pad).replace(/-/g, '+').replace(/_/g, '/'));
  const out = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

type Support = 'checking' | 'unsupported' | 'ios-install' | 'insecure' | 'ok';

/** Turn notifications on or off for this browser, send a test, and manage other devices. */
export function PushDevicePanel({
  vapidPublicKey,
  devices,
  actions,
}: {
  vapidPublicKey: string | null;
  devices: PushDeviceView[];
  actions: {
    save: (s: { endpoint: string; p256dh: string; auth: string }) => Promise<Result>;
    removeThis: (endpoint: string) => Promise<Result>;
    removeDevice: (id: string) => Promise<Result>;
    test: () => Promise<Result>;
  };
}) {
  const support = useBrowserValue<Support>(() => {
    if (!window.isSecureContext) return 'insecure';
    if (
      !('serviceWorker' in navigator) ||
      !('PushManager' in window) ||
      !('Notification' in window)
    )
      return isIos() && !isStandalone() ? 'ios-install' : 'unsupported';
    return 'ok';
  }, 'checking');
  const startPermission = useBrowserValue<NotificationPermission>(
    () => ('Notification' in window ? Notification.permission : 'default'),
    'default',
  );
  const [asked, setPermission] = useState<NotificationPermission | null>(null);
  const permission = asked ?? startPermission;
  const [endpoint, setEndpoint] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);
  const [pending, start] = useTransition();
  const registered = endpoint !== null && devices.some((d) => d.endpoint === endpoint);

  const save = useCallback(
    async (sub: PushSubscription) => {
      const j = sub.toJSON();
      return actions.save({
        endpoint: sub.endpoint,
        p256dh: j.keys?.p256dh ?? '',
        auth: j.keys?.auth ?? '',
      });
    },
    [actions],
  );

  useEffect(() => {
    if (support !== 'ok') return;
    void navigator.serviceWorker
      .register('/sw.js', { scope: '/' })
      .then((r) => r.pushManager.getSubscription())
      .then((s) => setEndpoint(s?.endpoint ?? null))
      .catch(() => {});
    // The browser replaced its subscription: save the new one.
    const onMsg = (e: MessageEvent) => {
      if ((e.data as { type?: string } | null)?.type !== 'push-subscription-changed') return;
      void navigator.serviceWorker.ready
        .then((r) => r.pushManager.getSubscription())
        .then((s) => (s ? save(s).then(() => setEndpoint(s.endpoint)) : null));
    };
    navigator.serviceWorker.addEventListener('message', onMsg);
    return () => navigator.serviceWorker.removeEventListener('message', onMsg);
  }, [save, support]);

  const turnOn = () =>
    start(async () => {
      setMsg(null);
      if (!vapidPublicKey) return;
      try {
        const p = await Notification.requestPermission();
        setPermission(p);
        if (p !== 'granted') {
          setMsg({
            tone: 'error',
            text: 'Notifications are blocked for this site. Allow them in your browser settings, then try again.',
          });
          return;
        }
        const reg = await navigator.serviceWorker.register('/sw.js', { scope: '/' });
        await navigator.serviceWorker.ready;
        let sub = await reg.pushManager.getSubscription();
        try {
          sub ??= await reg.pushManager.subscribe({
            userVisibleOnly: true,
            applicationServerKey: keyBytes(vapidPublicKey),
          });
        } catch {
          // An old subscription made with other server keys: replace it.
          await sub?.unsubscribe();
          sub = await reg.pushManager.subscribe({
            userVisibleOnly: true,
            applicationServerKey: keyBytes(vapidPublicKey),
          });
        }
        const r = await save(sub);
        if (r.error) setMsg({ tone: 'error', text: r.error });
        else {
          setEndpoint(sub.endpoint);
          setMsg({ tone: 'ok', text: 'Notifications are on for this device.' });
        }
      } catch {
        setMsg({
          tone: 'error',
          text: 'This browser could not turn notifications on. Try again, or use Chrome, Edge, Firefox or Safari.',
        });
      }
    });

  const turnOff = () =>
    start(async () => {
      setMsg(null);
      const reg = await navigator.serviceWorker.getRegistration('/');
      const sub = await reg?.pushManager.getSubscription();
      const ep = sub?.endpoint ?? endpoint;
      await sub?.unsubscribe().catch(() => false);
      if (ep) await actions.removeThis(ep);
      setEndpoint(null);
      setMsg({ tone: 'ok', text: 'Notifications are off for this device.' });
    });

  const test = () =>
    start(async () => {
      setMsg(null);
      const r = await actions.test();
      setMsg(
        r.error
          ? { tone: 'error', text: r.error }
          : {
              tone: 'ok',
              text: `Sent to ${r.sent} device${r.sent === 1 ? '' : 's'}. It should arrive in a few seconds.`,
            },
      );
    });

  return (
    <div className="space-y-4" data-testid="push-device" data-registered={registered ? '1' : '0'}>
      {!vapidPublicKey ? (
        <p className="rounded-md bg-warning-bg px-3 py-2 text-sm text-warning">
          Notifications are not set up on this server yet (VAPID keys are missing). Ask whoever runs
          Nudgely to add them.
        </p>
      ) : support === 'insecure' ? (
        <p className="rounded-md bg-warning-bg px-3 py-2 text-sm text-warning">
          Notifications need a secure (https) address.
        </p>
      ) : support === 'ios-install' ? (
        <p className="rounded-md bg-info-bg px-3 py-2 text-sm text-info">
          On iPhone and iPad, notifications work in the installed app: add Nudgely to your Home
          Screen first (steps below), then open it from there and come back to this page.
        </p>
      ) : support === 'unsupported' ? (
        <p className="rounded-md bg-warning-bg px-3 py-2 text-sm text-warning">
          This browser cannot show notifications. Try Chrome, Edge, Firefox or Safari.
        </p>
      ) : support === 'ok' ? (
        <div className="flex flex-wrap items-center gap-3">
          {registered ? (
            <>
              <span
                className="inline-flex items-center gap-1.5 rounded-full bg-success-bg px-3 py-1 text-sm font-medium text-success"
                data-testid="push-on"
              >
                <BellRing aria-hidden className="size-4" /> On for this device
              </span>
              <button
                type="button"
                disabled={pending}
                onClick={test}
                className="inline-flex min-h-11 items-center rounded-md border border-border px-4 text-sm font-medium hover:bg-surface-2 disabled:opacity-60"
              >
                Send a test notification
              </button>
              <button
                type="button"
                disabled={pending}
                onClick={turnOff}
                className="inline-flex min-h-11 items-center gap-1.5 rounded-md px-3 text-sm text-danger hover:bg-danger-bg disabled:opacity-60"
              >
                <BellOff aria-hidden className="size-4" /> Turn off here
              </button>
            </>
          ) : (
            <button
              type="button"
              disabled={pending}
              onClick={turnOn}
              className="inline-flex min-h-11 items-center gap-2 rounded-md bg-primary px-4 font-medium text-primary-fg hover:bg-primary-hover disabled:opacity-60"
            >
              <BellRing aria-hidden className="size-4" />
              {pending ? 'Turning on…' : 'Turn on notifications on this device'}
            </button>
          )}
          {permission === 'denied' ? (
            <p className="w-full text-sm text-danger">
              Notifications are blocked for this site. Open the site settings (the lock icon next to
              the address), allow notifications, then reload.
            </p>
          ) : null}
        </div>
      ) : null}
      {msg ? (
        <p
          role={msg.tone === 'error' ? 'alert' : 'status'}
          className={`text-sm ${msg.tone === 'error' ? 'text-danger' : 'text-success'}`}
        >
          {msg.text}
        </p>
      ) : null}

      <div>
        <p className="mb-2 text-sm font-medium">Your devices for this brand</p>
        {devices.length ? (
          <ul
            className="divide-y divide-border rounded-md border border-border"
            data-testid="push-devices"
          >
            {devices.map((d) => {
              const Icon = /Android|iPhone|iPad/.test(d.device) ? Smartphone : Laptop;
              return (
                <li key={d.id} className="flex items-center gap-3 px-3 py-2.5 text-sm">
                  <Icon aria-hidden className="size-5 shrink-0 text-fg-muted" />
                  <span className="min-w-0 flex-1">
                    <span className="block font-medium">
                      {d.device}
                      {d.endpoint === endpoint ? (
                        <span className="ml-2 rounded-full bg-primary/10 px-2 py-0.5 text-xs text-primary">
                          This device
                        </span>
                      ) : null}
                    </span>
                    <span className="block text-xs text-fg-subtle">
                      Added {d.added}
                      {d.lastUsed ? ` · last notified ${d.lastUsed}` : ''}
                      {d.lastError ? ` · last problem: ${d.lastError}` : ''}
                    </span>
                  </span>
                  <button
                    type="button"
                    aria-label={`Remove ${d.device}`}
                    disabled={pending}
                    onClick={() =>
                      start(async () => {
                        const r = await actions.removeDevice(d.id);
                        if (r.error) setMsg({ tone: 'error', text: r.error });
                        if (d.endpoint === endpoint) setEndpoint(null);
                      })
                    }
                    className="grid size-10 place-items-center rounded-md text-danger hover:bg-danger-bg"
                  >
                    <Trash2 aria-hidden className="size-4" />
                  </button>
                </li>
              );
            })}
          </ul>
        ) : (
          <p className="text-sm text-fg-muted">No devices yet.</p>
        )}
      </div>
    </div>
  );
}

/** Which chats ping this member. */
export function PushPrefsForm({
  action,
  prefs,
}: {
  action: (prev: FormState, form: FormData) => Promise<FormState>;
  prefs: PushPrefs;
}) {
  const [state, formAction, pending] = useActionState(action, {});
  const row = (name: keyof PushPrefs, title: string, hint: string) => (
    <label className="flex items-start gap-3 py-2 text-sm">
      <input
        type="checkbox"
        name={name}
        defaultChecked={prefs[name]}
        className="mt-0.5 size-5 shrink-0"
      />
      <span>
        <span className="font-medium">{title}</span>
        <span className="block text-fg-muted">{hint}</span>
      </span>
    </label>
  );
  return (
    <form action={formAction} data-testid="push-prefs" className="space-y-1">
      {row(
        'mine',
        'My chats',
        'New messages in chats assigned to me, and when someone gives me a chat.',
      )}
      {row('unassigned', 'Chats nobody has yet', 'So someone on the team picks them up quickly.')}
      {row('all', 'Every new message', 'Whoever owns the chat. Can be a lot on busy days.')}
      {row(
        'onlyWhenAvailable',
        'Only while I am “Taking chats”',
        'The switch at the top of the inbox. My own chats always notify.',
      )}
      {row(
        'showPreview',
        'Show the message on my lock screen',
        'Off: only the customer’s name shows. Anyone who sees your screen can read it when on.',
      )}
      <div className="flex items-center gap-3 pt-2">
        <button
          type="submit"
          disabled={pending}
          className="inline-flex min-h-11 items-center rounded-md bg-primary px-4 font-medium text-primary-fg hover:bg-primary-hover disabled:opacity-60"
        >
          {pending ? 'Saving…' : 'Save'}
        </button>
        {state.error ? (
          <p role="alert" className="text-sm text-danger">
            {state.error}
          </p>
        ) : null}
        {state.ok ? (
          <p role="status" className="text-sm text-success">
            Saved.
          </p>
        ) : null}
      </div>
    </form>
  );
}
