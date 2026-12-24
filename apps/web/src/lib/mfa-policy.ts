/**
 * Staff must use two-step sign-in. PLATFORM_STAFF_2FA=off switches it off for local work and
 * automated tests only: it is ignored in production unless APP_ENV=test.
 */
export function staffMfaRequired(env: Record<string, string | undefined> = process.env): boolean {
  if (env.PLATFORM_STAFF_2FA !== 'off') return true;
  const localOrTest = env.NODE_ENV !== 'production' || env.APP_ENV === 'test';
  return !localOrTest;
}
