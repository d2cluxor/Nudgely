import { describe, expect, it } from 'vitest';
import {
  DEFAULT_BRAKE_SETTINGS,
  brakeText,
  canResumeBraked,
  evaluateBrake,
  sanitizeBrakeSettings,
  type BrakeStats,
} from './safety-brake';

const b = DEFAULT_BRAKE_SETTINGS;
const ok: BrakeStats = {
  attempts: 200,
  failed: 10,
  blocked: 1,
  spamLimited: 0,
  reached: 190,
  optOuts: 1,
  quality: 'GREEN',
  accountStatus: 'active',
};

describe('safety brake', () => {
  it('lets a healthy send continue', () => {
    expect(evaluateBrake(ok, b)).toEqual({ trip: false });
  });

  it('trips on a failure rate over the limit, with the numbers', () => {
    const d = evaluateBrake({ ...ok, failed: 70 }, b);
    expect(d).toMatchObject({
      trip: true,
      reason: 'failure_rate',
      detail: { failed: 70, attempts: 200, pct: 35, limit: 30 },
    });
    if (d.trip) expect(d.text).toBe('70 of the last 200 messages failed (35%, your limit is 30%).');
  });

  it('needs the minimum sample before a rate counts', () => {
    expect(evaluateBrake({ ...ok, attempts: 99, failed: 99, reached: 0, optOuts: 0 }, b).trip).toBe(
      false,
    );
    expect(evaluateBrake({ ...ok, attempts: 100, failed: 31 }, b).trip).toBe(true);
  });

  it('trips on blocks, opt-outs and Meta spam limits', () => {
    expect(evaluateBrake({ ...ok, blocked: 7 }, b)).toMatchObject({ reason: 'blocks' });
    expect(evaluateBrake({ ...ok, optOuts: 5 }, b)).toMatchObject({ reason: 'opt_outs' });
    expect(evaluateBrake({ ...ok, attempts: 5, spamLimited: 3 }, b)).toMatchObject({
      reason: 'spam_limit',
    });
  });

  it('trips at once on red quality or a restricted number, no sample needed', () => {
    expect(evaluateBrake({ ...ok, attempts: 0, quality: 'RED' }, b)).toMatchObject({
      reason: 'quality_red',
    });
    expect(
      evaluateBrake({ ...ok, attempts: 0, quality: 'RED' }, { ...b, onQualityRed: false }).trip,
    ).toBe(false);
    expect(evaluateBrake({ ...ok, accountStatus: 'restricted' }, b)).toMatchObject({
      reason: 'number_restricted',
    });
  });

  it('does nothing when turned off', () => {
    expect(
      evaluateBrake({ ...ok, failed: 200, quality: 'RED' }, { ...b, enabled: false }).trip,
    ).toBe(false);
  });

  it('keeps settings safe', () => {
    expect(sanitizeBrakeSettings(null)).toEqual(b);
    expect(
      sanitizeBrakeSettings({ failurePct: 'x', window: 10, minSample: 5000, enabled: false }),
    ).toMatchObject({
      failurePct: 30,
      window: 50,
      minSample: 50,
      enabled: false,
    });
  });

  it('only owners and admins resume', () => {
    expect(canResumeBraked('owner')).toBe(true);
    expect(canResumeBraked('admin')).toBe(true);
    expect(canResumeBraked('marketer')).toBe(false);
    expect(brakeText('number_restricted', { status: 'disconnected' })).toMatch(/not connected/);
  });
});
