import { escapeHtmlText } from './release-notes';
import { variableSlots, type TemplateDraft } from './templates';
import { DEFAULT_BRAKE_SETTINGS, sanitizeBrakeSettings, type BrakeSettings } from './safety-brake';

/**
 * Health alerts to brand owners and admins (F3, migration 091). Merchants of rival apps say the
 * worst thing is messages that silently stop (token expired, number paused, quality drop) with
 * nobody told. A worker sweep (every few minutes, sooner after a Meta account or template
 * webhook) turns the brand's state into a list of conditions; this file holds the pure rules:
 * thresholds, which condition is an alert, dedupe and reminders, and the words people read.
 *
 * Dedupe: one open alert per kind and object (a number, a template, a campaign). A still-true
 * condition reminds at most once a day (sooner only when it gets worse, warning → danger); an
 * acknowledged alert stops reminding. When the condition clears the alert resolves and people
 * get a "back to normal" note. A condition that comes back within an hour of resolving reopens
 * the same alert quietly, so a flapping signal does not spam.
 */

export const HEALTH_ALERT_KINDS = [
  'sending_stopped',
  'failure_spike',
  'connection_broken',
  'number_quality',
  'number_restricted',
  'limit_reduced',
  'template_blocked',
  'webhooks_silent',
  'safety_brake',
] as const;
export type HealthAlertKind = (typeof HEALTH_ALERT_KINDS)[number];
export type HealthSeverity = 'warning' | 'danger';
export type HealthEvent = 'opened' | 'reminder' | 'resolved';

export const HEALTH_KIND_LABELS: Record<HealthAlertKind, string> = {
  sending_stopped: 'Sending stopped',
  failure_spike: 'Many messages failing',
  connection_broken: 'A connection is broken',
  number_quality: 'WhatsApp quality dropped',
  number_restricted: 'WhatsApp number restricted',
  limit_reduced: 'WhatsApp daily limit lowered',
  template_blocked: 'A template in use stopped working',
  webhooks_silent: 'No updates from Meta',
  safety_brake: 'Campaign paused by the safety brake',
};

export const isHealthAlertKind = (v: unknown): v is HealthAlertKind =>
  typeof v === 'string' && (HEALTH_ALERT_KINDS as readonly string[]).includes(v);

// ---------------------------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------------------------

export interface HealthThresholds {
  /** Sending stopped: hours with nothing sent while journeys or campaigns are live. */
  stoppedHours: number;
  /** Sending stopped only counts for brands that normally send at least this many a day. */
  stoppedBaselinePerDay: number;
  /** Failure spike: failed share of attempts in the last hour, in percent. */
  failurePct: number;
  /** Failure spike: fewest attempts in the hour before the rate counts. */
  failureMinAttempts: number;
  /** No status updates from Meta for this many hours while messages were sent. */
  webhookSilenceHours: number;
}

export const DEFAULT_THRESHOLDS: HealthThresholds = {
  stoppedHours: 12,
  stoppedBaselinePerDay: 10,
  failurePct: 20,
  failureMinAttempts: 50,
  webhookSilenceHours: 6,
};

export const THRESHOLD_RANGES: Record<keyof HealthThresholds, readonly [number, number]> = {
  stoppedHours: [2, 72],
  stoppedBaselinePerDay: [1, 100_000],
  failurePct: [5, 90],
  failureMinAttempts: [20, 100_000],
  webhookSilenceHours: [1, 72],
};

export interface AlertSettings {
  email: boolean;
  push: boolean;
  whatsapp: boolean;
  /** The owner's own number for WhatsApp alerts (E.164), or null. */
  alertPhone: string | null;
  /** An approved utility template for WhatsApp alerts (no variables, or one body variable). */
  alertTemplateId: string | null;
  /** Kinds that only show in the app and history (no email, push or WhatsApp). */
  muted: HealthAlertKind[];
  thresholds: HealthThresholds;
  brake: BrakeSettings;
}

export const DEFAULT_ALERT_SETTINGS: AlertSettings = {
  email: true,
  push: true,
  whatsapp: false,
  alertPhone: null,
  alertTemplateId: null,
  muted: [],
  thresholds: DEFAULT_THRESHOLDS,
  brake: DEFAULT_BRAKE_SETTINGS,
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const ALERT_PHONE_RE = /^\+[1-9]\d{7,14}$/;

export function clampNumber(v: unknown, [lo, hi]: readonly [number, number], dflt: number): number {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : typeof v === 'number' ? v : NaN;
  if (!Number.isFinite(n)) return dflt;
  return Math.min(hi, Math.max(lo, Math.round(n * 10) / 10));
}

/** Indian 10-digit numbers get +91; anything else must already be +E.164. */
export function normalizeAlertPhone(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const v = raw.replace(/[\s()-]/g, '');
  if (!v) return null;
  if (/^[6-9]\d{9}$/.test(v)) return `+91${v}`;
  if (/^0[6-9]\d{9}$/.test(v)) return `+91${v.slice(1)}`;
  if (/^91[6-9]\d{9}$/.test(v)) return `+${v}`;
  return ALERT_PHONE_RE.test(v) ? v : null;
}

/** Stored or submitted settings → complete settings in range (never throws). */
export function sanitizeAlertSettings(raw: unknown): AlertSettings {
  const o = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const t =
    o.thresholds && typeof o.thresholds === 'object'
      ? (o.thresholds as Record<string, unknown>)
      : {};
  const thresholds = Object.fromEntries(
    (Object.keys(DEFAULT_THRESHOLDS) as Array<keyof HealthThresholds>).map((k) => [
      k,
      clampNumber(t[k], THRESHOLD_RANGES[k], DEFAULT_THRESHOLDS[k]),
    ]),
  ) as unknown as HealthThresholds;
  for (const k of [
    'stoppedHours',
    'stoppedBaselinePerDay',
    'failureMinAttempts',
    'webhookSilenceHours',
  ] as const)
    thresholds[k] = Math.round(thresholds[k]);
  const muted = Array.isArray(o.muted) ? [...new Set(o.muted.filter(isHealthAlertKind))] : [];
  return {
    email: typeof o.email === 'boolean' ? o.email : DEFAULT_ALERT_SETTINGS.email,
    push: typeof o.push === 'boolean' ? o.push : DEFAULT_ALERT_SETTINGS.push,
    whatsapp: typeof o.whatsapp === 'boolean' ? o.whatsapp : false,
    alertPhone: normalizeAlertPhone(o.alertPhone),
    alertTemplateId:
      typeof o.alertTemplateId === 'string' && UUID_RE.test(o.alertTemplateId)
        ? o.alertTemplateId
        : null,
    muted,
    thresholds,
    brake: sanitizeBrakeSettings(o.brake),
  };
}

/** Problems with what someone typed in Settings → Alerts (plain words, for the form). */
export function alertSettingsProblems(input: {
  whatsapp: boolean;
  alertPhoneRaw: string;
  alertTemplateId: string | null;
}): string[] {
  const out: string[] = [];
  const phone = normalizeAlertPhone(input.alertPhoneRaw);
  if (input.alertPhoneRaw.trim() && !phone)
    out.push('Enter the alert phone as a 10-digit Indian mobile number or in +country format.');
  if (input.whatsapp && !phone) out.push('Add an alert phone to get alerts on WhatsApp.');
  if (input.whatsapp && !input.alertTemplateId)
    out.push('Choose an approved utility template for WhatsApp alerts.');
  return out;
}

/**
 * Whether a template can carry an alert: approved utility, plain or text header without
 * variables, and no variable except one in the body (we put the alert text there).
 */
export function alertTemplateFit(
  d: Pick<
    TemplateDraft,
    'category' | 'header' | 'body' | 'buttons' | 'variables' | 'name' | 'language' | 'footer'
  >,
): {
  ok: boolean;
  bodyVariable: boolean;
  reason?: string;
} {
  if (d.category !== 'utility')
    return { ok: false, bodyVariable: false, reason: 'not a utility template' };
  if (d.header.type !== 'none' && d.header.type !== 'text')
    return { ok: false, bodyVariable: false, reason: 'has a media header' };
  const slots = variableSlots(d as TemplateDraft).map((s) => s.slot);
  if (slots.some((s) => s !== 'body.1'))
    return { ok: false, bodyVariable: false, reason: 'needs more than one value' };
  return { ok: true, bodyVariable: slots.includes('body.1') };
}

// ---------------------------------------------------------------------------------------------
// Conditions (what is wrong right now)
// ---------------------------------------------------------------------------------------------

export interface HealthCondition {
  kind: HealthAlertKind;
  /** Stable id of the thing the alert is about: "brand", "account:<id>", "template:<id>"… */
  objectKey: string;
  severity: HealthSeverity;
  details: Record<string, unknown>;
}

export interface FailureStats {
  attempts: number;
  failed: number;
  reasons: Array<{ code: string; n: number }>;
}

export function failureSpikeCondition(
  s: FailureStats,
  t: HealthThresholds,
): HealthCondition | null {
  if (s.attempts < t.failureMinAttempts || s.attempts <= 0) return null;
  const pct = (s.failed / s.attempts) * 100;
  if (pct <= t.failurePct) return null;
  return {
    kind: 'failure_spike',
    objectKey: 'brand',
    severity: pct >= Math.max(50, t.failurePct * 2) ? 'danger' : 'warning',
    details: {
      attempts: s.attempts,
      failed: s.failed,
      pct: Math.round(pct * 10) / 10,
      reasons: [...s.reasons].sort((a, b) => b.n - a.n).slice(0, 5),
    },
  };
}

export interface StoppedStats {
  /** Active journeys or running campaigns. */
  liveJourneys: number;
  liveCampaigns: number;
  lastSentAt: Date | null;
  /** Messages sent in the 7 days before the quiet window. */
  sentPrev7d: number;
  /** Messages due (journey, or a running campaign) still waiting. */
  waiting: number;
  oldestWaitingAt: Date | null;
}

export function sendingStoppedCondition(
  s: StoppedStats,
  t: HealthThresholds,
  now: Date,
): HealthCondition | null {
  if (s.liveJourneys + s.liveCampaigns === 0) return null;
  const windowMs = t.stoppedHours * 3_600_000;
  const quiet = !s.lastSentAt || now.getTime() - s.lastSentAt.getTime() >= windowMs;
  if (!quiet) return null;
  const usuallySends = s.sentPrev7d / 7 >= t.stoppedBaselinePerDay;
  const stuck =
    s.waiting > 0 && !!s.oldestWaitingAt && now.getTime() - s.oldestWaitingAt.getTime() >= windowMs;
  if (!usuallySends && !stuck) return null;
  return {
    kind: 'sending_stopped',
    objectKey: 'brand',
    severity: 'danger',
    details: {
      hours: t.stoppedHours,
      lastSentAt: s.lastSentAt?.toISOString() ?? null,
      usualPerDay: Math.round(s.sentPrev7d / 7),
      waiting: s.waiting,
      liveJourneys: s.liveJourneys,
      liveCampaigns: s.liveCampaigns,
    },
  };
}

export interface NumberState {
  accountId: string;
  phone: string | null;
  status: string;
  quality: string | null;
  tier: string | null;
  /** The highest tier seen (or accepted by the owner) for this number. */
  baselineTier: string | null;
}

/** Meta's messaging tiers, smallest first (TIER_250 … TIER_UNLIMITED). Unknown → -1. */
export function tierRank(tier: string | null | undefined): number {
  if (!tier) return -1;
  const t = tier.toUpperCase().replace(/^TIER_/, '');
  const order = ['50', '250', '1K', '2K', '10K', '100K', 'UNLIMITED'];
  const i = order.indexOf(t);
  return i;
}

export function tierLabel(tier: string | null | undefined): string {
  if (!tier) return 'unknown';
  const t = tier.toUpperCase().replace(/^TIER_/, '');
  return t === 'UNLIMITED'
    ? 'unlimited'
    : `${t.replace('K', ',000').replace('100,000', '1,00,000')} people a day`;
}

export function numberConditions(nums: NumberState[]): HealthCondition[] {
  const out: HealthCondition[] = [];
  for (const n of nums) {
    const key = `account:${n.accountId}`;
    const base = { accountId: n.accountId, phone: n.phone };
    if (n.status === 'restricted')
      out.push({
        kind: 'number_restricted',
        objectKey: key,
        severity: 'danger',
        details: { ...base, status: n.status },
      });
    const q = (n.quality ?? '').toUpperCase();
    if (q === 'YELLOW' || q === 'RED')
      out.push({
        kind: 'number_quality',
        objectKey: key,
        severity: q === 'RED' ? 'danger' : 'warning',
        details: { ...base, quality: q },
      });
    const now = tierRank(n.tier);
    const was = tierRank(n.baselineTier);
    if (now >= 0 && was >= 0 && now < was)
      out.push({
        kind: 'limit_reduced',
        objectKey: key,
        severity: 'warning',
        details: { ...base, tier: n.tier, previousTier: n.baselineTier },
      });
  }
  return out;
}

export type ConnectionWhat =
  'whatsapp' | 'email' | 'sms' | 'shopify' | 'payment_gateway' | 'data_export';
export interface BrokenConnection {
  what: ConnectionWhat;
  objectId: string;
  label: string | null;
  error: string | null;
}

export function connectionConditions(list: BrokenConnection[]): HealthCondition[] {
  return list.map((c) => ({
    kind: 'connection_broken' as const,
    objectKey: `${c.what}:${c.objectId}`,
    severity:
      c.what === 'payment_gateway' || c.what === 'data_export'
        ? ('warning' as const)
        : ('danger' as const),
    details: { what: c.what, id: c.objectId, label: c.label, error: c.error },
  }));
}

export interface BlockedTemplate {
  templateId: string;
  name: string;
  status: string;
  reason: string | null;
  journeys: Array<{ id: string; name: string }>;
  campaigns: Array<{ id: string; name: string }>;
}

export function templateConditions(list: BlockedTemplate[]): HealthCondition[] {
  return list
    .filter(
      (t) =>
        t.journeys.length + t.campaigns.length > 0 &&
        ['paused', 'disabled', 'rejected'].includes(t.status),
    )
    .map((t) => ({
      kind: 'template_blocked' as const,
      objectKey: `template:${t.templateId}`,
      severity: t.status === 'paused' ? ('warning' as const) : ('danger' as const),
      details: {
        templateId: t.templateId,
        name: t.name,
        status: t.status,
        reason: t.reason,
        journeys: t.journeys.slice(0, 5),
        campaigns: t.campaigns.slice(0, 5),
        uses: t.journeys.length + t.campaigns.length,
      },
    }));
}

export interface WebhookSilence {
  accountId: string;
  phone: string | null;
  /** Messages sent from the number in the window (older than 15 minutes). */
  sent: number;
  lastWebhookAt: Date | null;
}

export const WEBHOOK_SILENCE_MIN_SENT = 20;

export function webhookSilenceConditions(
  list: WebhookSilence[],
  t: HealthThresholds,
  now: Date,
): HealthCondition[] {
  const windowMs = t.webhookSilenceHours * 3_600_000;
  return list
    .filter(
      (w) =>
        w.sent >= WEBHOOK_SILENCE_MIN_SENT &&
        (!w.lastWebhookAt || now.getTime() - w.lastWebhookAt.getTime() >= windowMs),
    )
    .map((w) => ({
      kind: 'webhooks_silent' as const,
      objectKey: `account:${w.accountId}`,
      severity: 'warning' as const,
      details: {
        accountId: w.accountId,
        phone: w.phone,
        sent: w.sent,
        hours: t.webhookSilenceHours,
        lastWebhookAt: w.lastWebhookAt?.toISOString() ?? null,
      },
    }));
}

export interface BrakedCampaign {
  campaignId: string;
  name: string;
  reason: string;
  text: string;
  detail: Record<string, unknown>;
}

export function brakeConditions(list: BrakedCampaign[]): HealthCondition[] {
  return list.map((c) => ({
    kind: 'safety_brake' as const,
    objectKey: `campaign:${c.campaignId}`,
    severity: 'danger' as const,
    details: {
      campaignId: c.campaignId,
      name: c.name,
      reason: c.reason,
      text: c.text,
      ...c.detail,
    },
  }));
}

// ---------------------------------------------------------------------------------------------
// Reconcile: open, remind, update, resolve
// ---------------------------------------------------------------------------------------------

export interface OpenAlertState {
  id: string;
  kind: HealthAlertKind;
  objectKey: string;
  severity: HealthSeverity;
  lastNotifiedAt: Date;
  acknowledgedAt: Date | null;
}

export interface RecentResolved {
  id: string;
  kind: HealthAlertKind;
  objectKey: string;
  resolvedAt: Date;
}

export const REMIND_EVERY_HOURS = 24;
export const QUIET_REOPEN_MINUTES = 60;

export interface ReconcilePlan {
  /** New alerts: tell people. */
  open: HealthCondition[];
  /** A recently resolved alert came back: reopen it without telling anyone again. */
  reopen: Array<{ id: string; condition: HealthCondition }>;
  /** Still true and due a reminder (daily) or worse than before: tell people again. */
  remind: Array<{ id: string; condition: HealthCondition }>;
  /** Still true, nothing to send: refresh what we know. */
  update: Array<{ id: string; condition: HealthCondition }>;
  /** Cleared: close and send "back to normal". */
  resolve: OpenAlertState[];
}

const keyOf = (x: { kind: string; objectKey: string }) => `${x.kind}|${x.objectKey}`;

/**
 * Decides what to do with each condition and open alert. `scope` lists the kinds that were
 * evaluated this time; an open alert of a kind outside it is left alone (its data was not read).
 */
export function reconcileAlerts(
  open: OpenAlertState[],
  conditions: HealthCondition[],
  opts: { now: Date; scope?: readonly HealthAlertKind[]; recentlyResolved?: RecentResolved[] },
): ReconcilePlan {
  const plan: ReconcilePlan = { open: [], reopen: [], remind: [], update: [], resolve: [] };
  const scope = new Set(opts.scope ?? HEALTH_ALERT_KINDS);
  const byKey = new Map(open.map((a) => [keyOf(a), a]));
  const seen = new Set<string>();
  const recent = new Map<string, RecentResolved>();
  for (const r of opts.recentlyResolved ?? [])
    if (opts.now.getTime() - r.resolvedAt.getTime() <= QUIET_REOPEN_MINUTES * 60_000) {
      const k = keyOf(r);
      const have = recent.get(k);
      if (!have || have.resolvedAt < r.resolvedAt) recent.set(k, r);
    }
  for (const c of conditions) {
    const k = keyOf(c);
    if (seen.has(k)) continue; // one alert per kind and object
    seen.add(k);
    const a = byKey.get(k);
    if (!a) {
      const r = recent.get(k);
      if (r) plan.reopen.push({ id: r.id, condition: c });
      else plan.open.push(c);
      continue;
    }
    const worse = a.severity === 'warning' && c.severity === 'danger';
    const due =
      !a.acknowledgedAt &&
      opts.now.getTime() - a.lastNotifiedAt.getTime() >= REMIND_EVERY_HOURS * 3_600_000;
    if (worse || due) plan.remind.push({ id: a.id, condition: c });
    else plan.update.push({ id: a.id, condition: c });
  }
  for (const a of open) if (scope.has(a.kind) && !seen.has(keyOf(a))) plan.resolve.push(a);
  return plan;
}

// ---------------------------------------------------------------------------------------------
// Words
// ---------------------------------------------------------------------------------------------

export interface AlertCopy {
  title: string;
  body: string;
  /** Path inside the workspace, starting with '/'. */
  href: string;
  tone: 'info' | 'warning' | 'danger';
}

const str = (v: unknown) => (typeof v === 'string' && v ? v : null);
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : Number(v) || 0);
const n = (v: number) => v.toLocaleString('en-IN');
const UUID = (v: unknown) => (typeof v === 'string' && UUID_RE.test(v) ? v : null);

const ERROR_WORDS: Record<string, string> = {
  invalid_recipient: 'not on WhatsApp or wrong number',
  not_opted_in: 'customer stopped marketing messages',
  quality_paused: 'Meta limited the number for spam',
  template_not_approved: 'template not approved',
  auth_expired: 'Meta access expired',
  rate_limited: 'sending too fast',
  tier_exceeded: 'daily limit reached',
  outside_service_window: 'outside the 24-hour reply window',
  bad_request: 'message rejected',
  provider_unavailable: 'Meta not answering',
  outcome_unknown: 'outcome unknown',
  '131026': 'not on WhatsApp or wrong number',
  '131049': 'Meta held it back to keep engagement healthy',
  '131050': 'customer stopped marketing messages',
  '131048': 'Meta limited the number for spam',
  '131047': 'outside the 24-hour reply window',
  hard_bounce: 'email bounced',
};

export function failureReasonWords(code: string): string {
  return ERROR_WORDS[code] ?? code.replace(/_/g, ' ');
}

const WHAT_WORDS: Record<ConnectionWhat, { name: string; fix: string; href: string }> = {
  whatsapp: {
    name: 'WhatsApp connection',
    fix: 'Meta no longer accepts the access for this number, so nothing can be sent from it. Reconnect it in Settings → Channels.',
    href: '/settings/channels',
  },
  email: {
    name: 'Email sending domain',
    fix: 'The DNS records for the sending domain are missing or wrong, so emails cannot go out. Check them in Settings → Channels → Email.',
    href: '/settings/channels',
  },
  sms: {
    name: 'SMS sender',
    fix: 'The SMS provider is refusing messages. Check the sender and DLT details in Settings → Channels.',
    href: '/settings/channels',
  },
  shopify: {
    name: 'Shopify store',
    fix: 'The store connection is broken, so new orders and carts do not reach journeys. Reconnect it in Settings → Store.',
    href: '/settings/store',
  },
  payment_gateway: {
    name: 'Payment gateway',
    fix: 'The gateway keys stopped working, so payment links cannot be made. Check them in Settings → Payments.',
    href: '/settings/payments',
  },
  data_export: {
    name: 'Data warehouse export',
    fix: 'The last few exports to your warehouse failed, so new data is not reaching it. Open Settings → Data export to see the error and fix the key or permissions.',
    href: '/settings/data-export',
  },
};

/** The plain-words alert for the bell, email, push and WhatsApp. */
export function healthAlertCopy(
  kind: HealthAlertKind,
  d: Record<string, unknown>,
  event: HealthEvent = 'opened',
): AlertCopy {
  if (event === 'resolved') {
    const what = HEALTH_KIND_LABELS[kind].replace(/^./, (c) => c.toLowerCase());
    return {
      title: `Back to normal: ${HEALTH_KIND_LABELS[kind]}`,
      body: resolvedBody(kind, d) ?? `The problem (${what}) has cleared. Nothing else to do.`,
      href: `/settings/alerts/history`,
      tone: 'info',
    };
  }
  const again = event === 'reminder' ? 'Still happening: ' : '';
  switch (kind) {
    case 'sending_stopped': {
      const last = str(d.lastSentAt);
      return {
        title: `${again}No messages sent for ${num(d.hours)} hours`,
        body: `You have ${num(d.liveJourneys)} live journeys and ${num(d.liveCampaigns)} sending campaigns, but nothing went out${last ? ' since the last send' : ''}.${num(d.waiting) ? ` ${n(num(d.waiting))} messages are waiting.` : ''} Check Settings → Channels and your plan.`,
        href: '/settings/channels',
        tone: 'danger',
      };
    }
    case 'failure_spike': {
      const reasons = Array.isArray(d.reasons)
        ? (d.reasons as Array<{ code?: unknown; n?: unknown }>)
        : [];
      const top = reasons
        .slice(0, 3)
        .map((r) => `${failureReasonWords(String(r.code ?? 'unknown'))} (${n(num(r.n))})`)
        .join(', ');
      return {
        title: `${again}${num(d.pct)}% of messages failed in the last hour`,
        body: `${n(num(d.failed))} of ${n(num(d.attempts))} messages failed.${top ? ` Top reasons: ${top}.` : ''} See every reason in Analytics.`,
        href: '/analytics?view=delivery&days=1',
        tone: d.pct && num(d.pct) >= 50 ? 'danger' : 'warning',
      };
    }
    case 'connection_broken': {
      const what = (str(d.what) ?? 'whatsapp') as ConnectionWhat;
      const w = WHAT_WORDS[what] ?? WHAT_WORDS.whatsapp;
      const label = str(d.label);
      return {
        title: `${again}${w.name} needs attention${label ? `: ${label}` : ''}`,
        body: w.fix,
        href: w.href,
        tone: what === 'payment_gateway' || what === 'data_export' ? 'warning' : 'danger',
      };
    }
    case 'number_quality': {
      const red = str(d.quality) === 'RED';
      return {
        title: `${again}WhatsApp quality is ${red ? 'low (red)' : 'medium (yellow)'}${str(d.phone) ? ` for ${str(d.phone)}` : ''}`,
        body: red
          ? 'Customers are blocking or reporting your messages. Meta may lower your daily limit or pause the number. Send fewer offers, only to people who opted in, and check the safety brake settings.'
          : 'More customers than usual are blocking or ignoring messages. Send fewer offers and check which templates get blocked.',
        href: '/settings/channels',
        tone: red ? 'danger' : 'warning',
      };
    }
    case 'number_restricted':
      return {
        title: `${again}WhatsApp number restricted${str(d.phone) ? `: ${str(d.phone)}` : ''}`,
        body: 'Meta restricted this number, so business messages cannot be sent from it. Open WhatsApp Manager to see why and appeal.',
        href: '/settings/channels',
        tone: 'danger',
      };
    case 'limit_reduced':
      return {
        title: `${again}WhatsApp daily limit lowered${str(d.phone) ? ` for ${str(d.phone)}` : ''}`,
        body: `Meta lowered the number's limit from ${tierLabel(str(d.previousTier))} to ${tierLabel(str(d.tier))}. Big campaigns will take longer or stop at the limit.`,
        href: '/settings/channels',
        tone: 'warning',
      };
    case 'template_blocked': {
      const status = str(d.status) ?? 'paused';
      const uses = num(d.uses);
      return {
        title: `${again}Template ${str(d.name) ?? ''} is ${status}`.replace('  ', ' '),
        body: `Meta ${status === 'rejected' ? 'rejected' : status === 'disabled' ? 'turned off' : 'paused'} it${str(d.reason) ? ` (${str(d.reason)})` : ''}. It is used by ${uses} live ${uses === 1 ? 'journey or campaign' : 'journeys and campaigns'}, whose messages will not go out. Fix the template or pick another.`,
        href: UUID(d.templateId) ? `/templates/${d.templateId as string}` : '/templates',
        tone: status === 'paused' ? 'warning' : 'danger',
      };
    }
    case 'webhooks_silent':
      return {
        title: `${again}No updates from Meta for ${num(d.hours)} hours`,
        body: `${n(num(d.sent))} messages were sent${str(d.phone) ? ` from ${str(d.phone)}` : ''} but Meta sent no delivery updates or replies. The webhook link may be broken; reconnect the number in Settings → Channels.`,
        href: '/settings/channels',
        tone: 'warning',
      };
    case 'safety_brake': {
      const c = UUID(d.campaignId);
      return {
        title: `${again}Campaign ${str(d.name) ?? ''} paused by the safety brake`.replace(
          '  ',
          ' ',
        ),
        body: `${str(d.text) ?? 'A warning sign showed up while sending.'} It will not restart by itself: an owner or admin can resume or cancel it.`,
        href: c ? `/campaigns/${c}` : '/campaigns',
        tone: 'danger',
      };
    }
  }
}

function resolvedBody(kind: HealthAlertKind, d: Record<string, unknown>): string | null {
  switch (kind) {
    case 'sending_stopped':
      return 'Messages are going out again.';
    case 'failure_spike':
      return 'Failures are back under your limit.';
    case 'connection_broken': {
      const what = (str(d.what) ?? 'whatsapp') as ConnectionWhat;
      return `${(WHAT_WORDS[what] ?? WHAT_WORDS.whatsapp).name} works again.`;
    }
    case 'number_quality':
      return 'WhatsApp quality is back to high (green).';
    case 'number_restricted':
      return 'The number can send business messages again.';
    case 'limit_reduced':
      return 'The daily limit is back up (or you accepted the new one).';
    case 'template_blocked':
      return 'The template works again, or nothing live uses it now.';
    case 'webhooks_silent':
      return 'Updates from Meta are arriving again.';
    case 'safety_brake':
      return 'The campaign was resumed or cancelled.';
  }
}

const clip = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

/** The alert email: one per alert event and person. */
export function healthAlertEmail(input: {
  to: string;
  name: string | null;
  brandName: string;
  copy: AlertCopy;
  url: string;
  settingsUrl: string;
}): { to: string; subject: string; text: string; html: string } {
  const { copy } = input;
  const subject = clip(
    `${copy.tone === 'info' ? '' : '[Action needed] '}${input.brandName}: ${copy.title}`,
    160,
  );
  const hello = input.name ? `Hi ${input.name.split(/\s+/)[0]},` : 'Hi,';
  const why = `You get this because you are an owner or admin of ${input.brandName} on Nudgely.`;
  const text = [
    hello,
    copy.title,
    copy.body,
    `Open: ${input.url}`,
    `${why} Choose which alerts you get: ${input.settingsUrl}`,
  ].join('\n\n');
  const e = escapeHtmlText;
  const color =
    copy.tone === 'danger' ? '#b91c1c' : copy.tone === 'warning' ? '#b45309' : '#047857';
  const html = `<!doctype html><html lang="en"><body style="margin:0;background:#f8fafc;font-family:Inter,Arial,sans-serif;color:#0f172a">
<div style="max-width:520px;margin:0 auto;padding:32px 24px">
<p style="color:#4338ca;font-weight:600;font-size:18px;margin:0 0 24px">Nudgely</p>
<div style="background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:24px">
<p style="margin:0 0 8px;font-size:13px;font-weight:600;color:${color}">${e(copy.tone === 'info' ? 'Back to normal' : 'Alert')} · ${e(input.brandName)}</p>
<h1 style="font-size:22px;line-height:30px;margin:0 0 16px">${e(copy.title)}</h1>
<p style="margin:0 0 16px">${e(hello)}</p>
<p style="margin:0 0 16px">${e(copy.body)}</p>
<p style="margin:24px 0"><a href="${e(input.url)}" style="background:#4338ca;color:#fff;padding:12px 20px;border-radius:8px;text-decoration:none;font-weight:600;display:inline-block">Open Nudgely</a></p>
</div><p style="font-size:13px;color:#475569;margin:16px 0 0">${e(why)} <a href="${e(input.settingsUrl)}" style="color:#475569">Choose which alerts you get</a>.</p></div></body></html>`;
  return { to: input.to, subject, text, html };
}

/** The push to a phone or computer (same shape as the inbox pushes). */
export function healthAlertPush(p: {
  slug: string;
  alertId: string;
  event: HealthEvent;
  copy: AlertCopy;
}) {
  return {
    title: clip(p.copy.title, 80),
    body: clip(p.copy.body.replace(/\s+/g, ' '), 160),
    url: `/w/${p.slug}${p.copy.href}`,
    tag: `alert-${p.alertId}-${p.event}`,
  };
}

/** One line for a WhatsApp template body variable (Meta allows no new lines or tabs there). */
export function healthAlertWhatsAppText(brandName: string, copy: AlertCopy): string {
  return clip(
    `${brandName}: ${copy.title}. ${copy.body}`.replace(/[\r\n\t]+/g, ' ').replace(/ {4,}/g, '   '),
    900,
  );
}

/** The bell entry for a `health_alert` notification (payload: kind, event, details). */
export function describeHealthAlertNotification(payload: Record<string, unknown>): AlertCopy {
  const kind = isHealthAlertKind(payload.kind) ? payload.kind : null;
  const event: HealthEvent =
    payload.event === 'resolved' || payload.event === 'reminder' ? payload.event : 'opened';
  const details =
    payload.details && typeof payload.details === 'object'
      ? (payload.details as Record<string, unknown>)
      : {};
  if (!kind)
    return {
      title: 'Health alert',
      body: 'Something needs attention.',
      href: '/settings/alerts/history',
      tone: 'warning',
    };
  return healthAlertCopy(kind, details, event);
}
