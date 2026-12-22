import 'server-only';

/**
 * Email verification gate (doc 10 §5.1): an unverified user can sign in and look around, but
 * cannot connect WhatsApp or a payment gateway, send a campaign, turn on a journey or reply to
 * customers. On in production (system email must be configured there anyway); off in local runs.
 * AUTH_REQUIRE_EMAIL_VERIFICATION=1 or 0 overrides either way.
 */
export function verificationEnforced(): boolean {
  const v = process.env.AUTH_REQUIRE_EMAIL_VERIFICATION;
  if (v === '1') return true;
  if (v === '0') return false;
  return process.env.NODE_ENV === 'production';
}

export function needsVerification(user: { emailVerified?: boolean | null }): boolean {
  return verificationEnforced() && !user.emailVerified;
}

export const VERIFY_FIRST =
  'Verify your email address first: open the link we emailed you, or send a new one from the banner at the top of the page.';
