import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  assignArm,
  botVerdict,
  consentFromSubmission,
  drawPrize,
  normalizeSignupPhone,
  parsePopupDefinition,
  publicPopup,
  seededRandom,
  signupEmail,
  VISITOR_ID_RE,
  type PopupArm,
} from '@nudgely/core';
import { POPUPS_OFF_SCRIPT, popupsScript, type PopupScriptConfig } from './popups-script';

/**
 * Website pop-ups (G7): GET /popups/<token>.js, POST /popups/<token>/view and
 * POST /popups/<token>/submit. Everything from the browser is untrusted:
 *  - the A/B arm is recomputed from (pop-up id, visitor id) and must match;
 *  - the consent texts come from the stored pop-up, never from the request;
 *  - the spin prize is drawn here, with a fresh random seed, and a visitor or phone that already
 *    spun gets their first prize back (app.popup_submit);
 *  - a hidden field and the time between the view and the submit (a signed "ticket" from the
 *    view call) stop simple bots; per-address limits stop floods.
 */

export const MAX_BODY_BYTES = 8 * 1024;
const TOKEN_RE = /^[A-Za-z0-9]{24}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'POST, OPTIONS',
  'access-control-allow-headers': 'content-type',
  'access-control-max-age': '86400',
};

export const SCRIPT_HEADERS = {
  'content-type': 'text/javascript; charset=utf-8',
  'x-content-type-options': 'nosniff',
  'cross-origin-resource-policy': 'cross-origin',
};

export interface SubmitArgs {
  token: string;
  popupId: string;
  version: number;
  arm: 'A' | 'B' | 'C';
  visitor: string;
  phone: string;
  email: string | null;
  consent: Array<{ channel: string; purpose: string; text: string }>;
  prize: Record<string, unknown> | null;
  product: { product_id: string; variant_id: string | null } | null;
  page: string | null;
  evidence: Record<string, unknown>;
}

export interface PopupDeps {
  base: string;
  config: (token: string) => Promise<unknown>;
  popup: (
    token: string,
    popupId: string,
  ) => Promise<{ version: number; definition: unknown } | null>;
  view: (token: string, popupId: string, arm: PopupArm) => Promise<boolean>;
  submit: (a: SubmitArgs) => Promise<{ status: string; signupId: string | null; prize: unknown }>;
  /** Seconds to wait when the caller's address is over the limit, else null. */
  limit: (name: 'popupView' | 'popupSubmit') => Promise<number | null>;
  /** Signs view tickets; null = no timing check from tickets (the client's own timing is used). */
  secret: Buffer | null;
  /** A fresh 32-bit seed per draw (tests pass a fixed one). */
  seed?: () => number;
  now?: () => number;
  log?: (event: string, fields: Record<string, unknown>) => void;
}

const json = (status: number, body: unknown, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, 'content-type': 'application/json', 'cache-control': 'no-store', ...extra },
  });

// ---------------------------------------------------------------------------
// Tickets: "<issued ms>.<hmac>", tying a view to a pop-up and visitor
// ---------------------------------------------------------------------------

export function signTicket(secret: Buffer, popupId: string, visitor: string, at: number): string {
  const mac = createHmac('sha256', secret)
    .update(`popup-ticket|${popupId}|${visitor}|${at}`)
    .digest('base64url')
    .slice(0, 27);
  return `${at}.${mac}`;
}

/** Milliseconds since the ticket was issued, or null when it is missing or forged. */
export function ticketAge(
  secret: Buffer,
  ticket: unknown,
  popupId: string,
  visitor: string,
  now: number,
): number | null {
  if (typeof ticket !== 'string') return null;
  const m = /^(\d{13})\.([A-Za-z0-9_-]{27})$/.exec(ticket);
  if (!m) return null;
  const want = Buffer.from(signTicket(secret, popupId, visitor, Number(m[1])));
  const got = Buffer.from(ticket);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
  return now - Number(m[1]);
}

// ---------------------------------------------------------------------------
// GET /popups/<token>.js
// ---------------------------------------------------------------------------

export function tokenFromScriptFile(file: string): string | null {
  const m = /^([A-Za-z0-9]{24})\.js$/.exec(file);
  return m ? m[1]! : null;
}

/** Only what the script needs: codes and odds are dropped here. */
export function scriptConfig(raw: unknown, base: string, token: string): PopupScriptConfig | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as { brand?: unknown; popups?: unknown };
  const list = Array.isArray(r.popups) ? r.popups : [];
  const popups = list
    .map((x) => {
      const o = x && typeof x === 'object' ? (x as Record<string, unknown>) : {};
      const id = typeof o.id === 'string' && UUID_RE.test(o.id) ? o.id : null;
      const version = Number(o.version);
      if (!id || !Number.isInteger(version)) return null;
      const link =
        typeof o.quizLink === 'string' &&
        /^https:\/\/wa\.me\/\d{7,15}\?text=[a-z0-9]{2,20}$/.test(o.quizLink)
          ? o.quizLink
          : null;
      return { ...publicPopup(id, version, parsePopupDefinition(o.definition)), quizLink: link };
    })
    .filter((x): x is NonNullable<typeof x> => x !== null)
    .slice(0, 20);
  if (!popups.length) return null;
  return {
    base: base.replace(/\/+$/, ''),
    token,
    brand: typeof r.brand === 'string' ? r.brand.slice(0, 80) : '',
    popups,
  };
}

export async function handlePopupScript(
  file: string,
  deps: Pick<PopupDeps, 'base' | 'config' | 'log'>,
): Promise<Response> {
  const off = () =>
    new Response(POPUPS_OFF_SCRIPT, {
      headers: { ...SCRIPT_HEADERS, 'cache-control': 'public, max-age=60' },
    });
  const token = tokenFromScriptFile(file);
  if (!token) return off();
  try {
    const cfg = scriptConfig(await deps.config(token), deps.base, token);
    if (!cfg) return off();
    return new Response(popupsScript(cfg), {
      headers: {
        ...SCRIPT_HEADERS,
        'cache-control': 'public, max-age=300, stale-while-revalidate=600',
      },
    });
  } catch (err) {
    deps.log?.('popups.script_error', {
      message: err instanceof Error ? err.message.slice(0, 120) : 'error',
    });
    return off();
  }
}

// ---------------------------------------------------------------------------
// POST bodies
// ---------------------------------------------------------------------------

async function readBody(request: Request): Promise<Record<string, unknown> | Response> {
  const length = Number(request.headers.get('content-length') ?? 0);
  if (length > MAX_BODY_BYTES) return json(413, { error: 'too_large' });
  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) return json(413, { error: 'too_large' });
  try {
    const b = JSON.parse(text) as unknown;
    if (!b || typeof b !== 'object' || Array.isArray(b)) return json(400, { error: 'invalid' });
    return b as Record<string, unknown>;
  } catch {
    return json(400, { error: 'invalid_json' });
  }
}

/** POST /popups/<token>/view: counts a view (or a "void" arm) and returns a ticket. */
export async function handlePopupView(
  request: Request,
  token: string,
  deps: PopupDeps,
): Promise<Response> {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
  if (!TOKEN_RE.test(token)) return json(404, { error: 'not_found' });
  const wait = await deps.limit('popupView');
  if (wait) return json(429, { error: 'rate_limited' }, { 'retry-after': String(wait) });
  const b = await readBody(request);
  if (b instanceof Response) return b;
  const popupId =
    typeof b.popupId === 'string' && UUID_RE.test(b.popupId) ? b.popupId.toLowerCase() : null;
  const visitor = typeof b.visitor === 'string' && VISITOR_ID_RE.test(b.visitor) ? b.visitor : null;
  if (!popupId || !visitor) return json(400, { error: 'invalid' });
  const p = await deps.popup(token, popupId);
  if (!p) return json(404, { error: 'not_found' });
  const def = parsePopupDefinition(p.definition);
  // Count the arm the visitor really falls in, whatever the browser says.
  const arm = assignArm(popupId, visitor, def.variants, def.holdoutPercent);
  if (b.arm !== arm) return json(409, { error: 'wrong_arm' });
  await deps.view(token, popupId, arm);
  const now = (deps.now ?? Date.now)();
  return json(200, {
    ok: true,
    ...(deps.secret && arm !== 'void'
      ? { ticket: signTicket(deps.secret, popupId, visitor, now) }
      : {}),
  });
}

const ERR = {
  phone: 'Enter a 10-digit Indian mobile number.',
  generic: 'Something went wrong. Please try again.',
  stale: 'This offer just changed. Please refresh the page and try again.',
} as const;

/** POST /popups/<token>/submit: one sign-up. */
export async function handlePopupSubmit(
  request: Request,
  token: string,
  deps: PopupDeps,
  meta: { userAgent: string | null; ipBucket: string | null } = { userAgent: null, ipBucket: null },
): Promise<Response> {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
  if (!TOKEN_RE.test(token)) return json(404, { error: 'not_found' });
  const wait = await deps.limit('popupSubmit');
  if (wait)
    return json(
      429,
      { ok: false, error: 'Too many tries from your network. Please wait a few minutes.' },
      { 'retry-after': String(wait) },
    );
  const b = await readBody(request);
  if (b instanceof Response) return b;
  const log = deps.log ?? (() => undefined);
  const popupId =
    typeof b.popupId === 'string' && UUID_RE.test(b.popupId) ? b.popupId.toLowerCase() : null;
  const visitor = typeof b.visitor === 'string' && VISITOR_ID_RE.test(b.visitor) ? b.visitor : null;
  const version = Number(b.version);
  if (!popupId || !visitor || !Number.isInteger(version))
    return json(400, { ok: false, error: ERR.generic });

  const now = (deps.now ?? Date.now)();
  const age = deps.secret ? ticketAge(deps.secret, b.ticket, popupId, visitor, now) : null;
  const clientElapsed =
    typeof b.elapsed === 'number' && Number.isFinite(b.elapsed) ? b.elapsed : null;
  if (deps.secret && age === null) {
    log('popups.no_ticket', { popupId });
    return json(400, { ok: false, error: ERR.stale });
  }
  const bot = botVerdict({ honeypot: b.website, elapsedMs: age ?? clientElapsed });
  if (bot !== 'ok') {
    log('popups.bot', { popupId, reason: bot });
    // Look like success to a bot, store nothing.
    if (bot === 'honeypot') return json(200, { ok: true });
    return json(400, {
      ok: false,
      error: bot === 'stale' ? ERR.stale : 'Please take a moment, then try again.',
    });
  }

  const p = await deps.popup(token, popupId);
  if (!p) return json(404, { ok: false, error: 'This offer has ended.' });
  if (p.version !== version) return json(409, { ok: false, error: ERR.stale });
  const def = parsePopupDefinition(p.definition);
  const arm = assignArm(popupId, visitor, def.variants, def.holdoutPercent);
  if (arm === 'void' || b.arm !== arm) return json(409, { ok: false, error: ERR.stale });
  const variant = def.variants.find((v) => v.key === arm)!;

  const phone = normalizeSignupPhone(b.phone, def.international);
  if (!phone.ok) return json(422, { ok: false, error: phone.error, field: 'phone' });
  const email = signupEmail(variant.content, b.email);
  if (!email.ok) return json(422, { ok: false, error: email.error, field: 'email' });
  const c =
    b.consent && typeof b.consent === 'object' ? (b.consent as Record<string, unknown>) : {};
  const consent = consentFromSubmission(
    variant.content,
    { whatsapp: c.whatsapp, email: c.email },
    Boolean(email.email),
  );
  if (!consent.ok) return json(422, { ok: false, error: consent.error, field: 'consent' });

  let product: SubmitArgs['product'] = null;
  if (def.kind === 'back_in_stock') {
    const pr =
      b.product && typeof b.product === 'object' ? (b.product as Record<string, unknown>) : {};
    const pid = String(pr.product_id ?? '');
    const vid = String(pr.variant_id ?? '');
    if (!/^[1-9]\d{0,19}$/.test(pid))
      return json(422, { ok: false, error: 'Choose a product first.' });
    product = { product_id: pid, variant_id: /^[1-9]\d{0,19}$/.test(vid) ? vid : null };
  }
  const seed = (deps.seed ?? (() => randomBytes(4).readUInt32BE(0)))();
  const draw = def.kind === 'spin' ? drawPrize(def.prizes, seededRandom(seed)) : null;
  const prize = draw
    ? { index: draw.index, label: draw.label, won: draw.won, code: draw.code, pool: draw.codePool }
    : null;
  const page =
    typeof b.page === 'string' && /^https?:\/\/[^\s?#]{1,480}$/.test(b.page) ? b.page : null;

  const r = await deps.submit({
    token,
    popupId,
    version,
    arm,
    visitor,
    phone: phone.e164,
    email: email.email,
    consent: consent.records,
    prize,
    product,
    page,
    evidence: {
      ...(meta.userAgent ? { user_agent: meta.userAgent.slice(0, 300) } : {}),
      ...(meta.ipBucket ? { ip_network: meta.ipBucket } : {}),
      submitted_after_ms: age ?? clientElapsed,
    },
  });
  if (r.status === 'stale') return json(409, { ok: false, error: ERR.stale });
  if (r.status === 'not_found') return json(404, { ok: false, error: 'This offer has ended.' });
  if (r.status !== 'ok' && r.status !== 'duplicate')
    return json(400, { ok: false, error: ERR.generic });
  const out = r.prize && typeof r.prize === 'object' ? (r.prize as Record<string, unknown>) : null;
  return json(200, {
    ok: true,
    duplicate: r.status === 'duplicate',
    ...(out
      ? {
          prize: {
            index: Number(out.index) || 0,
            label: String(out.label ?? ''),
            won: out.won === true,
            code: typeof out.code === 'string' ? out.code : null,
          },
        }
      : {}),
  });
}
