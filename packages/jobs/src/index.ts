export * from './cron';
export * from './task';
export * from './local-runner';
export * from './tasks/segments';
export * from './tasks/rfm';
export * from './tasks/campaigns';
export * from './tasks/attribution';
export * from './tasks/shopify';
export * from './tasks/journeys';

import type { AnyTask, ScheduleDef } from './task';
import {
  attributionSweep,
  linkClicksProcess,
  linkClicksSweep,
  orderAttribute,
} from './tasks/attribution';
import { campaignSend, campaignStart, campaignsDueSweep } from './tasks/campaigns';
import { journeysAdvance, journeysSweep } from './tasks/journeys';
import { rfmCompute, rfmNightly } from './tasks/rfm';
import { segmentRefresh, segmentsDueSweep } from './tasks/segments';
import {
  checkoutsAbandon,
  checkoutsAbandonSweep,
  shopifyEventsProcess,
  shopifyEventsSweep,
} from './tasks/shopify';

export const ALL_TASKS: AnyTask[] = [
  segmentRefresh,
  rfmCompute,
  campaignStart,
  campaignSend,
  linkClicksProcess,
  orderAttribute,
  shopifyEventsProcess,
  checkoutsAbandon,
  journeysAdvance,
];
export const ALL_SCHEDULES: ScheduleDef[] = [
  segmentsDueSweep,
  rfmNightly,
  campaignsDueSweep,
  linkClicksSweep,
  attributionSweep,
  shopifyEventsSweep,
  checkoutsAbandonSweep,
  journeysSweep,
];
/** Local concurrency per queue (doc 04 §7 lists the hosted limits). */
export const DEFAULT_QUEUES: Record<string, number> = {
  segments: 4,
  campaigns: 4,
  analytics: 2,
  commerce: 4,
  journeys: 4,
};
