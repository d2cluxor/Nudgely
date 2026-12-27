import { toNextJsHandler } from 'better-auth/next-js';
import { getAuth } from '@/lib/auth';
import { withRetryAfter } from '@/lib/auth-limits';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = async (request: Request) =>
  withRetryAfter(await toNextJsHandler(getAuth()).GET(request));
export const POST = async (request: Request) =>
  withRetryAfter(await toNextJsHandler(getAuth()).POST(request));
