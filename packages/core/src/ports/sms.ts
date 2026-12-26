import type { AdapterContext } from './common';
import type { DltCategory, SmsDeliveryState } from '../sms';

/** India DLT SMS through an aggregator (doc 04 §10, doc 07 §6; BUILD-PLAN C2). */
export interface SmsSendRequest {
  /** E.164, Indian mobile (+91…). */
  to: string;
  text: string;
  /** The brand's DLT Principal Entity id, the registered header and the template id the text matches. */
  dltEntityId: string;
  dltTemplateId: string;
  header: string;
  category: DltCategory;
  /** Our message id, echoed back where the aggregator supports it. */
  clientReference: string;
}

export interface SmsDeliveryReport {
  providerMessageId: string;
  /** Digits without +, as the aggregator sends them; empty when unknown. */
  number: string;
  state: SmsDeliveryState;
  code: string;
  occurredAt: Date;
}

export interface SmsProvider {
  readonly id: 'sms_msg91' | 'sms_sandbox';
  send(ctx: AdapterContext, req: SmsSendRequest): Promise<{ providerMessageId: string }>;
  /** Check a key without sending anything. */
  checkKey(key: string): Promise<{ ok: boolean; balance?: number | null }>;
  /** Delivery reports from the aggregator's webhook body (already parsed). */
  parseDeliveryReports(body: unknown): SmsDeliveryReport[];
}
