'use client';

import { useRouter } from 'next/navigation';
import { useActionState, useState } from 'react';
import QRCode from 'qrcode';
import { authClient } from '@/lib/auth-client';

const input =
  'mt-1 block min-h-11 w-full rounded-md border border-border-input bg-bg px-3 shadow-xs';
const primary =
  'min-h-11 w-full rounded-md bg-primary font-semibold text-primary-fg hover:bg-primary-hover disabled:opacity-60';
const secondary =
  'min-h-11 w-full rounded-md border border-border-input font-medium hover:bg-surface-2 disabled:opacity-60';

function ErrorText({ error }: { error: string | null }) {
  return error ? (
    <p role="alert" className="rounded-md bg-danger-bg p-3 text-sm text-danger">
      {error}
    </p>
  ) : null;
}

/** The base32 secret inside an otpauth:// URI, for typing in by hand. */
function secretOf(uri: string): string {
  try {
    return (new URL(uri).searchParams.get('secret') ?? '').replace(/(.{4})/g, '$1 ').trim();
  } catch {
    return '';
  }
}

function BackupCodes({ codes }: { codes: string[] }) {
  return (
    <div className="space-y-2" data-testid="backup-codes">
      <p className="text-sm font-medium">Backup codes</p>
      <p className="text-sm text-fg-muted">
        Each works once if you lose your phone. Save them somewhere safe, like a password manager.
        They are not shown again.
      </p>
      <ul className="grid grid-cols-2 gap-1 rounded-md bg-surface-2 p-3 font-mono text-sm">
        {codes.map((c) => (
          <li key={c}>{c}</li>
        ))}
      </ul>
      <button
        type="button"
        className={secondary}
        onClick={() => navigator.clipboard?.writeText(codes.join('\n'))}
      >
        Copy codes
      </button>
    </div>
  );
}

/** Turn two-step sign-in on: password → scan QR → confirm a code → backup codes. */
export function EnableTwoFactor({ done }: { done: string }) {
  const router = useRouter();
  const [step, setStep] = useState<'password' | 'scan' | 'codes'>('password');
  const [qr, setQr] = useState('');
  const [secret, setSecret] = useState('');
  const [codes, setCodes] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  async function start(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const password = String(new FormData(e.currentTarget).get('password') ?? '');
    setPending(true);
    setError(null);
    const { data, error } = await authClient.twoFactor.enable({
      password,
      issuer: 'Nudgely',
      method: 'totp',
    });
    setPending(false);
    if (error || !data || !('totpURI' in data)) {
      setError(error?.message ?? 'Could not start. Check your password.');
      return;
    }
    setQr(await QRCode.toDataURL(data.totpURI, { margin: 1, width: 200 }));
    setSecret(secretOf(data.totpURI));
    setCodes(data.backupCodes);
    setStep('scan');
  }

  async function confirm(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const code = String(new FormData(e.currentTarget).get('code') ?? '').replace(/\s+/g, '');
    setPending(true);
    setError(null);
    const { error } = await authClient.twoFactor.verifyTotp({ code });
    setPending(false);
    if (error) {
      setError('That code did not work. Use the newest code in the app and try again.');
      return;
    }
    setStep('codes');
  }

  if (step === 'password')
    return (
      <form onSubmit={start} className="space-y-4" data-testid="enable-2fa">
        <div>
          <label htmlFor="password" className="block text-sm font-medium">
            Your password
          </label>
          <input
            id="password"
            name="password"
            type="password"
            autoComplete="current-password"
            required
            className={input}
          />
        </div>
        <ErrorText error={error} />
        <button type="submit" disabled={pending} className={primary}>
          {pending ? 'Please wait…' : 'Turn on two-step sign-in'}
        </button>
      </form>
    );

  if (step === 'scan')
    return (
      <form onSubmit={confirm} className="space-y-4">
        <ol className="list-decimal space-y-1 pl-5 text-sm text-fg-muted">
          <li>Open Google Authenticator, Microsoft Authenticator or any authenticator app.</li>
          <li>Scan this code, or type the key below.</li>
          <li>Enter the 6-digit code the app shows.</li>
        </ol>
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src={qr}
          alt="QR code for your authenticator app"
          width={200}
          height={200}
          className="mx-auto rounded-md border border-border"
        />
        <p className="break-all text-center font-mono text-xs" data-testid="totp-secret">
          {secret}
        </p>
        <div>
          <label htmlFor="code" className="block text-sm font-medium">
            6-digit code
          </label>
          <input
            id="code"
            name="code"
            inputMode="numeric"
            autoComplete="one-time-code"
            pattern="[0-9 ]{6,7}"
            required
            className={input}
          />
        </div>
        <ErrorText error={error} />
        <button type="submit" disabled={pending} className={primary}>
          {pending ? 'Checking…' : 'Confirm'}
        </button>
      </form>
    );

  return (
    <div className="space-y-4">
      <p role="status" className="rounded-md bg-success-bg p-3 text-sm text-success">
        Two-step sign-in is on.
      </p>
      <BackupCodes codes={codes} />
      <button
        type="button"
        className={primary}
        onClick={() => {
          router.push(done);
          router.refresh();
        }}
      >
        I saved my codes
      </button>
    </div>
  );
}

/** Turn off, or replace backup codes. Both need the password. */
export function ManageTwoFactor({ canDisable }: { canDisable: boolean }) {
  const router = useRouter();
  const [codes, setCodes] = useState<string[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  async function act(kind: 'codes' | 'disable', form: HTMLFormElement) {
    const password = String(new FormData(form).get('password') ?? '');
    if (!password) {
      setError('Enter your password first.');
      return;
    }
    setPending(true);
    setError(null);
    if (kind === 'codes') {
      const { data, error } = await authClient.twoFactor.generateBackupCodes({ password });
      setPending(false);
      if (error || !data) setError(error?.message ?? 'Could not make new codes.');
      else setCodes(data.backupCodes);
      return;
    }
    const { error } = await authClient.twoFactor.disable({ password });
    setPending(false);
    if (error) setError(error.message ?? 'Could not turn it off.');
    else router.refresh();
  }

  return (
    <form className="space-y-3" onSubmit={(e) => e.preventDefault()}>
      <div>
        <label htmlFor="password" className="block text-sm font-medium">
          Your password
        </label>
        <input
          id="password"
          name="password"
          type="password"
          autoComplete="current-password"
          className={input}
        />
      </div>
      <ErrorText error={error} />
      <button
        type="button"
        disabled={pending}
        className={secondary}
        onClick={(e) => act('codes', e.currentTarget.form!)}
      >
        Make new backup codes
      </button>
      {canDisable ? (
        <button
          type="button"
          disabled={pending}
          className={`${secondary} text-danger`}
          onClick={(e) => act('disable', e.currentTarget.form!)}
        >
          Turn off two-step sign-in
        </button>
      ) : (
        <p className="text-xs text-fg-muted">Nudgely team members must keep two-step sign-in on.</p>
      )}
      {codes ? <BackupCodes codes={codes} /> : null}
    </form>
  );
}

type CodeState = { error: string | null };

/** Code box for the console check (server action) . */
export function ConfirmCodeForm({
  action,
}: {
  action: (prev: CodeState, form: FormData) => Promise<CodeState>;
}) {
  const [state, formAction, pending] = useActionState(action, { error: null });
  return (
    <form action={formAction} className="space-y-4" data-testid="confirm-code">
      <div>
        <label htmlFor="code" className="block text-sm font-medium">
          Code from your authenticator app
        </label>
        <input
          id="code"
          name="code"
          autoComplete="one-time-code"
          required
          autoFocus
          className={input}
        />
        <p className="mt-1 text-xs text-fg-muted">Lost your phone? Enter a backup code instead.</p>
      </div>
      <ErrorText error={state.error} />
      <button type="submit" disabled={pending} className={primary}>
        {pending ? 'Checking…' : 'Continue'}
      </button>
    </form>
  );
}
