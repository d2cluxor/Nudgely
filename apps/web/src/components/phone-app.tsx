'use client';

import { useEffect, useRef, useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { CheckCircle2, QrCode, RefreshCw, Smartphone } from 'lucide-react';
import QRCode from 'qrcode';
import type { PairingResult } from '@/app/phone-app-actions';

const btn =
  'inline-flex min-h-11 items-center gap-1.5 rounded-md border border-border-input px-3 text-sm font-medium hover:bg-surface-2 disabled:opacity-60';
const primary =
  'inline-flex min-h-11 items-center gap-1.5 rounded-md bg-primary px-4 text-sm font-medium text-primary-fg hover:bg-primary/90 disabled:opacity-60';

type Pairing = Extract<PairingResult, { ok: true }> & { qr: string; deadline: number };

const mmss = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;

/** "Show linking code": a QR code and an 8-character code, good for 5 minutes, one phone. */
export function PhonePairing({
  create,
  phones,
}: {
  create: () => Promise<PairingResult>;
  /** How many phones are linked now; when it goes up while a code is showing, the code was used. */
  phones: number;
}) {
  const router = useRouter();
  const [pairing, setPairing] = useState<Pairing | null>(null);
  const [left, setLeft] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [linked, setLinked] = useState(false);
  const [pending, start] = useTransition();
  const phonesAtStart = useRef(phones);

  // Countdown, and a light refresh so the list below picks up the phone once it links.
  useEffect(() => {
    if (!pairing) return;
    let ticks = 0;
    const tick = () => {
      const s = Math.max(0, Math.ceil((pairing.deadline - Date.now()) / 1000));
      setLeft(s);
      if (s > 0 && ++ticks % 5 === 0) router.refresh();
    };
    tick();
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  }, [pairing, router]);

  useEffect(() => {
    if (pairing && phones > phonesAtStart.current) {
      setPairing(null);
      setLinked(true);
    }
  }, [phones, pairing]);

  const show = () =>
    start(async () => {
      setError(null);
      setLinked(false);
      try {
        const r = await create();
        if (!r.ok) {
          setError(r.error);
          return;
        }
        const qr = await QRCode.toDataURL(r.link, { margin: 1, width: 240 });
        phonesAtStart.current = phones;
        setPairing({ ...r, qr, deadline: Date.now() + r.secondsLeft * 1000 });
      } catch {
        setError('Could not make a linking code. Check your connection and try again.');
      }
    });

  const expired = pairing !== null && left === 0;

  return (
    <div className="space-y-3">
      {linked ? (
        <p
          className="flex items-center gap-2 rounded-md bg-success-bg px-3 py-2 text-sm text-success"
          role="status"
        >
          <CheckCircle2 aria-hidden className="size-4" /> Your phone is linked. You can close this
          page.
        </p>
      ) : null}
      {pairing ? (
        <div className="flex flex-wrap items-start gap-5 rounded-lg border border-border p-4">
          {/* eslint-disable-next-line @next/next/no-img-element -- a data: URL made in the browser */}
          <img
            src={pairing.qr}
            alt="QR code to link the Nudgely phone app"
            width={200}
            height={200}
            data-testid="phone-app-qr"
            className={expired ? 'rounded-md opacity-20' : 'rounded-md'}
          />
          <div className="min-w-48 flex-1 space-y-2 text-sm">
            <p className="text-fg-muted">
              Open the Nudgely app and tap <span className="font-medium">Scan code</span>. No
              camera? Choose <span className="font-medium">Type the code</span> and enter:
            </p>
            <p>
              <span className="block text-xs text-fg-muted">Code</span>
              <span
                className="font-mono text-2xl font-semibold tracking-widest"
                data-testid="phone-app-code"
              >
                {pairing.code}
              </span>
            </p>
            <p>
              <span className="block text-xs text-fg-muted">Server</span>
              <span className="font-mono break-all" data-testid="phone-app-server">
                {pairing.server}
              </span>
            </p>
            {expired ? (
              <div className="space-y-2">
                <p className="text-danger" role="status">
                  This code has expired.
                </p>
                <button type="button" className={btn} onClick={show} disabled={pending}>
                  <RefreshCw aria-hidden className="size-4" /> Get a new code
                </button>
              </div>
            ) : (
              <p className="text-fg-muted" aria-live="off">
                Works once, for <span className="font-mono">{mmss(left)}</span> more.
              </p>
            )}
          </div>
        </div>
      ) : (
        <button
          type="button"
          className={primary}
          onClick={show}
          disabled={pending}
          data-testid="phone-app-show-code"
        >
          <QrCode aria-hidden className="size-4" />
          {pending ? 'Making a code…' : 'Show linking code'}
        </button>
      )}
      {error ? (
        <p className="text-sm text-danger" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}

export interface LinkedPhoneView {
  id: string;
  device: string;
  platform: string;
  appVersion: string | null;
  added: string;
  lastUsed: string;
  expires: string;
}

const PLATFORM: Record<string, string> = { ios: 'iPhone', android: 'Android', web: 'Web' };

/** The user's linked phones, each with "Sign out this phone". */
export function LinkedPhones({
  phones,
  revoke,
}: {
  phones: LinkedPhoneView[];
  revoke: (id: string) => Promise<{ ok: true } | { ok: false; error: string }>;
}) {
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  if (!phones.length)
    return (
      <p className="px-5 py-6 text-sm text-fg-muted">
        No phones linked yet. Show a linking code above and scan it with the app.
      </p>
    );
  return (
    <>
      {error ? (
        <p className="px-5 pt-3 text-sm text-danger" role="alert">
          {error}
        </p>
      ) : null}
      <ul className="divide-y divide-border">
        {phones.map((p) => (
          <li
            key={p.id}
            className="flex flex-wrap items-center gap-3 px-5 py-3"
            data-testid={`phone-app-device-${p.id}`}
          >
            <Smartphone aria-hidden className="size-5 shrink-0 text-fg-muted" />
            <div className="min-w-0 flex-1">
              <p className="font-medium">
                {p.device}{' '}
                <span className="text-xs font-normal text-fg-muted">
                  {PLATFORM[p.platform] ?? p.platform}
                  {p.appVersion ? ` · app ${p.appVersion}` : ''}
                </span>
              </p>
              <p className="text-xs text-fg-muted">
                Linked {p.added} · last used {p.lastUsed} · signs out {p.expires} unless used
              </p>
            </div>
            <button
              type="button"
              className={btn + ' text-danger'}
              disabled={pending}
              data-testid={`phone-app-revoke-${p.id}`}
              onClick={() => {
                if (
                  !confirm(
                    `Sign out “${p.device}”? The app on that phone stops working until you link it again.`,
                  )
                )
                  return;
                start(async () => {
                  setError(null);
                  try {
                    const r = await revoke(p.id);
                    if (!r.ok) setError(r.error);
                  } catch {
                    setError('Could not sign that phone out. Check your connection and try again.');
                  }
                });
              }}
            >
              Sign out this phone
            </button>
          </li>
        ))}
      </ul>
    </>
  );
}
