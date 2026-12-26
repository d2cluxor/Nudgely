import { refreshPartnerCommissions } from '@nudgely/db';
import { IST_OFFSET_MINUTES } from '../cron';
import type { ScheduleDef } from '../task';

/**
 * Daily at 03:20 IST: recounts each agency's paying brands (tier) and adds commission for newly
 * paid plan invoices of linked brands (migration 069). One row per invoice, so a re-run is safe.
 */
export const partnerCommissionsSweep: ScheduleDef = {
  name: 'partner-commissions-sweep',
  cron: '20 3 * * *',
  offsetMinutes: IST_OFFSET_MINUTES,
  catchUpMinutes: 24 * 60,
  async run({ pool }) {
    await refreshPartnerCommissions(pool);
  },
};
