export * from './cron';
export * from './task';
export * from './local-runner';
export * from './tasks/segments';
export * from './tasks/rfm';
export * from './tasks/campaigns';

import type { AnyTask, ScheduleDef } from './task';
import { campaignSend, campaignStart, campaignsDueSweep } from './tasks/campaigns';
import { rfmCompute, rfmNightly } from './tasks/rfm';
import { segmentRefresh, segmentsDueSweep } from './tasks/segments';

export const ALL_TASKS: AnyTask[] = [segmentRefresh, rfmCompute, campaignStart, campaignSend];
export const ALL_SCHEDULES: ScheduleDef[] = [segmentsDueSweep, rfmNightly, campaignsDueSweep];
/** Local concurrency per queue (doc 04 §7 lists the hosted limits). */
export const DEFAULT_QUEUES: Record<string, number> = { segments: 4, campaigns: 4 };
