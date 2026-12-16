import Link from 'next/link';

/**
 * Auth form shell. Better Auth (email + Google, org plugin) is wired in Sprint 1 (doc 16, S1-1);
 * until then the form is visible but disabled so nobody mistakes it for a working login.
 */
export function AuthForm({ mode }: { mode: 'login' | 'signup' }) {
  const isLogin = mode === 'login';
  return (
    <>
      <h1 className="text-h2 font-semibold">{isLogin ? 'Log in' : 'Start your 14-day trial'}</h1>
      <p className="mt-1 text-fg-muted">{isLogin ? 'Welcome back.' : 'No card needed.'}</p>
      <form className="mt-6 space-y-4" aria-describedby="auth-status">
        <fieldset disabled className="space-y-4">
          {!isLogin && <Field id="name" label="Your name" type="text" autoComplete="name" />}
          <Field id="email" label="Work email" type="email" autoComplete="email" />
          <Field
            id="password"
            label="Password"
            type="password"
            autoComplete={isLogin ? 'current-password' : 'new-password'}
          />
          <button
            type="submit"
            className="min-h-11 w-full rounded-md bg-primary font-semibold text-primary-fg hover:bg-primary-hover disabled:opacity-60"
          >
            {isLogin ? 'Log in' : 'Create account'}
          </button>
          <button
            type="button"
            className="min-h-11 w-full rounded-md border border-border-input font-medium disabled:opacity-60"
          >
            Continue with Google
          </button>
        </fieldset>
        <p id="auth-status" role="status" className="rounded-md bg-info-bg p-3 text-sm text-info">
          Sign-in is not connected yet. It arrives in Sprint 1.
        </p>
      </form>
      <p className="mt-6 text-center text-sm text-fg-muted">
        {isLogin ? 'New to Nudgely? ' : 'Already have an account? '}
        <Link
          className="font-medium text-primary underline-offset-2 hover:underline"
          href={isLogin ? '/signup' : '/login'}
        >
          {isLogin ? 'Start a free trial' : 'Log in'}
        </Link>
      </p>
      <p className="mt-2 text-center text-sm">
        <Link className="text-fg-muted underline underline-offset-2" href="/w/demo">
          Preview the app shell
        </Link>
      </p>
    </>
  );
}

function Field({
  id,
  label,
  type,
  autoComplete,
}: {
  id: string;
  label: string;
  type: string;
  autoComplete: string;
}) {
  return (
    <div>
      <label htmlFor={id} className="block text-sm font-medium">
        {label}
      </label>
      <input
        id={id}
        name={id}
        type={type}
        autoComplete={autoComplete}
        required
        className="mt-1 block min-h-11 w-full rounded-md border border-border-input bg-bg px-3 shadow-xs disabled:bg-surface-2"
      />
    </div>
  );
}
