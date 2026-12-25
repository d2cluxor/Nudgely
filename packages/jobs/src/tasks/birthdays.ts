import { raiseBirthdayEvents, workspacesWithBirthdayJourneys } from '@nudgely/db';
import type { ScheduleDef } from '../task';

/** Local hour from which birthday wishes go out (they are marketing: never at night). */
export const BIRTHDAY_FROM_HOUR = 9;

function localHour(at: Date, timeZone: string): number {
  try {
    return Number(
      new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', hourCycle: 'h23' }).format(at),
    );
  } catch {
    return Number(
      new Intl.DateTimeFormat('en-GB', {
        timeZone: 'Asia/Kolkata',
        hour: '2-digit',
        hourCycle: 'h23',
      }).format(at),
    );
  }
}

/**
 * `birthdays-sweep` (B6): every hour, for workspaces with a birthday journey switched on and
 * where it is past 9 am, raise today's birthday events (once a year per contact). The journeys
 * sweep then enrolls and sends.
 */
export const birthdaysSweep: ScheduleDef = {
  name: 'birthdays-sweep',
  cron: '7 * * * *',
  offsetMinutes: 0,
  catchUpMinutes: 120,
  async run({ pool, log }) {
    const now = new Date();
    for (const w of await workspacesWithBirthdayJourneys(pool)) {
      if (localHour(now, w.timezone) < BIRTHDAY_FROM_HOUR) continue;
      const n = await raiseBirthdayEvents(pool, w.workspaceId, w.timezone, now);
      if (n) log('info', 'birthday events raised', { workspaceId: w.workspaceId, count: n });
    }
  },
};
