import { timingSafeEqual } from 'node:crypto';
import { NextResponse } from 'next/server';
import { handleVoiceEvent, handleVoiceTurn } from '@nudgely/db';
import { appPool } from '@/lib/db';
import { voiceDeps } from '@/lib/voice-agent';

export const dynamic = 'force-dynamic';

const MAX_BODY = 16 * 1024;

/** The voice gateway's key (VOICE_GATEWAY_KEY) in `Authorization: Bearer …`. */
function gatewayAuthorized(req: Request): boolean {
  const key = process.env.VOICE_GATEWAY_KEY;
  if (!key || !process.env.VOICE_GATEWAY_SECRET) return false;
  const got = Buffer.from((req.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, ''));
  const want = Buffer.from(key);
  return got.length === want.length && timingSafeEqual(got, want);
}

/**
 * Callbacks from the AI voice gateway (H2). Each request also carries the session's signed token,
 * so one session cannot speak for another.
 *   POST /api/voice/turn  { token, text }  →  { say, language, end_call }
 *   POST /api/voice/event { token, type: answered|ended|error, duration_seconds?, reason? }  →  { ok }
 */
export async function POST(req: Request, { params }: { params: Promise<{ action: string }> }) {
  const { action } = await params;
  if (action !== 'turn' && action !== 'event')
    return NextResponse.json({ error: 'not_found' }, { status: 404 });
  if (!gatewayAuthorized(req)) return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  const raw = await req.text();
  if (raw.length > MAX_BODY) return NextResponse.json({ error: 'too_large' }, { status: 413 });
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: 'bad_json' }, { status: 400 });
  }
  const token = typeof body.token === 'string' ? body.token : '';
  const headers = { 'cache-control': 'no-store' };
  if (action === 'turn') {
    const out = await handleVoiceTurn(
      appPool(),
      voiceDeps(),
      token,
      typeof body.text === 'string' ? body.text : '',
    );
    if (!out) return NextResponse.json({ error: 'unknown_session' }, { status: 404 });
    return NextResponse.json(
      { say: out.say, language: out.speechLanguage, end_call: out.end },
      { headers },
    );
  }
  const ok = await handleVoiceEvent(appPool(), voiceDeps(), token, {
    type: typeof body.type === 'string' ? body.type : '',
    durationSeconds: typeof body.duration_seconds === 'number' ? body.duration_seconds : null,
    reason: typeof body.reason === 'string' ? body.reason : null,
  });
  return NextResponse.json({ ok }, { headers });
}
