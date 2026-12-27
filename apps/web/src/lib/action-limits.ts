import 'server-only';
import { hitRateLimitSoft, type RateLimitRule } from '@nudgely/db';
import { waitText } from './auth-limits';
import { appPool } from './db';

/**
 * Limits on signed-in actions that cost money or call a paid service (test sends, AI previews,
 * data exports). Counted in the shared Postgres limiter; a limiter outage lets the action through.
 * Server-only: never export these from a 'use server' file.
 */
export const ACTION_LIMITS = {
  /** Test emails, per brand. */
  testEmail: { limit: 20, windowSeconds: 60 * 60 },
  /** Test SMS (paid per message), per brand. */
  testSms: { limit: 10, windowSeconds: 60 * 60 },
  /** Test RCS cards, per brand. */
  testRcs: { limit: 10, windowSeconds: 60 * 60 },
  /** Test notifications to one's own devices, per person. */
  testPush: { limit: 10, windowSeconds: 10 * 60 },
  /** "Try a question" on the AI assistant page, per person. */
  aiPreview: { limit: 30, windowSeconds: 60 * 60 },
  /** Personal data downloads (consent record, data access, form responses), per person. */
  dataExport: { limit: 60, windowSeconds: 60 * 60 },
} satisfies Record<string, RateLimitRule>;

export type ActionLimit = keyof typeof ACTION_LIMITS;

const MESSAGES: Record<ActionLimit, string> = {
  testEmail: 'You have sent a lot of test emails',
  testSms: 'You have sent a lot of test messages',
  testRcs: 'You have sent a lot of test messages',
  testPush: 'You have sent a lot of test notifications',
  aiPreview: 'You have tried a lot of questions',
  dataExport: 'You have downloaded a lot of files',
};

export function limitMessage(name: ActionLimit, seconds: number): string {
  return `${MESSAGES[name]}. Try again in ${waitText(seconds)}.`;
}

/** Counts one use. Returns null when allowed, else how long to wait and a message to show. */
export async function checkActionLimit(
  name: ActionLimit,
  key: string,
): Promise<{ seconds: number; message: string } | null> {
  const r = await hitRateLimitSoft(appPool(), `action:${name}`, key, ACTION_LIMITS[name], (err) =>
    console.error(
      JSON.stringify({
        event: 'action.rate_limit_unavailable',
        message: err instanceof Error ? err.message.slice(0, 200) : String(err),
      }),
    ),
  );
  return r.allowed
    ? null
    : { seconds: r.resetSeconds, message: limitMessage(name, r.resetSeconds) };
}

/** For route handlers: a 429 with Retry-After, or null when allowed. */
export async function actionLimitResponse(
  name: ActionLimit,
  key: string,
): Promise<Response | null> {
  const over = await checkActionLimit(name, key);
  if (!over) return null;
  return new Response(over.message, {
    status: 429,
    headers: {
      'content-type': 'text/plain; charset=utf-8',
      'retry-after': String(over.seconds),
      'cache-control': 'no-store',
    },
  });
}
