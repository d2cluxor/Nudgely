import { flowKeysSecret } from '@nudgely/crypto';
import { ingressPool } from '@/lib/db';
import { handleFlowEndpoint, type FlowInitRow } from '@/lib/flows';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(
  request: Request,
  { params }: { params: Promise<{ accountId: string }> },
) {
  const { accountId } = await params;
  const pool = ingressPool();
  return handleFlowEndpoint(request, accountId, {
    appSecrets: [process.env.META_APP_SECRET ?? '', process.env.META_APP_SECRET_PREVIOUS ?? ''],
    secret: flowKeysSecret(),
    key: async (id) => {
      const r = await pool.query<{ workspace_id: string; sealed: Buffer }>(
        'select workspace_id, sealed from app.flow_endpoint_key($1)',
        [id],
      );
      const row = r.rows[0];
      return row ? { workspaceId: row.workspace_id, sealed: row.sealed } : null;
    },
    init: async (id, token) => {
      const r = await pool.query<{ r: FlowInitRow | null }>(
        'select app.flow_endpoint_init($1, $2) as r',
        [id, token],
      );
      return r.rows[0]?.r ?? null;
    },
    log: (event, fields) => console.info(JSON.stringify({ event, ...fields })),
  });
}
