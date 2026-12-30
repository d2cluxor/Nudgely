export * from './cron';
export * from './task';
export * from './local-runner';
export * from './tasks/segments';
export * from './tasks/rfm';
export * from './tasks/predictions';
export * from './tasks/campaigns';
export * from './tasks/attribution';
export * from './tasks/shopify';
export * from './tasks/journeys';
export * from './tasks/webhooks';
export * from './tasks/webhook-transport';
export * from './tasks/erasure';
export * from './tasks/whatsapp';
export * from './tasks/shopify-app';
export * from './tasks/ai';
export * from './tasks/payments';
export * from './tasks/media';
export * from './tasks/email';
export * from './tasks/billing';
export * from './tasks/shopify-billing';
export * from './tasks/instagram';
export * from './tasks/sms';
export * from './tasks/release-notes';
export * from './tasks/dpdp';
export * from './tasks/export-import';
export * from './tasks/health-alerts';
export * from './tasks/fair-billing';

import type { AnyTask, ScheduleDef } from './task';
import {
  attributionSweep,
  linkClicksProcess,
  linkClicksSweep,
  orderAttribute,
} from './tasks/attribution';
import { erasuresRun, erasuresSweep } from './tasks/erasure';
import { campaignSend, campaignStart, campaignsDueSweep } from './tasks/campaigns';
import { adConversions, adConversionsSweep } from './tasks/ads';
import { birthdaysSweep } from './tasks/birthdays';
import { catalogSync, catalogSyncSweep } from './tasks/catalog';
import { journeysAdvance, journeysSweep } from './tasks/journeys';
import { rfmCompute, rfmNightly } from './tasks/rfm';
import { predictionsCompute, predictionsNightly } from './tasks/predictions';
import { segmentRefresh, segmentsDueSweep } from './tasks/segments';
import { webhooksDeliver, webhooksSweep } from './tasks/webhooks';
import {
  whatsappAccountCheck,
  whatsappAccountsSweep,
  whatsappAppSync,
  whatsappAppSyncSweep,
  whatsappEventsProcess,
  callsSweepTask,
  whatsappEventsSweep,
  callsSweep,
} from './tasks/whatsapp';
import {
  checkoutsAbandon,
  checkoutsAbandonSweep,
  shopifyEventsProcess,
  shopifyEventsSweep,
} from './tasks/shopify';
import { shopifyStoreSync, shopifyStoresSweep } from './tasks/shopify-app';
import { aiReplies, aiRepliesSweep } from './tasks/ai';
import {
  paymentLinksSweep,
  paymentLinksWork,
  waPaymentsSweep,
  waPaymentsWork,
} from './tasks/payments';
import { mediaDownload, mediaSweep } from './tasks/media';
import { pushNotify, pushNotifySweep } from './tasks/push';
import { instagramEventsProcess, instagramEventsSweep, instagramWork } from './tasks/instagram';
import { rcsEventsProcess, smsReportsProcess, smsSweep, smsWork } from './tasks/sms';
import { partnerCommissionsSweep } from './tasks/partners';
import { securityRetention } from './tasks/security';
import { loyaltyEventsProcess, loyaltyEventsSweep } from './tasks/loyalty';
import { integrationEventsProcess, integrationEventsSweep } from './tasks/integrations';
import {
  emailDomainCheck,
  emailDomainsSweep,
  emailEventsProcess,
  emailEventsSweep,
} from './tasks/email';
import {
  billingLifecycle,
  billingLifecycleSweep,
  billingPaymentsCheck,
  billingPaymentsSweep,
} from './tasks/billing';
import { shopifyBillingCheck, shopifyBillingSweep } from './tasks/shopify-billing';
import { releaseNotesNotify, releaseNotesSweep } from './tasks/release-notes';
import { dpdpMailSend, dpdpSweep } from './tasks/dpdp';
import { exportImportRun, exportImportSweep } from './tasks/export-import';
import { healthAlertsCheck, healthAlertsSweep } from './tasks/health-alerts';
import { smartRetriesSweep, smartRetriesWork } from './tasks/smart-retries';
import {
  fairBillingPriceNotice,
  fairBillingPriceSweep,
  walletRefundsSweep,
  walletRefundsWork,
} from './tasks/fair-billing';

export const ALL_TASKS: AnyTask[] = [
  segmentRefresh,
  rfmCompute,
  predictionsCompute,
  campaignStart,
  campaignSend,
  linkClicksProcess,
  orderAttribute,
  shopifyEventsProcess,
  checkoutsAbandon,
  journeysAdvance,
  webhooksDeliver,
  erasuresRun,
  whatsappEventsProcess,
  callsSweepTask,
  whatsappAccountCheck,
  whatsappAppSync,
  shopifyStoreSync,
  aiReplies,
  paymentLinksWork,
  waPaymentsWork,
  mediaDownload,
  pushNotify,
  emailEventsProcess,
  emailDomainCheck,
  billingPaymentsCheck,
  billingLifecycle,
  shopifyBillingCheck,
  adConversions,
  catalogSync,
  instagramEventsProcess,
  instagramWork,
  smsWork,
  smsReportsProcess,
  rcsEventsProcess,
  loyaltyEventsProcess,
  integrationEventsProcess,
  releaseNotesNotify,
  dpdpMailSend,
  exportImportRun,
  healthAlertsCheck,
  smartRetriesWork,
  fairBillingPriceNotice,
  walletRefundsWork,
];
export const ALL_SCHEDULES: ScheduleDef[] = [
  segmentsDueSweep,
  rfmNightly,
  predictionsNightly,
  campaignsDueSweep,
  linkClicksSweep,
  attributionSweep,
  shopifyEventsSweep,
  checkoutsAbandonSweep,
  journeysSweep,
  webhooksSweep,
  erasuresSweep,
  whatsappEventsSweep,
  callsSweep,
  whatsappAccountsSweep,
  whatsappAppSyncSweep,
  adConversionsSweep,
  catalogSyncSweep,
  birthdaysSweep,
  emailEventsSweep,
  emailDomainsSweep,
  billingPaymentsSweep,
  billingLifecycleSweep,
  shopifyBillingSweep,
  shopifyStoresSweep,
  aiRepliesSweep,
  paymentLinksSweep,
  waPaymentsSweep,
  mediaSweep,
  pushNotifySweep,
  instagramEventsSweep,
  smsSweep,
  partnerCommissionsSweep,
  securityRetention,
  loyaltyEventsSweep,
  integrationEventsSweep,
  releaseNotesSweep,
  dpdpSweep,
  exportImportSweep,
  healthAlertsSweep,
  smartRetriesSweep,
  fairBillingPriceSweep,
  walletRefundsSweep,
];
/** Local concurrency per queue (doc 04 §7 lists the hosted limits). */
export const DEFAULT_QUEUES: Record<string, number> = {
  segments: 4,
  campaigns: 4,
  analytics: 2,
  commerce: 4,
  journeys: 4,
  webhooks: 4,
  privacy: 1,
  notify: 2,
};
