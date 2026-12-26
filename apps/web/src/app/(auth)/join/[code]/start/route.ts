import { NextResponse, type NextRequest } from 'next/server';
import { cleanPartnerCode } from '@nudgely/core';
import { REF_COOKIE, REF_MAX_AGE } from '@/lib/referral';

/** Remembers the agency code, then sends the visitor to sign up (or on to their workspaces). */
export function GET(req: NextRequest, { params }: { params: Promise<{ code: string }> }) {
  return params.then(({ code }) => {
    const clean = cleanPartnerCode(code);
    const res = NextResponse.redirect(new URL('/signup?next=/workspaces', req.url));
    if (clean)
      res.cookies.set(REF_COOKIE, clean, {
        httpOnly: true,
        sameSite: 'lax',
        secure: req.nextUrl.protocol === 'https:',
        maxAge: REF_MAX_AGE,
        path: '/',
      });
    return res;
  });
}
