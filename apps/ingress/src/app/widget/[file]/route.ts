import { ingressPool } from '@/lib/db';
import { cleanConfig, OFF_SCRIPT, tokenFromFile, widgetScript } from '@/lib/widget';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const HEADERS = {
  'content-type': 'text/javascript; charset=utf-8',
  'x-content-type-options': 'nosniff',
  'cross-origin-resource-policy': 'cross-origin',
};

/** The brand's website loads this with <script src=".../widget/<token>.js" async>. */
export async function GET(_req: Request, { params }: { params: Promise<{ file: string }> }) {
  const { file } = await params;
  const token = tokenFromFile(file);
  // A broken or switched-off button must never break the brand's page: always valid JS.
  const off = () =>
    new Response(OFF_SCRIPT, { headers: { ...HEADERS, 'cache-control': 'public, max-age=60' } });
  if (!token) return off();
  try {
    const r = await ingressPool().query<{ c: unknown }>(`select app.widget_config($1) as c`, [
      token,
    ]);
    const cfg = cleanConfig(r.rows[0]?.c);
    if (!cfg) return off();
    return new Response(widgetScript(cfg, token), {
      headers: { ...HEADERS, 'cache-control': 'public, max-age=300, stale-while-revalidate=600' },
    });
  } catch (err) {
    console.error(
      JSON.stringify({
        event: 'widget.error',
        message: err instanceof Error ? err.message : String(err),
      }),
    );
    return off();
  }
}
