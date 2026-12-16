import 'server-only';
import { betterAuth } from 'better-auth';
import { nextCookies } from 'better-auth/next-js';
import { haveIBeenPwned } from 'better-auth/plugins/haveibeenpwned';
import { authPool } from './db';

/**
 * Better Auth (doc 10 §5). Identity only: workspaces, members and invitations are our own tables
 * and services (@nudgely/db), not the organization plugin, so tenant rows stay under our RLS rules.
 * Better Auth's models map onto public.users and the auth_* tables from db/migrations/013_auth.sql.
 */
const isProd = process.env.NODE_ENV === 'production';

/** Placeholder until the email adapter lands: prints links in dev, refuses to fake it in prod. */
async function deliverAuthEmail(kind: string, to: string, url: string) {
  if (isProd) throw new Error(`Email delivery for ${kind} is not configured`);
  console.info(`[auth:${kind}] to=${to} ${url}`);
}

const google =
  process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET
    ? {
        google: {
          clientId: process.env.GOOGLE_CLIENT_ID,
          clientSecret: process.env.GOOGLE_CLIENT_SECRET,
        },
      }
    : {};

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
      sendResetPassword: ({ user, url }) => deliverAuthEmail('reset-password', user.email, url),
    },
    emailVerification: {
      sendOnSignUp: true,
      sendVerificationEmail: ({ user, url }) => deliverAuthEmail('verify-email', user.email, url),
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
      useSecureCookies: isProd,
      cookiePrefix: 'nudgely',
    },
    telemetry: { enabled: false },
    plugins: [
      // Breached-password check (k-anonymity range API). Off only where outbound calls are impossible.
      ...(process.env.AUTH_DISABLE_PWNED_CHECK === '1' ? [] : [haveIBeenPwned()]),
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
