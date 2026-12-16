'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { authClient } from '@/lib/auth-client';
import { Field } from './field';

/** Email + password and Google sign-in (doc 10 §5.1). */
export function AuthForm({
  mode,
  next,
  googleEnabled,
}: {
  mode: 'login' | 'signup';
  next: string;
  googleEnabled: boolean;
}) {
  const isLogin = mode === 'login';
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  async function onSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const email = String(form.get('email') ?? '');
    const password = String(form.get('password') ?? '');
    setPending(true);
    setError(null);
    const { error } = isLogin
      ? await authClient.signIn.email({ email, password })
      : await authClient.signUp.email({ email, password, name: String(form.get('name') ?? '') });
    setPending(false);
    if (error) {
      setError(error.message ?? 'Something went wrong. Try again.');
      return;
    }
    router.push(next);
    router.refresh();
  }

  async function google() {
    setPending(true);
    await authClient.signIn.social({ provider: 'google', callbackURL: next });
  }

  const otherHref = `${isLogin ? '/signup' : '/login'}${next !== '/workspaces' ? `?next=${encodeURIComponent(next)}` : ''}`;

  return (
    <>
      <h1 className="text-h2 font-semibold">{isLogin ? 'Log in' : 'Start your 14-day trial'}</h1>
      <p className="mt-1 text-fg-muted">{isLogin ? 'Welcome back.' : 'No card needed.'}</p>
      <form className="mt-6 space-y-4" onSubmit={onSubmit} noValidate={false}>
        {!isLogin && <Field id="name" label="Your name" type="text" autoComplete="name" />}
        <Field id="email" label="Work email" type="email" autoComplete="email" />
        <Field
          id="password"
          label="Password"
          type="password"
          autoComplete={isLogin ? 'current-password' : 'new-password'}
          minLength={isLogin ? undefined : 12}
          maxLength={128}
          hint={isLogin ? undefined : 'At least 12 characters. A short phrase works well.'}
        />
        {error ? (
          <p role="alert" className="rounded-md bg-danger-bg p-3 text-sm text-danger">
            {error}
          </p>
        ) : null}
        <button
          type="submit"
          disabled={pending}
          className="min-h-11 w-full rounded-md bg-primary font-semibold text-primary-fg hover:bg-primary-hover disabled:opacity-60"
        >
          {pending ? 'Please wait…' : isLogin ? 'Log in' : 'Create account'}
        </button>
      </form>
      {googleEnabled ? (
        <button
          type="button"
          onClick={google}
          disabled={pending}
          className="mt-3 min-h-11 w-full rounded-md border border-border-input font-medium hover:bg-surface-2 disabled:opacity-60"
        >
          Continue with Google
        </button>
      ) : null}
      <p className="mt-6 text-center text-sm text-fg-muted">
        {isLogin ? 'New to Nudgely? ' : 'Already have an account? '}
        <Link
          className="font-medium text-primary underline-offset-2 hover:underline"
          href={otherHref}
        >
          {isLogin ? 'Start a free trial' : 'Log in'}
        </Link>
      </p>
    </>
  );
}
