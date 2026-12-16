import type { AdapterContext, NormalizedEvent, SendResult } from './common';

/** P2 — DLT India. Merchant's own DLT registration [EXT-VERIFY TRAI rules]. */
export interface SmsProvider {
  readonly id: `sms_${string}`;
  send(
    ctx: AdapterContext,
    msg: {
      to: string;
      text: string;
      dltEntityId: string;
      dltTemplateId: string;
      senderHeader: string;
      category: 'transactional' | 'service_implicit' | 'service_explicit' | 'promotional';
      clientReference: string;
    },
  ): Promise<SendResult>;
  verifyWebhook(rawBody: Uint8Array, headers: Headers): boolean;
  parseWebhook(payload: unknown): NormalizedEvent[];
}
