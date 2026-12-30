import { NextResponse } from 'next/server';
import { DpdpError } from '@nudgely/core';
import { receiveConsentArtefacts } from '@nudgely/db';
import { appPool } from '@/lib/db';
import { credentialVault, identityHasher } from '@/lib/keys';

export const dynamic = 'force-dynamic';

const MAX_BODY = 512 * 1024;

/**
 * Consent Manager endpoint (DPDP Act s.6(7)-(9), Rules 2025 Rule 4). A Consent Manager a brand
 * set up in Settings → Privacy posts signed consent artefacts here: HMAC-SHA256 over
 * `${timestamp}.${body}` with the shared secret, or a compact JWS signed with its private key.
 * Withdrawals take effect at once. Format: docs/compliance/consent-manager-framework.md.
 */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const len = Number(req.headers.get('content-length') ?? 0);
  if (len > MAX_BODY) return NextResponse.json({ error: 'too_large' }, { status: 413 });
  const rawBody = await req.text();
  if (rawBody.length > MAX_BODY) return NextResponse.json({ error: 'too_large' }, { status: 413 });
  try {
    const out = await receiveConsentArtefacts(
      appPool(),
      { vault: credentialVault(), hasher: identityHasher() },
      id,
      { rawBody, headers: req.headers },
    );
    return NextResponse.json(out, { headers: { 'cache-control': 'no-store' } });
  } catch (err) {
    if (err instanceof DpdpError) {
      const status =
        err.code === 'signature'
          ? 401
          : err.code === 'not_found'
            ? 404
            : err.code === 'rate_limited'
              ? 429
              : 400;
      return NextResponse.json({ error: err.code, message: err.message }, { status });
    }
    throw err;
  }
}
