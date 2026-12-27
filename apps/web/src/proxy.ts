import { NextResponse, type NextRequest } from 'next/server';
import { ROUTE_HANDLER_PATH, webCsp } from '@/lib/security-headers';

/**
 * A fresh Content-Security-Policy nonce for every page (Next reads it from the request's CSP
 * header and puts it on its own scripts). Pages are rendered per request (see app/layout.tsx),
 * so every page gets the nonce. API routes, built assets and public files are skipped, and so
 * are route handlers that set their own stricter policy (ROUTE_HANDLER_PATH).
 */
export function proxy(request: NextRequest) {
  if (ROUTE_HANDLER_PATH.test(request.nextUrl.pathname)) return NextResponse.next();
  const nonce = Buffer.from(crypto.randomUUID()).toString('base64');
  const csp = webCsp({ nonce, dev: process.env.NODE_ENV === 'development' });
  const requestHeaders = new Headers(request.headers);
  requestHeaders.set('x-nonce', nonce);
  requestHeaders.set('content-security-policy', csp);
  const response = NextResponse.next({ request: { headers: requestHeaders } });
  response.headers.set('content-security-policy', csp);
  return response;
}

export const config = {
  matcher: ['/((?!api/|_next/static|_next/image|.*\\.[A-Za-z0-9]+$).*)'],
};
