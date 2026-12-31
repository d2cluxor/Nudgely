/**
 * Security headers for the web app. Kept free of app imports so next.config.ts can load it.
 *
 * Pages get a per-request nonce Content-Security-Policy from src/proxy.ts (webCsp below); every
 * response also gets the static headers from next.config.ts (webStaticHeaders below).
 */

/** Meta's JavaScript SDK (WhatsApp Embedded Signup) and the Facebook pages it talks to. */
const META_SDK = 'https://connect.facebook.net';
const FACEBOOK = 'https://*.facebook.com';

/**
 * Where a <form> may send the browser. Chrome also checks every redirect after a form is sent,
 * so this lists the places our own form endpoints redirect to: Shopify's app install screen
 * (the "Connect Shopify" form → /api/shopify/install → the shop's admin) and the payment page of
 * Nudgely's own billing gateway, Razorpay or Cashfree (a billing form before the page has finished
 * loading).
 */
const FORM_TARGETS = [
  "'self'",
  'https://*.myshopify.com',
  'https://*.shopify.com',
  'https://*.razorpay.com',
  'https://rzp.io',
  'https://*.cashfree.com',
];

/**
 * The embedded Shopify app (opened inside Shopify admin). It is the only page that may be framed,
 * and only by Shopify admin and the shop it was opened for; everything else keeps
 * frame-ancestors 'none' and X-Frame-Options DENY.
 */
export const EMBEDDED_PATH = /^\/shopify\/app(?:\/|$)/;
/** next.config.ts header source: every path except the embedded app gets X-Frame-Options DENY. */
export const FRAME_DENY_SOURCE = '/((?!shopify/app(?:/|$)).*)';
/** Shopify App Bridge, loaded from Shopify's CDN as Shopify requires. */
export const APP_BRIDGE_SRC = 'https://cdn.shopify.com/shopifycloud/app-bridge.js';
const SHOPIFY_ADMIN = 'https://admin.shopify.com';
const SHOP_RE = /^[a-z0-9][a-z0-9-]{0,60}\.myshopify\.com$/;

export function webCsp({
  nonce,
  dev,
  embeddedShop,
}: {
  nonce: string;
  dev: boolean;
  /**
   * Only for EMBEDDED_PATH: the shop from the request (?shop=). undefined = a normal page.
   * null or an invalid shop: Shopify admin alone may frame it.
   */
  embeddedShop?: string | null;
}): string {
  const embedded = embeddedShop !== undefined;
  const shop = embeddedShop && SHOP_RE.test(embeddedShop) ? `https://${embeddedShop}` : null;
  const directives: Record<string, string[]> = {
    'default-src': ["'self'"],
    // Next's scripts carry the nonce; 'strict-dynamic' lets them load their own chunks and Meta's
    // SDK. 'self' and the SDK host only matter to old browsers without 'strict-dynamic'.
    // React needs eval only in development (error overlays), never in production.
    'script-src': [
      "'self'",
      `'nonce-${nonce}'`,
      "'strict-dynamic'",
      META_SDK,
      ...(embedded ? ['https://cdn.shopify.com'] : []),
      ...(dev ? ["'unsafe-eval'"] : []),
    ],
    // Server-rendered style="" attributes cannot carry a nonce.
    'style-src': ["'self'", "'unsafe-inline'"],
    // Product photos, template header images and ad thumbnails come from any https host the
    // brand uses (Shopify CDN, their own site, Meta's CDN); QR codes are data: URLs; picked files
    // are previewed as blob: URLs.
    'img-src': ["'self'", 'data:', 'blob:', 'https:'],
    // Inbox voice notes and videos (our media route), call audio, previews of picked files.
    'media-src': ["'self'", 'data:', 'blob:', 'https:'],
    'font-src': ["'self'", 'data:'],
    // Our own API and server actions; Meta's SDK calls facebook.com during Embedded Signup.
    // WebRTC calling (lib/webrtc.ts) and web push are not covered by connect-src.
    'connect-src': [
      "'self'",
      FACEBOOK,
      META_SDK,
      ...(embedded ? ['https://cdn.shopify.com', SHOPIFY_ADMIN] : []),
      ...(dev ? ['ws:', 'wss:'] : []),
    ],
    // Meta's SDK may open hidden helper frames on facebook.com.
    'frame-src': ["'self'", FACEBOOK],
    'worker-src': ["'self'"],
    'manifest-src': ["'self'"],
    'object-src': ["'none'"],
    'base-uri': ["'self'"],
    'form-action': FORM_TARGETS,
    'frame-ancestors': embedded ? [...(shop ? [shop] : []), SHOPIFY_ADMIN] : ["'none'"],
  };
  return Object.entries(directives)
    .map(([k, v]) => `${k} ${v.join(' ')}`)
    .join('; ');
}

export interface HeaderRule {
  source: string;
  headers: { key: string; value: string }[];
}

export function webStaticHeaders(prod: boolean): HeaderRule[] {
  return [
    {
      // Not on the embedded Shopify app: Shopify admin frames it (its CSP frame-ancestors says
      // exactly who may).
      source: FRAME_DENY_SOURCE,
      headers: [{ key: 'X-Frame-Options', value: 'DENY' }],
    },
    {
      source: '/:path*',
      headers: [
        { key: 'X-Content-Type-Options', value: 'nosniff' },
        { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
        { key: 'Permissions-Policy', value: 'camera=(), microphone=(self), geolocation=()' },
        // Meta's Embedded Signup pop-up answers through window.opener.postMessage, so pop-ups
        // we open keep their link back to us; nothing else may share our window.
        { key: 'Cross-Origin-Opener-Policy', value: 'same-origin-allow-popups' },
        { key: 'X-DNS-Prefetch-Control', value: 'off' },
        ...(prod
          ? [{ key: 'Strict-Transport-Security', value: 'max-age=63072000; includeSubDomains' }]
          : []),
      ],
    },
    {
      // The service worker must always be fresh, and may only run our own scripts.
      source: '/sw.js',
      headers: [
        { key: 'Content-Type', value: 'application/javascript; charset=utf-8' },
        { key: 'Cache-Control', value: 'no-cache, no-store, must-revalidate' },
        { key: 'Content-Security-Policy', value: "default-src 'self'; script-src 'self'" },
      ],
    },
  ];
}

/**
 * Route handlers outside /api that send their own, stricter Content-Security-Policy (uploaded
 * media with `sandbox`, the personal-data export page with `default-src 'none'`, the QR SVG) or
 * no page at all (CSV and file downloads, JSON feeds, redirects). The page CSP from proxy.ts must
 * not be put on these: Next keeps the proxy's header and drops the route's own. A test checks
 * that every route.ts under app/ matches.
 */
export const ROUTE_HANDLER_PATH =
  /^\/(?:v1\/|mcp$|\.well-known\/oauth-(?:authorization-server|protected-resource(?:\/mcp)?)$|oauth\/(?:register|token|revoke)$|join\/[^/]+\/start$|admin\/compliance\/evidence\/download$|admin\/support\/attachments\/[^/]+$|w\/[^/]+\/(?:search$|help\/attachments\/[^/]+$|api\/|media\/|notifications\/feed$|health$|settings\/billing\/(?:(?:shopify-)?return|outcome\/shopify-return)$|settings\/privacy\/(?:register|requests\/[^/]+\/data)$|settings\/compliance\/erasure\/[^/]+\/certificate$|grow\/[^/]+\/qr$|groups\/[^/]+\/(?:qr|picture)$|links\/(?:logo|[^/]+\/poster)$|audience\/[^/]+\/(?:export|data)$|audience\/import\/[^/]+\/report$|audience\/exports\/[^/]+$|audience\/move-in\/[^/]+\/report$|templates\/forms\/[^/]+\/responses\/csv$))/;
