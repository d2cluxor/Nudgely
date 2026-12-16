import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { AuthForm } from '@/components/auth-form';
import { safeNext } from '@/lib/redirect';
import { getSession } from '@/lib/session';

export const metadata: Metadata = { title: 'Sign up' };

export default async function Page({
  searchParams,
}: {
  searchParams: Promise<{ next?: string | string[] }>;
}) {
  const next = safeNext((await searchParams).next);
  if (await getSession()) redirect(next);
  return (
    <AuthForm mode="signup" next={next} googleEnabled={Boolean(process.env.GOOGLE_CLIENT_ID)} />
  );
}
