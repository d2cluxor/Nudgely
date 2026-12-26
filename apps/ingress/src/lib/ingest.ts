import { withRole, type Pool, type Queryable } from '@nudgely/db';

export type InboundProvider =
  | 'meta_whatsapp'
  | 'meta_instagram'
  | 'shopify'
  | 'woocommerce'
  | 'ses'
  | 'resend'
  | 'sms_aggregator'
  | 'google_rbm'
  | 'razorpay'
  | 'shopify_billing'
  | 'storefront_pixel'
  | 'nector'
  | 'app_webhook';

export interface InboundEvent {
  provider: InboundProvider;
  externalAccountId: string;
  topic: string;
  dedupeKey: string;
  headers: Record<string, string>;
  payload: unknown;
}

export type IngestOutcome = 'accepted' | 'duplicate' | 'unrouted';
export type Ingest = (event: InboundEvent) => Promise<IngestOutcome>;

/**
 * Stores one verified event through app.ingest_inbound_event (SECURITY DEFINER, doc 04 §5.3):
 * routes account → workspace, dedupes, inserts into inbound_events — or parks it in
 * inbound_events_unrouted when no workspace matches. Runs as app_ingress, which cannot read
 * any tenant table.
 *
 * Only called after the signature is verified: bad signatures are rejected with 401 and never
 * stored (doc 06 §7), so p_signature_valid is always true here.
 */
export function createIngest(pool: Pool): Ingest {
  return (event) => withRole(pool, 'app_ingress', (db) => ingestWith(db, event));
}

export async function ingestWith(db: Queryable, e: InboundEvent): Promise<IngestOutcome> {
  const r = await db.query<{ outcome: IngestOutcome }>(
    'select outcome from app.ingest_inbound_event($1::inbound_provider, $2, $3, $4, true, $5::jsonb, $6::jsonb)',
    [
      e.provider,
      e.externalAccountId,
      e.topic,
      e.dedupeKey,
      JSON.stringify(e.headers),
      JSON.stringify(e.payload),
    ],
  );
  const outcome = r.rows[0]?.outcome;
  if (!outcome) throw new Error('ingest_inbound_event returned no row');
  return outcome;
}
