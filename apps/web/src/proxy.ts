import { NextResponse, type NextRequest } from 'next/server';
import { EMBEDDED_PATH, ROUTE_HANDLER_PATH, webCsp } from '@/lib/security-headers';
import { PATH_HEADER } from '@/lib/view-as';

/**
 * A fresh Content-Security-Policy nonce for every page (Next reads it from the request's CSP
 * header and puts it on its own scripts). Pages are rendered per request (see app/layout.tsx),
 * so every page gets the nonce. API routes, built assets and public files are skipped, and so
 * are route handlers that set their own stricter policy (ROUTE_HANDLER_PATH).
 *
 * The embedded Shopify app (EMBEDDED_PATH) is the one page Shopify admin may frame: its policy
 * names Shopify admin and the shop from ?shop=, and the root layout loads App Bridge for it.
 */
export function proxy(request: NextRequest) {
  if (ROUTE_HANDLER_PATH.test(request.nextUrl.pathname)) {
    // Staff "view as brand" works on pages only; a route handler never sees a page path.
    if (!request.headers.has(PATH_HEADER)) return NextResponse.next();
    const stripped = new Headers(request.headers);
    stripped.delete(PATH_HEADER);
    return NextResponse.next({ request: { headers: stripped } });
  }
  const nonce = Buffer.from(crypto.randomUUID()).toString('base64');
  const embedded = EMBEDDED_PATH.test(request.nextUrl.pathname);
  const csp = webCsp({
    nonce,
    dev: process.env.NODE_ENV === 'development',
    ...(embedded ? { embeddedShop: request.nextUrl.searchParams.get('shop') } : {}),
  });
  const requestHeaders = new Headers(request.headers);
  requestHeaders.set('x-nonce', nonce);
  if (embedded) requestHeaders.set('x-nudgely-embedded', '1');
  else requestHeaders.delete('x-nudgely-embedded');
  requestHeaders.set('content-security-policy', csp);
  // The page path, for staff "view as brand" page-view logging (lib/session.ts).
  requestHeaders.set(PATH_HEADER, request.nextUrl.pathname);
  const response = NextResponse.next({ request: { headers: requestHeaders } });
  response.headers.set('content-security-policy', csp);
  return response;
}

export const config = {
  matcher: ['/((?!api/|_next/static|_next/image|.*\\.[A-Za-z0-9]+$).*)'],
};
