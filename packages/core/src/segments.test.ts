import { describe, expect, it } from 'vitest';
import { countRules, describeRule, parseSegmentDefinition, type SegmentGroup } from './segments';

const good: SegmentGroup = {
  match: 'all',
  rules: [
    { field: 'consent', channel: 'whatsapp', purpose: 'marketing', op: 'is', value: 'granted' },
    { field: 'total_orders', op: 'gte', value: 2 },
    {
      match: 'any',
      rules: [
        { field: 'tag', op: 'has', value: 'VIP' },
        { field: 'last_order_at', op: 'within_days', value: 90 },
      ],
    },
  ],
};

describe('parseSegmentDefinition', () => {
  it('accepts and cleans a valid tree', () => {
    const r = parseSegmentDefinition(JSON.parse(JSON.stringify(good)));
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect((r.value.rules[2] as SegmentGroup).rules[0]).toEqual({
        field: 'tag',
        op: 'has',
        value: 'vip',
      });
      expect(countRules(r.value)).toBe(4);
    }
  });

  it('rejects bad shapes and values', () => {
    const bad = (rules: unknown[], match = 'all') => parseSegmentDefinition({ match, rules });
    expect(bad([], 'some').ok).toBe(false);
    expect(bad([{ field: 'password', op: 'is', value: 'x' }])).toEqual({
      ok: false,
      error: 'Unknown field.',
    });
    expect(bad([{ field: 'total_orders', op: 'gte', value: '2; drop table' }]).ok).toBe(false);
    expect(bad([{ field: 'total_orders', op: 'like', value: 2 }]).ok).toBe(false);
    expect(bad([{ field: 'total_orders', op: 'gte', value: 1.5 }]).ok).toBe(false);
    expect(bad([{ field: 'last_order_at', op: 'within_days', value: 0 }]).ok).toBe(false);
    expect(bad([{ field: 'created_at', op: 'never' }]).ok).toBe(false);
    expect(bad([{ field: 'tag', op: 'has', value: '   ' }]).ok).toBe(false);
    expect(bad([{ field: 'rfm_segment', op: 'is', value: 'whales' }]).ok).toBe(false);
    expect(bad([{ match: 'any', rules: [{ match: 'all', rules: [] }] }])).toEqual({
      ok: false,
      error: 'Groups can only be nested one level deep.',
    });
    expect(bad(Array(31).fill({ field: 'total_orders', op: 'gte', value: 1 })).ok).toBe(false);
  });

  it('drops empty sub-groups', () => {
    const r = parseSegmentDefinition({ match: 'all', rules: [{ match: 'any', rules: [] }] });
    expect(r).toEqual({ ok: true, value: { match: 'all', rules: [] } });
  });
});

describe('describeRule', () => {
  it('reads like a sentence', () => {
    expect(describeRule(good.rules[0] as never)).toBe('WhatsApp marketing consent is opted in');
    expect(describeRule({ field: 'total_spent', op: 'gt', value: 5000 })).toBe(
      'Total spent: more than ₹5,000',
    );
    expect(describeRule({ field: 'last_order_at', op: 'never' })).toBe('Has never ordered');
    expect(describeRule({ field: 'cod_cancelled', op: 'gte', value: 2 })).toBe(
      'COD orders cancelled: at least 2',
    );
    expect(describeRule({ field: 'has_email', op: 'is', value: false })).toBe('Has no email');
    expect(describeRule({ field: 'created_at', op: 'more_than_days_ago', value: 30 })).toBe(
      'Added to audience more than 30 days ago',
    );
  });
});
