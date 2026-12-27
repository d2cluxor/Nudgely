import 'server-only';
import { betterAuth } from 'better-auth';
import { nextCookies } from 'better-auth/next-js';
import { APIError, createAuthMiddleware } from 'better-auth/api';
import { hitRateLimitSoft, type RateLimitRule } from '@nudgely/db';
import { haveIBeenPwned } from 'better-auth/plugins/haveibeenpwned';
import { twoFactor } from 'better-auth/plugins/two-factor';
import {
  AUTH_DEFAULT_RULE,
  AUTH_IP_RULES,
  AUTH_KEY_RULES,
  PASSWORD_RESET_PATHS,
  authLimiterKey,
  normalEmail,
  tooManyMessage,
} from './auth-limits';
import { clientIp } from './client-ip';
import { authPool } from './db';
import { resetPasswordEmail, verifyEmail } from './emails';
import { mailer } from './mailer';

/**
 * Better Auth (doc 10 §5). Identity only: workspaces, members and invitations are our own tables
 * and services (@nudgely/db), not the organization plugin, so tenant rows stay under our RLS rules.
 * Better Auth's models map onto public.users and the auth_* tables from db/migrations/013_auth.sql.
 */
const isProd = process.env.NODE_ENV === 'production';
/** APP_ENV defaults to production; test and staging runs set it explicitly. */
const appEnvIsProduction = (process.env.APP_ENV ?? 'production') === 'production';

const google =
  process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET
    ? {
        google: {
          clientId: process.env.GOOGLE_CLIENT_ID,
          clientSecret: process.env.GOOGLE_CLIENT_SECRET,
        },
      }
    : {};

/** Paths where a session is created only after a correct authenticator or backup code. */
const MFA_PATHS = new Set([
  '/two-factor/verify-totp',
  '/two-factor/verify-backup-code',
  '/two-factor/verify-otp',
]);

/** Paths after which every linked phone of the user is signed out. */
const PHONE_SIGNOUT_PATHS = new Set([
  '/change-password',
  '/revoke-sessions',
  '/revoke-other-sessions',
]);

async function signOutPhones(userId: string) {
  await authPool().query(`delete from mobile_sessions where user_id = $1`, [userId]);
}

/**
 * Sign-in, sign-up and email limits (lib/auth-limits.ts), on in production. AUTH_RATE_LIMIT=off
 * turns them off, for example for end-to-end test runs that sign in many times from one address;
 * it is ignored when APP_ENV is production (the default), so a stray setting cannot open sign-in.
 */
const rateLimitsOn =
  isProd &&
  !(
    process.env.AUTH_RATE_LIMIT === 'off' && (process.env.APP_ENV ?? 'production') !== 'production'
  );

const reportLimiterError = (err: unknown) =>
  console.error(
    JSON.stringify({
      event: 'auth.rate_limit_unavailable',
      message: err instanceof Error ? err.message.slice(0, 200) : String(err),
    }),
  );

/** One hit on the shared limiter; throws a 429 for Better Auth to send when over the rule. */
async function limitOrThrow(scope: string, key: string, rule: RateLimitRule) {
  const r = await hitRateLimitSoft(authPool(), scope, key, rule, reportLimiterError);
  if (!r.allowed) throw tooMany(r.resetSeconds);
}

function tooMany(seconds: number) {
  return new APIError(
    'TOO_MANY_REQUESTS',
    { code: 'TOO_MANY_REQUESTS', message: tooManyMessage(seconds) },
    { 'retry-after': String(seconds), 'x-retry-after': String(seconds) },
  );
}

function createAuth() {
  return betterAuth({
    appName: 'Nudgely',
    database: authPool(),
    secret: process.env.BETTER_AUTH_SECRET,
    baseURL: process.env.BETTER_AUTH_URL,

    emailAndPassword: {
      enabled: true,
      minPasswordLength: 12, // ASVS V2.1: 12–128, no composition rules
      maxPasswordLength: 128,
      resetPasswordTokenExpiresIn: 30 * 60,
      revokeSessionsOnPasswordReset: true,
      // Verification is required before connecting WhatsApp or sending (doc 10 §5.1), not to sign in.
      requireEmailVerification: false,
      sendResetPassword: ({ user, url }) =>
        mailer().send(resetPasswordEmail({ to: user.email, url })),
      // Linked phones (Settings → Phone app) are signed out too.
      onPasswordReset: async ({ user }) => {
        await signOutPhones(user.id);
      },
    },
    emailVerification: {
      sendOnSignUp: true,
      sendVerificationEmail: ({ user, url }) => mailer().send(verifyEmail({ to: user.email, url })),
    },
    socialProviders: google,

    user: {
      modelName: 'users',
      fields: {
        emailVerified: 'email_verified',
        image: 'image_url',
        createdAt: 'created_at',
        updatedAt: 'updated_at',
      },
    },
    session: {
      modelName: 'auth_sessions',
      fields: {
        userId: 'user_id',
        expiresAt: 'expires_at',
        ipAddress: 'ip_address',
        userAgent: 'user_agent',
        createdAt: 'created_at',
        updatedAt: 'updated_at',
      },
      expiresIn: 12 * 60 * 60, // 12 h idle timeout (doc 10 §5.2); sliding
      updateAge: 60 * 60,
    },
    account: {
      modelName: 'auth_accounts',
      encryptOAuthTokens: true,
      fields: {
        userId: 'user_id',
        accountId: 'account_id',
        providerId: 'provider_id',
        accessToken: 'access_token',
        refreshToken: 'refresh_token',
        idToken: 'id_token',
        accessTokenExpiresAt: 'access_token_expires_at',
        refreshTokenExpiresAt: 'refresh_token_expires_at',
        createdAt: 'created_at',
        updatedAt: 'updated_at',
      },
    },
    verification: {
      modelName: 'auth_verifications',
      fields: { expiresAt: 'expires_at', createdAt: 'created_at', updatedAt: 'updated_at' },
    },

    advanced: {
      database: { generateId: 'uuid' },
      // Behind our nginx, X-Real-IP is the caller's address (see lib/client-ip.ts). A forwarded
      // list with more than one entry is ignored by Better Auth, so a made-up one cannot be used.
      ipAddress: {
        ipAddressHeaders: [
          ...(process.env.CLIENT_IP_HEADER ? [process.env.CLIENT_IP_HEADER] : []),
          'x-real-ip',
          'x-forwarded-for',
        ],
      },
      useSecureCookies: isProd,
      cookiePrefix: 'nudgely',
    },
    telemetry: { enabled: false },
    rateLimit: {
      enabled: rateLimitsOn,
      ...AUTH_DEFAULT_RULE,
      customRules: AUTH_IP_RULES,
      // Counted in Postgres (migration 079) so every web server shares one count.
      customStorage: {
        consume: async (key, rule) => {
          const counted = authLimiterKey(key, appEnvIsProduction);
          if (!counted) return { allowed: true, retryAfter: null };
          const r = await hitRateLimitSoft(
            authPool(),
            'auth',
            counted,
            { limit: rule.max, windowSeconds: rule.window },
            reportLimiterError,
          );
          return { allowed: r.allowed, retryAfter: r.allowed ? null : r.resetSeconds };
        },
      },
    },
    hooks: {
      // Per email address and per pending sign-in (the per-address limits above cannot see these).
      before: createAuthMiddleware(async (ctx) => {
        if (!rateLimitsOn) return;
        const path = ctx.path ?? '';
        if (path === '/sign-in/email') {
          const email = normalEmail((ctx.body as { email?: unknown } | undefined)?.email);
          if (!email) return;
          // Counted before the password is checked, so parallel guesses all count.
          const ip = ctx.headers ? clientIp(ctx.headers) : null;
          await limitOrThrow(
            'auth-signin-email-ip',
            `${email}|${ip ?? 'unknown'}`,
            AUTH_KEY_RULES.signInEmailAddress,
          );
          await limitOrThrow('auth-signin-email', email, AUTH_KEY_RULES.signInEmail);
          return;
        }
        if (PASSWORD_RESET_PATHS.has(path) || path === '/send-verification-email') {
          const email = normalEmail((ctx.body as { email?: unknown } | undefined)?.email);
          if (!email) return;
          const reset = PASSWORD_RESET_PATHS.has(path);
          await limitOrThrow(
            reset ? 'auth-reset-email' : 'auth-verify-email',
            email,
            reset ? AUTH_KEY_RULES.resetEmail : AUTH_KEY_RULES.verifyEmail,
          );
          return;
        }
        if (MFA_PATHS.has(path)) {
          // The pending sign-in's cookie, or the signed-in session when turning two-step on.
          const pending =
            ctx.getCookie(ctx.context.createAuthCookie('two_factor').name) ??
            ctx.getCookie(ctx.context.authCookies.sessionToken.name);
          if (pending) await limitOrThrow('auth-2fa', pending, AUTH_KEY_RULES.twoFactor);
        }
      }),
      // A session born from a code (sign-in step or turning two-step on) counts as verified for
      // the platform console, so staff are not asked twice (see lib/mfa.ts).
      after: createAuthMiddleware(async (ctx) => {
        // Changing the password or "sign out everywhere" also signs out linked phones.
        if (PHONE_SIGNOUT_PATHS.has(ctx.path ?? '')) {
          const userId = ctx.context.session?.user.id;
          if (userId) await signOutPhones(userId);
          return;
        }
        if (!MFA_PATHS.has(ctx.path ?? '')) return;
        const token = ctx.context.newSession?.session.token;
        if (token)
          await authPool().query(
            `update auth_sessions set mfa_verified_at = now() where token = $1`,
            [token],
          );
      }),
    },
    plugins: [
      // Breached-password check (k-anonymity range API). Off only where outbound calls are impossible.
      ...(process.env.AUTH_DISABLE_PWNED_CHECK === '1' ? [] : [haveIBeenPwned()]),
      // Authenticator-app codes (RFC 6238) with backup codes. Secrets are encrypted by Better Auth.
      twoFactor({
        issuer: 'Nudgely',
        trustDeviceMaxAge: 30 * 24 * 60 * 60,
        allowPasswordless: true, // Google-only users can turn it on too
        schema: {
          user: { fields: { twoFactorEnabled: 'two_factor_enabled' } },
          twoFactor: {
            modelName: 'auth_two_factors',
            fields: {
              backupCodes: 'backup_codes',
              userId: 'user_id',
              failedVerificationCount: 'failed_verification_count',
              lockedUntil: 'locked_until',
            },
          },
        },
      }),
      nextCookies(), // must stay last
    ],
  });
}

let instance: ReturnType<typeof createAuth> | undefined;

/** Created on first use, so builds and imports never need a database. */
export function getAuth() {
  instance ??= createAuth();
  return instance;
}

export type Session = ReturnType<typeof createAuth>['$Infer']['Session'];
