import { RFM_INFO, type RfmCohort } from './rfm';

/**
 * Segment rules (FR-SEG-001): nested AND/OR groups of predicates over contacts, consent, orders
 * and COD history. Framework-free: the builder edits these in the browser, the server validates
 * with parseSegmentDefinition() and compiles them to parameterised SQL (packages/db/segments).
 */
export type CompareOp = 'gt' | 'gte' | 'lt' | 'lte' | 'eq';
export type DateOp = 'within_days' | 'more_than_days_ago' | 'never';

export type SegmentRule =
  | {
      field: 'consent';
      channel: 'whatsapp' | 'email';
      purpose: 'marketing' | 'transactional';
      op: 'is' | 'is_not';
      value: 'granted' | 'withdrawn' | 'unknown';
    }
  | { field: 'tag'; op: 'has' | 'not_has'; value: string }
  | { field: 'source' | 'city'; op: 'is' | 'is_not'; value: string }
  | { field: 'has_phone' | 'has_email'; op: 'is'; value: boolean }
  | { field: 'created_at'; op: Exclude<DateOp, 'never'>; value: number }
  | { field: 'last_order_at' | 'first_order_at'; op: DateOp; value?: number }
  | {
      field:
        | 'total_orders'
        | 'total_spent'
        | 'cod_orders'
        | 'cod_cancelled'
        | 'cod_unconfirmed'
        | 'prepaid_orders'
        | 'predicted_value';
      op: CompareOp;
      value: number;
    }
  | { field: 'rfm_segment'; op: 'is' | 'is_not'; value: string }
  // Predictions (C6, nightly): churn risk band, predicted value over the next year, next order date.
  | { field: 'churn_risk'; op: 'is' | 'is_not'; value: 'low' | 'medium' | 'high' }
  | { field: 'next_order_on'; op: 'within_next_days'; value: number }
  // Block risk (G6, nightly): chance the contact blocks, reports or opts out. No score yet = low.
  | { field: 'block_risk'; op: 'is' | 'is_not'; value: 'low' | 'medium' | 'high' };

export interface SegmentGroup {
  match: 'all' | 'any';
  rules: Array<SegmentRule | SegmentGroup>;
}

export const SEGMENT_LIMITS = { maxRules: 30, maxDepth: 2, maxDays: 3650, maxText: 100 } as const;

/** RFM cohort names (FR-SEG-004 list is a hypothesis; computed by the nightly RFM job). */
export const RFM_COHORTS = [
  'champions',
  'loyal',
  'potential_loyalists',
  'new',
  'promising',
  'needs_attention',
  'at_risk',
  'cant_lose',
  'hibernating',
  'lost',
] as const;

type FieldKind =
  | 'consent'
  | 'tag'
  | 'text'
  | 'bool'
  | 'date'
  | 'order_date'
  | 'number'
  | 'money'
  | 'rfm'
  | 'churn'
  | 'due';
export interface SegmentField {
  field: SegmentRule['field'];
  label: string;
  group: 'Profile' | 'Consent' | 'Orders' | 'COD history' | 'RFM' | 'Predictions';
  kind: FieldKind;
}

export const SEGMENT_FIELDS: SegmentField[] = [
  { field: 'consent', label: 'Consent', group: 'Consent', kind: 'consent' },
  { field: 'tag', label: 'Tag', group: 'Profile', kind: 'tag' },
  { field: 'source', label: 'Came from', group: 'Profile', kind: 'text' },
  { field: 'city', label: 'City', group: 'Profile', kind: 'text' },
  { field: 'has_phone', label: 'Has a mobile number', group: 'Profile', kind: 'bool' },
  { field: 'has_email', label: 'Has an email', group: 'Profile', kind: 'bool' },
  { field: 'created_at', label: 'Added to audience', group: 'Profile', kind: 'date' },
  { field: 'total_orders', label: 'Number of orders', group: 'Orders', kind: 'number' },
  { field: 'total_spent', label: 'Total spent (₹)', group: 'Orders', kind: 'money' },
  { field: 'last_order_at', label: 'Last order', group: 'Orders', kind: 'order_date' },
  { field: 'first_order_at', label: 'First order', group: 'Orders', kind: 'order_date' },
  { field: 'prepaid_orders', label: 'Prepaid orders', group: 'Orders', kind: 'number' },
  { field: 'cod_orders', label: 'COD orders', group: 'COD history', kind: 'number' },
  { field: 'cod_cancelled', label: 'COD orders cancelled', group: 'COD history', kind: 'number' },
  {
    field: 'cod_unconfirmed',
    label: 'COD orders never confirmed',
    group: 'COD history',
    kind: 'number',
  },
  { field: 'rfm_segment', label: 'RFM cohort', group: 'RFM', kind: 'rfm' },
  { field: 'churn_risk', label: 'Churn risk', group: 'Predictions', kind: 'churn' },
  {
    field: 'predicted_value',
    label: 'Predicted value, next 12 months (₹)',
    group: 'Predictions',
    kind: 'money',
  },
  { field: 'next_order_on', label: 'Next order predicted', group: 'Predictions', kind: 'due' },
  { field: 'block_risk', label: 'Block risk', group: 'Predictions', kind: 'churn' },
];

/** Fields filled by the nightly predictions run (segments using them refresh after it). */
export const PREDICTION_SEGMENT_FIELDS = [
  'churn_risk',
  'predicted_value',
  'next_order_on',
] as const;
const CHURN_VALUES = ['low', 'medium', 'high'] as const;
const CHURN_WORD: Record<(typeof CHURN_VALUES)[number], string> = {
  low: 'low',
  medium: 'medium',
  high: 'high',
};

export function isGroup(x: SegmentRule | SegmentGroup): x is SegmentGroup {
  return 'match' in x;
}

export function defaultRule(field: SegmentRule['field']): SegmentRule {
  switch (field) {
    case 'consent':
      return { field, channel: 'whatsapp', purpose: 'marketing', op: 'is', value: 'granted' };
    case 'tag':
      return { field, op: 'has', value: '' };
    case 'source':
    case 'city':
      return { field, op: 'is', value: '' };
    case 'has_phone':
    case 'has_email':
      return { field, op: 'is', value: true };
    case 'created_at':
      return { field, op: 'within_days', value: 30 };
    case 'last_order_at':
    case 'first_order_at':
      return { field, op: 'within_days', value: 90 };
    case 'rfm_segment':
      return { field, op: 'is', value: 'champions' };
    case 'churn_risk':
      return { field, op: 'is', value: 'high' };
    case 'block_risk':
      return { field, op: 'is_not', value: 'high' };
    case 'predicted_value':
      return { field, op: 'gte', value: 2000 };
    case 'next_order_on':
      return { field, op: 'within_next_days', value: 14 };
    default:
      return { field, op: 'gte', value: 1 };
  }
}

export function countRules(g: SegmentGroup): number {
  return g.rules.reduce((n, r) => n + (isGroup(r) ? countRules(r) : 1), 0);
}

/** Validates an untrusted rule tree. Returns the cleaned tree, or an error message. */
export function parseSegmentDefinition(
  input: unknown,
): { ok: true; value: SegmentGroup } | { ok: false; error: string } {
  let count = 0;
  const fail = (error: string) => ({ ok: false as const, error });
  const num = (v: unknown, max: number) =>
    typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= max ? v : null;
  const text = (v: unknown) =>
    typeof v === 'string' && v.trim().length > 0 && v.length <= SEGMENT_LIMITS.maxText
      ? v.trim()
      : null;

  function rule(r: Record<string, unknown>): SegmentRule | string {
    const op = r.op;
    switch (r.field) {
      case 'consent': {
        if (
          !['whatsapp', 'email'].includes(r.channel as string) ||
          !['marketing', 'transactional'].includes(r.purpose as string)
        )
          return 'Choose a consent channel and purpose.';
        if (
          !['is', 'is_not'].includes(op as string) ||
          !['granted', 'withdrawn', 'unknown'].includes(r.value as string)
        )
          return 'Choose a consent state.';
        return {
          field: 'consent',
          channel: r.channel,
          purpose: r.purpose,
          op,
          value: r.value,
        } as SegmentRule;
      }
      case 'tag': {
        const v = text(r.value);
        if (!v || !['has', 'not_has'].includes(op as string)) return 'Enter a tag.';
        return { field: 'tag', op: op as 'has', value: v.toLowerCase() };
      }
      case 'source':
      case 'city':
      case 'rfm_segment': {
        const v = text(r.value);
        if (!v || !['is', 'is_not'].includes(op as string)) return 'Enter a value.';
        if (r.field === 'rfm_segment' && !(RFM_COHORTS as readonly string[]).includes(v))
          return 'Choose an RFM cohort.';
        return { field: r.field, op: op as 'is', value: v } as SegmentRule;
      }
      case 'churn_risk':
        if (
          !['is', 'is_not'].includes(op as string) ||
          !(CHURN_VALUES as readonly unknown[]).includes(r.value)
        )
          return 'Choose a churn risk.';
        return { field: 'churn_risk', op: op as 'is', value: r.value as 'high' };
      case 'block_risk':
        if (
          !['is', 'is_not'].includes(op as string) ||
          !(CHURN_VALUES as readonly unknown[]).includes(r.value)
        )
          return 'Choose a block risk.';
        return { field: 'block_risk', op: op as 'is', value: r.value as 'high' };
      case 'next_order_on': {
        const days = num(r.value, 365);
        if (op !== 'within_next_days' || days === null || !Number.isInteger(days) || days < 1)
          return 'Enter a number of days between 1 and 365.';
        return { field: 'next_order_on', op: 'within_next_days', value: days };
      }
      case 'has_phone':
      case 'has_email':
        if (op !== 'is' || typeof r.value !== 'boolean') return 'Choose yes or no.';
        return { field: r.field, op: 'is', value: r.value };
      case 'created_at':
      case 'last_order_at':
      case 'first_order_at': {
        const ops =
          r.field === 'created_at'
            ? ['within_days', 'more_than_days_ago']
            : ['within_days', 'more_than_days_ago', 'never'];
        if (!ops.includes(op as string)) return 'Choose a time range.';
        if (op === 'never') return { field: r.field as 'last_order_at', op: 'never' };
        const days = num(r.value, SEGMENT_LIMITS.maxDays);
        if (days === null || !Number.isInteger(days) || days < 1)
          return `Enter a number of days between 1 and ${SEGMENT_LIMITS.maxDays}.`;
        return { field: r.field, op, value: days } as SegmentRule;
      }
      case 'total_orders':
      case 'total_spent':
      case 'predicted_value':
      case 'cod_orders':
      case 'cod_cancelled':
      case 'cod_unconfirmed':
      case 'prepaid_orders': {
        const v = num(r.value, 1e9);
        if (!['gt', 'gte', 'lt', 'lte', 'eq'].includes(op as string) || v === null)
          return 'Enter a number.';
        if (r.field !== 'total_spent' && r.field !== 'predicted_value' && !Number.isInteger(v))
          return 'Enter a whole number.';
        return { field: r.field, op: op as CompareOp, value: v };
      }
      default:
        return 'Unknown field.';
    }
  }

  function group(g: unknown, depth: number): SegmentGroup | string {
    if (!g || typeof g !== 'object') return 'Rules are not valid.';
    const o = g as Record<string, unknown>;
    if (o.match !== 'all' && o.match !== 'any') return 'Choose all or any.';
    if (!Array.isArray(o.rules)) return 'Rules are not valid.';
    const rules: Array<SegmentRule | SegmentGroup> = [];
    for (const r of o.rules as Array<Record<string, unknown>>) {
      if (r && typeof r === 'object' && 'match' in r) {
        if (depth >= SEGMENT_LIMITS.maxDepth) return 'Groups can only be nested one level deep.';
        const sub = group(r, depth + 1);
        if (typeof sub === 'string') return sub;
        if (sub.rules.length) rules.push(sub);
      } else {
        if (++count > SEGMENT_LIMITS.maxRules)
          return `Use at most ${SEGMENT_LIMITS.maxRules} rules.`;
        const parsed = rule(r ?? {});
        if (typeof parsed === 'string') return parsed;
        rules.push(parsed);
      }
    }
    return { match: o.match, rules };
  }

  const g = group(input, 1);
  return typeof g === 'string' ? fail(g) : { ok: true, value: g };
}

const OP_WORD: Record<CompareOp, string> = {
  gt: 'more than',
  gte: 'at least',
  lt: 'fewer than',
  lte: 'at most',
  eq: 'exactly',
};

/** Plain-English description, e.g. "WhatsApp marketing consent is opted in". */
export function describeRule(r: SegmentRule): string {
  const f = SEGMENT_FIELDS.find((x) => x.field === r.field)!;
  switch (r.field) {
    case 'consent': {
      const state = { granted: 'opted in', withdrawn: 'opted out', unknown: 'unknown' }[r.value];
      return `${r.channel === 'whatsapp' ? 'WhatsApp' : 'Email'} ${r.purpose === 'marketing' ? 'marketing' : 'order updates'} consent ${r.op === 'is' ? 'is' : 'is not'} ${state}`;
    }
    case 'tag':
      return `${r.op === 'has' ? 'Has' : 'Does not have'} tag “${r.value}”`;
    case 'source':
    case 'city':
    case 'rfm_segment':
      return `${f.label} ${r.op === 'is' ? 'is' : 'is not'} ${r.field === 'rfm_segment' ? (RFM_INFO[r.value as RfmCohort]?.label ?? r.value) : `“${r.value}”`}`;
    case 'churn_risk':
    case 'block_risk':
      return `${f.label} ${r.op === 'is' ? 'is' : 'is not'} ${CHURN_WORD[r.value]}`;
    case 'next_order_on':
      return `${f.label} in the next ${r.value} days (or overdue)`;
    case 'has_phone':
    case 'has_email':
      return r.value
        ? f.label
        : `${f.label.replace(/^Has/, 'Has no')}`
            .replace('Has no a ', 'Has no ')
            .replace('Has no an ', 'Has no ');
    case 'created_at':
    case 'last_order_at':
    case 'first_order_at':
      if (r.op === 'never')
        return r.field === 'last_order_at' || r.field === 'first_order_at'
          ? 'Has never ordered'
          : f.label;
      return `${f.label} ${r.op === 'within_days' ? 'in the last' : 'more than'} ${r.value} days${r.op === 'within_days' ? '' : ' ago'}`;
    default: {
      const money = r.field === 'total_spent' || r.field === 'predicted_value';
      const v = money ? `₹${r.value.toLocaleString('en-IN')}` : r.value.toLocaleString('en-IN');
      return `${f.label.replace(' (₹)', '')}: ${OP_WORD[r.op]} ${v}`;
    }
  }
}
