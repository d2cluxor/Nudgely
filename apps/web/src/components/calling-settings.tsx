'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import { PhoneCall, Plus, Smartphone, Trash2 } from 'lucide-react';
import { WEEK_DAYS, type CallingSettings, type WeekDay } from '@nudgely/core';
import type { CallActionResult } from '@/app/call-actions';

export type CallingSetupView = {
  phone: string | null;
  provider: 'sandbox' | 'meta_cloud';
  coexistence: boolean;
  limitOk: boolean;
  status: 'off' | 'on' | 'failed';
  error: string | null;
  syncedAt: Date | null;
  settings: CallingSettings;
};

const DAY_LABEL: Record<WeekDay, string> = {
  MONDAY: 'Monday',
  TUESDAY: 'Tuesday',
  WEDNESDAY: 'Wednesday',
  THURSDAY: 'Thursday',
  FRIDAY: 'Friday',
  SATURDAY: 'Saturday',
  SUNDAY: 'Sunday',
};

/** "1000" → "10:00" for <input type="time">. */
const toInput = (t: string) => (/^\d{4}$/.test(t) ? `${t.slice(0, 2)}:${t.slice(2)}` : t);
/** "10:00" → "1000" as stored. */
const fromInput = (t: string) => t.replace(':', '');

const input =
  'min-h-10 rounded-md border border-border-input bg-bg px-2 text-sm shadow-xs disabled:opacity-60';

function Toggle({
  checked,
  onChange,
  label,
  disabled,
  testId,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  label: string;
  disabled?: boolean;
  testId?: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      data-testid={testId}
      className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors disabled:opacity-50 ${checked ? 'bg-[#25D366]' : 'bg-border'}`}
    >
      <span
        className={`inline-block size-5 rounded-full bg-white shadow transition-transform ${checked ? 'translate-x-5' : 'translate-x-0.5'}`}
      />
    </button>
  );
}

/** Settings → Channels → WhatsApp calling. */
export function CallingSettingsCard({
  setup,
  canManage,
  save,
  testPhoneHref,
}: {
  setup: CallingSetupView;
  canManage: boolean;
  save: (s: CallingSettings) => Promise<CallActionResult>;
  testPhoneHref: string | null;
}) {
  const router = useRouter();
  const [s, setS] = useState<CallingSettings>(setup.settings);
  const [msg, setMsg] = useState<{ text: string; error: boolean } | null>(null);
  const [pending, start] = useTransition();
  const ro = !canManage || pending;
  const blocked = setup.coexistence || !setup.limitOk;

  const set = (patch: Partial<CallingSettings>) => setS((p) => ({ ...p, ...patch }));
  const setHours = (patch: Partial<CallingSettings['hours']>) =>
    setS((p) => ({ ...p, hours: { ...p.hours, ...patch } }));
  const dayEntry = (d: WeekDay) => s.hours.weekly.find((w) => w.day === d) ?? null;
  const setDay = (d: WeekDay, v: { open: string; close: string } | null) =>
    setHours({
      weekly: WEEK_DAYS.flatMap((day) => {
        if (day !== d) return s.hours.weekly.filter((w) => w.day === day);
        return v ? [{ day, ...v }] : [];
      }),
    });

  const submit = () =>
    start(async () => {
      setMsg(null);
      const r = await save(s);
      if (r.ok) {
        setMsg({
          text: s.enabled
            ? 'Saved. Customers can now call you on WhatsApp.'
            : 'Saved. Calling is off.',
          error: false,
        });
        router.refresh();
      } else setMsg({ text: r.error, error: true });
    });

  const statusChip =
    setup.status === 'on'
      ? { text: 'Calling is on', cls: 'bg-success-bg text-success' }
      : setup.status === 'failed'
        ? { text: 'Could not switch on', cls: 'bg-danger-bg text-danger' }
        : { text: 'Calling is off', cls: 'bg-surface-2 text-fg-muted' };

  return (
    <section
      id="calling"
      aria-labelledby="calling-title"
      className="rounded-xl border border-border bg-surface p-5 shadow-sm"
      data-testid="calling-settings"
    >
      <div className="flex flex-wrap items-center gap-3">
        <span className="grid size-10 place-items-center rounded-lg bg-[#25D366] text-white shadow-sm">
          <PhoneCall aria-hidden className="size-5" />
        </span>
        <div className="min-w-0 flex-1">
          <h2 id="calling-title" className="text-h3 font-semibold">
            WhatsApp calling
          </h2>
          <p className="text-sm text-fg-muted">
            Customers tap the call button in your WhatsApp chat and your team answers in the
            browser. You can also call customers who allow it.
            {setup.phone ? ` Number: ${setup.phone}.` : ''}
          </p>
        </div>
        <span
          className={`rounded-full px-3 py-1 text-xs font-medium ${statusChip.cls}`}
          data-testid="calling-status"
        >
          {statusChip.text}
        </span>
      </div>

      <div className="mt-4 space-y-2">
        {setup.coexistence ? (
          <p role="alert" className="rounded-md bg-warning-bg p-3 text-sm text-warning">
            Calling does not work on a number that also uses the WhatsApp Business app.
          </p>
        ) : null}
        {!setup.limitOk ? (
          <p role="alert" className="rounded-md bg-warning-bg p-3 text-sm text-warning">
            Meta allows calling once your number can message at least 2,000 customers a day. Keep
            sending good messages and Meta will raise your limit.
          </p>
        ) : null}
        {setup.status === 'failed' ? (
          <p role="alert" className="rounded-md bg-danger-bg p-3 text-sm text-danger">
            Meta did not switch calling on{setup.error ? `: ${setup.error}` : '.'}
          </p>
        ) : null}
        {setup.provider === 'meta_cloud' && canManage ? (
          <p className="text-xs text-fg-muted">
            In your Meta app webhook settings, also subscribe to the{' '}
            <code className="text-xs">calls</code> field, or calls will not reach Nudgely.
          </p>
        ) : null}
      </div>

      <div className="mt-5 space-y-5">
        <label className="flex items-center gap-3">
          <Toggle
            checked={s.enabled}
            onChange={(v) => set({ enabled: v })}
            label="Let customers call you on WhatsApp"
            disabled={ro || (blocked && !s.enabled)}
            testId="calling-enabled"
          />
          <span>
            <span className="block font-medium">Let customers call you on WhatsApp</span>
            <span className="block text-xs text-fg-muted">
              Calls ring for everyone on your team who can reply to chats, in any open Nudgely tab.
            </span>
          </span>
        </label>

        <fieldset className="space-y-2" disabled={ro}>
          <legend className="font-medium">Call button in WhatsApp</legend>
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={s.callButtonVisible}
              onChange={(e) => set({ callButtonVisible: e.target.checked })}
            />
            Show the call button in your chat and business profile
          </label>
          {s.callButtonVisible ? (
            <div className="flex flex-wrap gap-4 pl-6 text-sm">
              <label className="flex items-center gap-2">
                <input
                  type="radio"
                  name="call-countries"
                  checked={s.callButtonCountries.length > 0}
                  onChange={() => set({ callButtonCountries: ['IN'] })}
                />
                Customers in India only
              </label>
              <label className="flex items-center gap-2">
                <input
                  type="radio"
                  name="call-countries"
                  checked={s.callButtonCountries.length === 0}
                  onChange={() => set({ callButtonCountries: [] })}
                />
                Customers everywhere
              </label>
            </div>
          ) : (
            <p className="pl-6 text-xs text-fg-muted">
              Customers will not see a call button. You can still call those who allow it.
            </p>
          )}
        </fieldset>

        <fieldset className="space-y-3" disabled={ro} data-testid="calling-hours">
          <legend className="font-medium">Calling hours</legend>
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={s.hours.enabled}
              onChange={(e) => setHours({ enabled: e.target.checked })}
            />
            Only take calls during these hours (India time, Asia/Kolkata)
          </label>
          {s.hours.enabled ? (
            <>
              <p className="text-xs text-fg-muted">
                Outside these hours customers see that you are closed and can message instead.
              </p>
              <ul className="space-y-2">
                {WEEK_DAYS.map((d) => {
                  const e = dayEntry(d);
                  return (
                    <li key={d} className="flex flex-wrap items-center gap-2 text-sm">
                      <span className="w-24 font-medium">{DAY_LABEL[d]}</span>
                      <label className="flex items-center gap-1.5">
                        <input
                          type="checkbox"
                          checked={!e}
                          onChange={(ev) =>
                            setDay(d, ev.target.checked ? null : { open: '1000', close: '1900' })
                          }
                        />
                        Closed
                      </label>
                      {e ? (
                        <>
                          <input
                            type="time"
                            aria-label={`${DAY_LABEL[d]} opens`}
                            value={toInput(e.open)}
                            onChange={(ev) =>
                              setDay(d, { open: fromInput(ev.target.value), close: e.close })
                            }
                            className={input}
                          />
                          <span className="text-fg-muted">to</span>
                          <input
                            type="time"
                            aria-label={`${DAY_LABEL[d]} closes`}
                            value={toInput(e.close)}
                            onChange={(ev) =>
                              setDay(d, { open: e.open, close: fromInput(ev.target.value) })
                            }
                            className={input}
                          />
                        </>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
              <div className="space-y-2">
                <p className="text-sm font-medium">Holidays (closed for calls)</p>
                {s.hours.holidays.map((h, i) => (
                  <div key={i} className="flex flex-wrap items-center gap-2 text-sm">
                    <input
                      type="date"
                      aria-label="Holiday date"
                      value={h.date}
                      onChange={(ev) =>
                        setHours({
                          holidays: s.hours.holidays.map((x, j) =>
                            j === i ? { ...x, date: ev.target.value } : x,
                          ),
                        })
                      }
                      className={input}
                    />
                    <span className="text-fg-muted">from</span>
                    <input
                      type="time"
                      aria-label="Holiday starts"
                      value={toInput(h.start)}
                      onChange={(ev) =>
                        setHours({
                          holidays: s.hours.holidays.map((x, j) =>
                            j === i ? { ...x, start: fromInput(ev.target.value) } : x,
                          ),
                        })
                      }
                      className={input}
                    />
                    <span className="text-fg-muted">to</span>
                    <input
                      type="time"
                      aria-label="Holiday ends"
                      value={toInput(h.end)}
                      onChange={(ev) =>
                        setHours({
                          holidays: s.hours.holidays.map((x, j) =>
                            j === i ? { ...x, end: fromInput(ev.target.value) } : x,
                          ),
                        })
                      }
                      className={input}
                    />
                    <button
                      type="button"
                      onClick={() =>
                        setHours({ holidays: s.hours.holidays.filter((_, j) => j !== i) })
                      }
                      className="grid size-9 place-items-center rounded-md text-fg-muted hover:bg-surface-2 hover:text-danger"
                    >
                      <Trash2 aria-hidden className="size-4" />
                      <span className="sr-only">Remove holiday</span>
                    </button>
                  </div>
                ))}
                {s.hours.holidays.length < 20 ? (
                  <button
                    type="button"
                    onClick={() =>
                      setHours({
                        holidays: [...s.hours.holidays, { date: '', start: '0000', end: '2359' }],
                      })
                    }
                    className="inline-flex items-center gap-1.5 text-sm text-primary hover:underline"
                  >
                    <Plus aria-hidden className="size-4" />
                    Add a holiday
                  </button>
                ) : null}
              </div>
            </>
          ) : null}
        </fieldset>

        <label className="flex items-start gap-2 text-sm">
          <input
            type="checkbox"
            className="mt-1"
            checked={s.callbackPermission}
            disabled={ro}
            onChange={(e) => set({ callbackPermission: e.target.checked })}
          />
          <span>
            <span className="block font-medium">Let customers ask you to call back</span>
            <span className="block text-xs text-fg-muted">
              When a customer calls you, they can allow you to call them back for 7 days, so you can
              return a missed call without asking first.
            </span>
          </span>
        </label>
      </div>

      {msg ? (
        <p
          role={msg.error ? 'alert' : 'status'}
          className={`mt-4 rounded-md p-3 text-sm ${msg.error ? 'bg-danger-bg text-danger' : 'bg-success-bg text-success'}`}
        >
          {msg.text}
        </p>
      ) : null}

      <div className="mt-5 flex flex-wrap items-center gap-3">
        {canManage ? (
          <button
            type="button"
            onClick={submit}
            disabled={pending}
            className="min-h-11 rounded-md bg-primary px-4 font-semibold text-primary-fg hover:bg-primary-hover disabled:opacity-60"
            data-testid="calling-save"
          >
            {pending ? 'Saving…' : 'Save calling settings'}
          </button>
        ) : (
          <p className="text-sm text-fg-muted">Only owners and admins can change calling.</p>
        )}
        {testPhoneHref ? (
          <Link
            href={testPhoneHref}
            className="inline-flex items-center gap-1.5 rounded-md border border-border px-3 py-2 text-sm hover:bg-surface-2"
            data-testid="test-phone-link"
          >
            <Smartphone aria-hidden className="size-4" />
            Open the test phone
          </Link>
        ) : null}
      </div>
    </section>
  );
}
