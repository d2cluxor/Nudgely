import { createHash } from 'node:crypto';
import type { PopupArm } from '@nudgely/core';
import { ingressPool } from '@/lib/db';
import { clientIp, ipBucket } from '@/lib/client-ip';
import { overLimit } from '@/lib/limits';
import type { PopupDeps, SubmitArgs } from '@/lib/popups';

/** Database and limiter wiring for the pop-up routes (ingress role; SECURITY DEFINER functions only). */
export function popupDeps(request: Request): PopupDeps {
  const pool = ingressPool();
  const raw = process.env.POPUP_TICKET_SECRET || '';
  return {
    base: process.env.INGRESS_PUBLIC_URL || new URL(request.url).origin,
    config: async (token) =>
      (await pool.query<{ c: unknown }>('select app.popup_site_config($1) as c', [token])).rows[0]
        ?.c ?? null,
    popup: async (token, popupId) =>
      (
        await pool.query<{ p: { version: number; definition: unknown } | null }>(
          'select app.popup_for_submit($1, $2) as p',
          [token, popupId],
        )
      ).rows[0]?.p ?? null,
    view: async (token, popupId, arm: PopupArm) =>
      (
        await pool.query<{ ok: boolean }>('select app.popup_record_view($1, $2, $3) as ok', [
          token,
          popupId,
          arm,
        ])
      ).rows[0]?.ok ?? false,
    submit: async (a: SubmitArgs) => {
      const r = await pool.query<{
        out_status: string;
        out_signup_id: string | null;
        out_prize: unknown;
      }>('select * from app.popup_submit($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)', [
        a.token,
        a.popupId,
        a.version,
        a.arm,
        a.visitor,
        a.phone,
        a.email,
        JSON.stringify(a.consent),
        a.prize ? JSON.stringify(a.prize) : null,
        a.product ? JSON.stringify(a.product) : null,
        a.page,
        JSON.stringify(a.evidence),
      ]);
      const row = r.rows[0];
      return {
        status: row?.out_status ?? 'invalid',
        signupId: row?.out_signup_id ?? null,
        prize: row?.out_prize ?? null,
      };
    },
    limit: (name) => overLimit(pool, name, request),
    // Without a secret (local runs) the browser's own timing is used for the bot check.
    secret: raw.length >= 16 ? createHash('sha256').update(raw).digest() : null,
    log: (event, fields) => console.info(JSON.stringify({ event, ...fields })),
  };
}

export function requestMeta(request: Request): {
  userAgent: string | null;
  ipBucket: string | null;
} {
  const ip = clientIp(request.headers);
  return {
    userAgent: request.headers.get('user-agent'),
    // A hash of the /64 or address, enough to spot abuse, not to identify a person.
    ipBucket: ip
      ? createHash('sha256')
          .update(`popup|${ipBucket(ip)}`)
          .digest('hex')
          .slice(0, 16)
      : null,
  };
}
