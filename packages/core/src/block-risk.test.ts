import { describe, expect, it } from 'vitest';
import {
  BLOCK_RISK_THRESHOLDS,
  blockRiskDefaultOn,
  blockRiskLevel,
  describeBlockRiskExclusion,
  scoreBlockRisk,
  type BlockRiskFeatures,
} from './block-risk';

const base: BlockRiskFeatures = {
  marketing7d: 0,
  marketing30d: 0,
  marketing90d: 0,
  read90d: 0,
  unreadStreak: 0,
  daysSinceEngaged: null,
  stopReplies: 0,
  optedOutElsewhere: false,
  stoppedMarketingErrors: 0,
  marketingLimitErrors: 0,
  everOrdered: false,
};

describe('scoreBlockRisk', () => {
  it('a new contact with no history is low risk', () => {
    const r = scoreBlockRisk(base);
    expect(r.level).toBe('low');
    expect(r.score).toBeCloseTo(1 / (1 + Math.exp(3.2)), 4);
    expect(r.factors).toEqual([]);
  });

  it('an engaged customer is lower still', () => {
    const r = scoreBlockRisk({
      ...base,
      marketing90d: 10,
      read90d: 9,
      daysSinceEngaged: 2,
      everOrdered: true,
    });
    expect(r.level).toBe('low');
    expect(r.score).toBeLessThan(scoreBlockRisk(base).score);
    expect(r.factors.map((f) => f.key)).toEqual(['engaged', 'customer']);
  });

  it('never reads, long unread streak and many sends: high', () => {
    const r = scoreBlockRisk({
      ...base,
      marketing7d: 4,
      marketing30d: 12,
      marketing90d: 20,
      read90d: 0,
      unreadStreak: 12,
      daysSinceEngaged: 150,
    });
    expect(r.level).toBe('high');
    expect(r.score).toBeGreaterThan(BLOCK_RISK_THRESHOLDS.high);
    expect(r.factors[0]!.key).toBe('unread_streak');
    expect(r.factors.find((f) => f.key === 'never_read')!.label).toContain('20');
    // Unread streak is capped.
    const capped = scoreBlockRisk({ ...base, unreadStreak: 50 });
    expect(capped.factors[0]!.weight).toBeCloseTo(1.8, 6);
  });

  it('STOP before, opted out elsewhere, Meta "stopped marketing" error', () => {
    const stop = scoreBlockRisk({ ...base, stopReplies: 1 });
    expect(stop.level).toBe('medium');
    const all = scoreBlockRisk({
      ...base,
      stopReplies: 2,
      optedOutElsewhere: true,
      stoppedMarketingErrors: 1,
    });
    expect(all.level).toBe('high');
    expect(all.factors.map((f) => f.key)).toEqual([
      'stop_reply',
      'stopped_marketing',
      'opted_out_elsewhere',
    ]);
    expect(all.factors[0]!.label).toBe('Replied STOP 2 times before');
  });

  it('low read rate grows as reads fall', () => {
    const half = scoreBlockRisk({ ...base, marketing90d: 10, read90d: 5 });
    const tenth = scoreBlockRisk({ ...base, marketing90d: 10, read90d: 1 });
    expect(half.factors).toEqual([]);
    expect(tenth.score).toBeGreaterThan(half.score);
  });

  it('levels', () => {
    expect(blockRiskLevel(0.5)).toBe('high');
    expect(blockRiskLevel(0.35)).toBe('high');
    expect(blockRiskLevel(0.2)).toBe('medium');
    expect(blockRiskLevel(0.05)).toBe('low');
  });
});

describe('defaults and wording', () => {
  it('on by default only when quality is yellow or red', () => {
    expect(blockRiskDefaultOn(['GREEN'])).toBe(false);
    expect(blockRiskDefaultOn([null])).toBe(false);
    expect(blockRiskDefaultOn([])).toBe(false);
    expect(blockRiskDefaultOn(['GREEN', 'YELLOW'])).toBe(true);
    expect(blockRiskDefaultOn(['red'])).toBe(true);
  });

  it('describes the exclusion', () => {
    expect(describeBlockRiskExclusion(0, [])).toBeNull();
    expect(describeBlockRiskExclusion(1, [])).toBe(
      '1 person likely to block is left out to protect your quality rating.',
    );
    expect(
      describeBlockRiskExclusion(1200, [
        { label: 'Never read', n: 900 },
        { label: 'Replied STOP before', n: 300 },
      ]),
    ).toBe(
      '1,200 people likely to block are left out to protect your quality rating: never read (900), replied stop before (300).',
    );
  });
});
