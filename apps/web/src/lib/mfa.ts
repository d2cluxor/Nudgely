import 'server-only';
import { headers } from 'next/headers';
import { authPool } from './db';
import { getAuth } from './auth';
import { getSession } from './session';
export { staffMfaRequired } from './mfa-policy';

/** How long one code unlocks the platform console in a session. */
export const CONSOLE_MFA_HOURS = 12;
/** Wrong console codes before the session is signed out. */
export const CONSOLE_MFA_MAX_FAILURES = 5;

export interface MfaState {
  enabled: boolean;
  /** This session proved a code within CONSOLE_MFA_HOURS. */
  sessionFresh: boolean;
}

export async function mfaState(): Promise<MfaState | null> {
  const s = await getSession();
  if (!s) return null;
  const r = await authPool().query<{ enabled: boolean; fresh: boolean }>(
    `select u.two_factor_enabled as enabled,
            coalesce(a.mfa_verified_at > now() - make_interval(hours => $3), false) as fresh
       from users u left join auth_sessions a on a.token = $2 and a.user_id = u.id
      where u.id = $1`,
    [s.user.id, s.session.token, CONSOLE_MFA_HOURS],
  );
  const row = r.rows[0];
  return row ? { enabled: row.enabled, sessionFresh: row.enabled && row.fresh } : null;
}

export type ConfirmResult = { ok: true } | { ok: false; error: string; signedOut?: boolean };

/**
 * Check a code for the signed-in user and mark this session as verified. Accepts a 6-digit
 * authenticator code or a backup code. Five wrong codes sign the session out.
 */
export async function confirmSessionCode(raw: string): Promise<ConfirmResult> {
  const s = await getSession();
  if (!s) return { ok: false, error: 'Please sign in again.', signedOut: true };
  const code = raw.replace(/\s+/g, '');
  if (!code) return { ok: false, error: 'Enter the code from your authenticator app.' };
  const h = await headers();
  const auth = getAuth();
  let ok: boolean;
  try {
    if (/^\d{6}$/.test(code)) await auth.api.verifyTOTP({ body: { code }, headers: h });
    else await auth.api.verifyBackupCode({ body: { code }, headers: h });
    ok = true;
  } catch {
    ok = false;
  }
  if (ok) {
    await authPool().query(
      `update auth_sessions set mfa_verified_at = now(), mfa_failures = 0 where token = $1`,
      [s.session.token],
    );
    return { ok: true };
  }
  const r = await authPool().query<{ mfa_failures: number }>(
    `update auth_sessions set mfa_failures = mfa_failures + 1 where token = $1 returning mfa_failures`,
    [s.session.token],
  );
  if ((r.rows[0]?.mfa_failures ?? CONSOLE_MFA_MAX_FAILURES) >= CONSOLE_MFA_MAX_FAILURES) {
    await authPool().query(`delete from auth_sessions where token = $1`, [s.session.token]);
    return { ok: false, error: 'Too many wrong codes. You have been signed out.', signedOut: true };
  }
  return {
    ok: false,
    error: 'That code did not work. Check the time on your phone and try again.',
  };
}
