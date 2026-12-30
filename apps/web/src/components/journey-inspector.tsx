'use client';

import { Plus, Trash2, X } from 'lucide-react';
import { REC_STRATEGIES, REC_STRATEGY_LABELS } from '@nudgely/core/recommendations';
import {
  GOAL_OPTIONS,
  RULE_FIELDS,
  RULE_OPERATORS,
  choiceId,
  choiceLabel,
  fromDuration,
  replyStepAfter,
  ruleField,
  setGoals,
  toDuration,
  updateNode,
  type DurationUnit,
} from '@nudgely/core/journey-editor';
import {
  NODE_TYPE_LABELS,
  TRIGGER_NODE,
  describeDuration,
  freeFormWarnings,
  isFreeFormStep,
  type StepMedia,
  describeRules,
  isEventWait,
  type JourneyDefinition,
  type JourneyNode,
  type Rule,
  type RuleGroup,
  type RuleOperator,
  type WaitChoice,
} from '@nudgely/core/journeys';
import type { TemplateOption } from '@nudgely/db';
import {
  ButtonsStepForm,
  MediaSourcePicker,
  MediaStepForm,
  type MediaOptions,
} from './journey-media-forms';

export interface EditorOptions extends MediaOptions {
  templates: TemplateOption[];
  emailTemplates: Array<{ id: string; name: string; purpose: string }>;
  smsTemplates: Array<{ id: string; name: string; purpose: string; ready: boolean }>;
  triggers: Array<{ value: string; label: string }>;
  /** G2: code pools a send step can hand out codes from. */
  discountPools?: Array<{ id: string; name: string; description: string }>;
}

type Choice = WaitChoice & { label?: string };

const input =
  'mt-1 block w-full rounded-md border border-border bg-bg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-primary disabled:opacity-60';
const small =
  'rounded-md border border-border bg-bg px-2 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-primary';

export const isPaymentLink = (n: JourneyNode) =>
  n.type === 'webhook_call' && n.config.action === 'create_payment_link';

export function typeLabel(n: JourneyNode): string {
  if (isPaymentLink(n)) return 'Payment link';
  if (isEventWait(n)) return 'Wait for payment';
  return NODE_TYPE_LABELS[n.type] ?? n.type;
}

/** One line under a step's name on the canvas. */
export function stepSummary(n: JourneyNode, o: EditorOptions): string {
  const c = n.config;
  switch (n.type) {
    case 'send_whatsapp': {
      if (typeof c.session_text === 'string')
        return `Chat reply: “${c.session_text.slice(0, 60)}${c.session_text.length > 60 ? '…' : ''}”`;
      const t = o.templates.find((x) => x.id === c.template_id);
      return t
        ? `Template ${t.name}${t.status === 'approved' ? '' : ` (${t.status})`}`
        : 'Choose a template';
    }
    case 'send_email': {
      const t = o.emailTemplates.find((x) => x.id === c.email_template_id);
      return t ? `Email ${t.name}` : 'Choose an email';
    }
    case 'send_sms': {
      const t = o.smsTemplates.find((x) => x.id === c.sms_template_id);
      return t ? `SMS ${t.name}${t.ready ? '' : ' (needs DLT id)'}` : 'Choose an SMS';
    }
    case 'send_buttons': {
      const body = typeof c.body === 'string' ? c.body : '';
      return `${c.style === 'list' ? 'List' : 'Buttons'}: “${body.slice(0, 50)}${body.length > 50 ? '…' : ''}”`;
    }
    case 'send_media': {
      const m = c.media as StepMedia | undefined;
      const noun = { image: 'photo', video: 'video', document: 'PDF', sticker: 'sticker' }[
        m?.kind ?? 'image'
      ];
      return m?.file_id || m?.url ? `Sends a ${noun}` : `Choose the ${noun}`;
    }
    case 'wait_delay':
      return c.relative_to === 'enrollment_start'
        ? `Until ${describeDuration(c.duration)} after the start`
        : `For ${describeDuration(c.duration)}`;
    case 'wait_until_event':
      return isEventWait(n)
        ? `Up to ${describeDuration(c.timeout)} to pay`
        : `Up to ${describeDuration(c.timeout)} for an answer`;
    case 'condition':
      return describeRules(c.if as RuleGroup | undefined);
    case 'update_contact': {
      const tags = Array.isArray(c.add_tags) ? (c.add_tags as string[]) : [];
      const attrs =
        c.set_attributes && typeof c.set_attributes === 'object'
          ? Object.keys(c.set_attributes)
          : [];
      return tags.length
        ? `Add tag ${tags.join(', ')}`
        : attrs.length
          ? `Save ${attrs.join(', ')}`
          : 'Choose what to save';
    }
    case 'commerce_action':
      return c.value ? `Tag the order “${String(c.value)}”` : 'Choose a tag';
    case 'webhook_call':
      return isPaymentLink(n)
        ? 'Creates a payment link for the order'
        : 'Not available yet: skipped';
    case 'exit':
      return 'The journey ends';
    default:
      return '';
  }
}

function DurationInput({
  id,
  label,
  value,
  onChange,
  disabled,
}: {
  id: string;
  label: string;
  value: unknown;
  onChange: (iso: string) => void;
  disabled: boolean;
}) {
  const d = fromDuration(value);
  return (
    <fieldset>
      <legend className="text-sm font-medium">{label}</legend>
      <div className="mt-1 flex gap-2">
        <label className="sr-only" htmlFor={`${id}-n`}>
          Amount
        </label>
        <input
          id={`${id}-n`}
          type="number"
          min={1}
          max={999}
          value={d.amount}
          disabled={disabled}
          onChange={(e) => onChange(toDuration(Number(e.target.value) || 1, d.unit))}
          className={`${small} w-24`}
        />
        <label className="sr-only" htmlFor={`${id}-u`}>
          Unit
        </label>
        <select
          id={`${id}-u`}
          value={d.unit}
          disabled={disabled}
          onChange={(e) => onChange(toDuration(d.amount, e.target.value as DurationUnit))}
          className={small}
        >
          <option value="minutes">minutes</option>
          <option value="hours">hours</option>
          <option value="days">days</option>
        </select>
      </div>
    </fieldset>
  );
}

const csv = (v: unknown) => (Array.isArray(v) ? (v as unknown[]).map(String).join(', ') : '');
const fromCsv = (s: string) =>
  s
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);

function RuleRow({
  rule,
  onChange,
  onRemove,
  disabled,
  index,
}: {
  rule: Rule;
  onChange: (r: Rule) => void;
  onRemove: () => void;
  disabled: boolean;
  index: number;
}) {
  const known = ruleField(rule.field);
  const kind = known?.kind ?? 'text';
  const ops = RULE_OPERATORS[kind];
  const op = ops.find((o) => o.op === rule.operator) ?? ops[0]!;
  return (
    <li className="space-y-2 rounded-md border border-border p-2" data-testid="rule">
      <div className="flex items-center gap-2">
        <label className="sr-only" htmlFor={`rule-f-${index}`}>
          Field
        </label>
        <select
          id={`rule-f-${index}`}
          value={known ? rule.field : '__other'}
          disabled={disabled}
          onChange={(e) => {
            const f = ruleField(e.target.value);
            const nextKind = f?.kind ?? 'text';
            onChange({
              field: f ? f.field : 'contact.attributes.',
              operator: RULE_OPERATORS[nextKind][0]!.op,
              value: nextKind === 'choice' ? f!.options![0]!.value : '',
            });
          }}
          className={`${small} min-w-0 flex-1`}
        >
          {RULE_FIELDS.map((f) => (
            <option key={f.field} value={f.field}>
              {f.label}
            </option>
          ))}
          <option value="__other">Other field…</option>
        </select>
        <button
          type="button"
          onClick={onRemove}
          disabled={disabled}
          aria-label="Remove this rule"
          className="grid size-8 place-items-center rounded hover:bg-black/5"
        >
          <X aria-hidden className="size-4" />
        </button>
      </div>
      {!known ? (
        <>
          <label className="sr-only" htmlFor={`rule-p-${index}`}>
            Field path
          </label>
          <input
            id={`rule-p-${index}`}
            value={rule.field}
            disabled={disabled}
            onChange={(e) =>
              onChange({ ...rule, field: e.target.value.replace(/[^a-z0-9_.]/gi, '') })
            }
            placeholder="contact.attributes.city"
            className={`${small} w-full font-mono`}
          />
        </>
      ) : null}
      <div className="flex gap-2">
        <label className="sr-only" htmlFor={`rule-o-${index}`}>
          Comparison
        </label>
        <select
          id={`rule-o-${index}`}
          value={op.op}
          disabled={disabled}
          onChange={(e) => {
            const next = ops.find((o) => o.op === e.target.value)!;
            const r: Rule = { field: rule.field, operator: next.op as RuleOperator };
            if (next.needsValue && rule.value !== undefined) r.value = rule.value;
            onChange(r);
          }}
          className={small}
        >
          {ops.map((o) => (
            <option key={o.op} value={o.op}>
              {o.label}
            </option>
          ))}
        </select>
        {op.needsValue ? (
          kind === 'choice' ? (
            <>
              <label className="sr-only" htmlFor={`rule-v-${index}`}>
                Value
              </label>
              <select
                id={`rule-v-${index}`}
                value={String(rule.value ?? '')}
                disabled={disabled}
                onChange={(e) => onChange({ ...rule, value: e.target.value })}
                className={`${small} min-w-0 flex-1`}
              >
                {known!.options!.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </select>
            </>
          ) : (
            <>
              <label className="sr-only" htmlFor={`rule-v-${index}`}>
                Value
              </label>
              <input
                id={`rule-v-${index}`}
                type={kind === 'number' ? 'number' : 'text'}
                value={String(rule.value ?? '')}
                disabled={disabled}
                onChange={(e) =>
                  onChange({
                    ...rule,
                    value:
                      kind === 'number'
                        ? e.target.value === ''
                          ? ''
                          : Number(e.target.value)
                        : e.target.value,
                  })
                }
                className={`${small} min-w-0 flex-1`}
              />
            </>
          )
        ) : null}
      </div>
    </li>
  );
}

/** The right-hand panel: settings of the selected step, or of the trigger. */
export function Inspector({
  def,
  nodeId,
  onChange,
  onDelete,
  options,
  readOnly,
}: {
  def: JourneyDefinition;
  nodeId: string;
  onChange: (def: JourneyDefinition) => void;
  onDelete: (id: string) => void;
  options: EditorOptions;
  readOnly: boolean;
}) {
  if (nodeId === TRIGGER_NODE) {
    const goals = new Set((def.goals ?? []).map((g) => g.event));
    return (
      <div className="space-y-4" data-testid="inspector" data-node="trigger">
        <h2 className="font-semibold">Start</h2>
        <label className="block text-sm font-medium">
          The journey starts when
          <select
            value={def.trigger.type}
            disabled={readOnly}
            onChange={(e) => onChange({ ...def, trigger: { type: e.target.value } })}
            className={input}
            name="trigger"
          >
            {options.triggers.map((t) => (
              <option key={t.value} value={t.value}>
                {t.label}
              </option>
            ))}
          </select>
        </label>
        {def.trigger.filters?.rules?.length ? (
          <p className="text-xs text-fg-muted">
            Only when: {describeRules(def.trigger.filters)}. Changing what starts the journey
            removes this filter.
          </p>
        ) : null}
        <fieldset>
          <legend className="text-sm font-medium">End early when (a goal)</legend>
          <p className="text-xs text-fg-muted">
            Reaching a goal stops the journey for that person and counts as a win.
          </p>
          <ul className="mt-2 space-y-1">
            {GOAL_OPTIONS.map((g) => (
              <li key={g.event}>
                <label className="flex min-h-9 items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={goals.has(g.event)}
                    disabled={readOnly}
                    onChange={(e) =>
                      onChange(
                        setGoals(
                          def,
                          e.target.checked
                            ? [...goals, g.event]
                            : [...goals].filter((x) => x !== g.event),
                        ),
                      )
                    }
                    className="size-4"
                  />
                  {g.label}
                </label>
              </li>
            ))}
          </ul>
          {(def.goals ?? []).some((g) => !GOAL_OPTIONS.some((o) => o.event === g.event)) ? (
            <p className="mt-1 text-xs text-fg-muted">
              This journey also has goals from its playbook, which are kept.
            </p>
          ) : null}
        </fieldset>
      </div>
    );
  }

  const n = def.nodes.find((x) => x.id === nodeId);
  if (!n) return null;
  const c = n.config;
  const set = (config: Record<string, unknown>) => onChange(updateNode(def, n.id, { config }));
  const disabled = readOnly;
  let body: React.ReactNode;

  switch (n.type) {
    case 'send_whatsapp': {
      const mode = typeof c.session_text === 'string' ? 'session' : 'template';
      const t = options.templates.find((x) => x.id === c.template_id);
      const reply = replyStepAfter(def, n.id);
      const choices = reply ? ((reply.config.choices as Choice[] | undefined) ?? []) : [];
      const payloads = (c.button_payloads ?? {}) as Record<string, string>;
      body = (
        <>
          <fieldset>
            <legend className="text-sm font-medium">Message</legend>
            <div className="mt-1 flex gap-4 text-sm">
              <label className="flex items-center gap-2">
                <input
                  type="radio"
                  name="wa-mode"
                  checked={mode === 'template'}
                  disabled={disabled}
                  onChange={() => {
                    const { session_text: _s, ...rest } = c;
                    set(rest);
                  }}
                />
                Template
              </label>
              <label className="flex items-center gap-2">
                <input
                  type="radio"
                  name="wa-mode"
                  checked={mode === 'session'}
                  disabled={disabled}
                  onChange={() => {
                    const { template_id: _t, button_payloads: _b, ...rest } = c;
                    set({ ...rest, session_text: '' });
                  }}
                />
                Chat reply
              </label>
            </div>
          </fieldset>
          {mode === 'template' ? (
            <>
              <label className="block text-sm font-medium">
                WhatsApp template
                <select
                  value={String(c.template_id ?? '')}
                  disabled={disabled}
                  onChange={(e) => {
                    const { button_payloads: _b, header_media: _h, ...rest } = c;
                    set(
                      e.target.value
                        ? { ...rest, template_id: e.target.value }
                        : (({ template_id: _t, ...r }) => r)(rest),
                    );
                  }}
                  className={input}
                  name="template"
                >
                  <option value="">Choose…</option>
                  {options.templates.map((x) => (
                    <option key={x.id} value={x.id}>
                      {x.name} · {x.status}
                    </option>
                  ))}
                </select>
              </label>
              {!options.templates.length ? (
                <p className="text-xs text-fg-muted">
                  You have no WhatsApp templates yet. Create one under Templates.
                </p>
              ) : null}
              {t && t.status !== 'approved' ? (
                <p className="text-xs text-warning">
                  Meta has not approved this template yet. The journey can only be turned on once it
                  is.
                </p>
              ) : null}
              {t?.headerType ? (
                <>
                  <label className="flex items-center gap-2 text-sm">
                    <input
                      type="checkbox"
                      checked={c.header_media != null}
                      disabled={disabled}
                      onChange={(e) => {
                        const { header_media: _h, ...rest } = c;
                        set(
                          e.target.checked
                            ? { ...rest, header_media: { kind: t.headerType } }
                            : rest,
                        );
                      }}
                      className="size-4"
                    />
                    Send a different {t.headerType === 'document' ? 'PDF' : t.headerType} in the
                    header
                  </label>
                  {c.header_media != null ? (
                    <MediaSourcePicker
                      id="tpl-header"
                      value={c.header_media as StepMedia}
                      kinds={[t.headerType as StepMedia['kind']]}
                      onChange={(m) => set({ ...c, header_media: m })}
                      options={options}
                      disabled={disabled}
                    />
                  ) : (
                    <p className="text-xs text-fg-muted">
                      Otherwise the template’s own sample goes out.
                    </p>
                  )}
                </>
              ) : null}
              {t && t.quickReplies.some(Boolean) ? (
                <fieldset>
                  <legend className="text-sm font-medium">Buttons</legend>
                  {reply ? (
                    <ul className="mt-1 space-y-2">
                      {t.quickReplies.map((label, i) =>
                        label ? (
                          <li key={i} className="flex items-center gap-2 text-sm">
                            <span className="min-w-0 flex-1 truncate">“{label}” goes to</span>
                            <label className="sr-only" htmlFor={`btn-${i}`}>
                              Answer for button {label}
                            </label>
                            <select
                              id={`btn-${i}`}
                              value={payloads[i] ?? ''}
                              disabled={disabled}
                              onChange={(e) => {
                                const next = { ...payloads };
                                if (e.target.value) next[i] = e.target.value;
                                else delete next[i];
                                set({ ...c, button_payloads: next });
                              }}
                              className={small}
                            >
                              <option value="">Not used</option>
                              {choices.map((ch) => (
                                <option key={ch.id} value={ch.id}>
                                  {choiceLabel(ch)}
                                </option>
                              ))}
                            </select>
                          </li>
                        ) : null,
                      )}
                    </ul>
                  ) : (
                    <p className="mt-1 text-xs text-fg-muted">
                      Put a “Wait for reply” step right after this message to branch on its buttons.
                    </p>
                  )}
                </fieldset>
              ) : null}
            </>
          ) : (
            <label className="block text-sm font-medium">
              Text
              <textarea
                value={String(c.session_text ?? '')}
                disabled={disabled}
                rows={4}
                maxLength={1024}
                onChange={(e) => set({ ...c, session_text: e.target.value })}
                className={input}
                name="session_text"
              />
              <span className="mt-1 block text-xs font-normal text-fg-muted">
                Only reaches people who wrote to you in the last 24 hours. Use{' '}
                {'{{contact.first_name}}'} or {'{{context.order.name}}'} for their name or order
                number.
              </span>
            </label>
          )}
          <label className="block text-sm font-medium">
            If WhatsApp fails, send SMS
            <select
              value={String(c.sms_fallback_template_id ?? '')}
              disabled={disabled}
              onChange={(e) => set({ ...c, sms_fallback_template_id: e.target.value })}
              className={input}
              name="sms_fallback"
            >
              <option value="">No SMS backup</option>
              {options.smsTemplates.map((x) => (
                <option key={x.id} value={x.id}>
                  {x.name}
                  {x.ready ? '' : ' (needs DLT id)'}
                </option>
              ))}
            </select>
            <span className="mt-1 block text-xs font-normal text-fg-muted">
              Sent once when the message fails or cannot be sent (not on WhatsApp, no WhatsApp
              consent).
            </span>
          </label>
          <CommerceStepOptions
            config={c}
            set={set}
            options={options}
            disabled={disabled}
            session={mode === 'session'}
          />
        </>
      );
      break;
    }
    case 'send_buttons':
      body = (
        <>
          <ButtonsStepForm config={c} set={set} options={options} disabled={disabled} />
          <DurationInput
            id="buttons-timeout"
            label="Wait for an answer up to"
            value={c.timeout}
            disabled={disabled}
            onChange={(timeout) => set({ ...c, timeout })}
          />
          <p className="text-xs text-fg-muted">
            No answer in time, or no message from them in the last 24 hours: the journey goes down
            “No reply”.
          </p>
        </>
      );
      break;
    case 'send_media':
      body = <MediaStepForm config={c} set={set} options={options} disabled={disabled} />;
      break;
    case 'send_email':
      body = (
        <>
          <label className="block text-sm font-medium">
            Email
            <select
              value={String(c.email_template_id ?? '')}
              disabled={disabled}
              onChange={(e) => set({ ...c, email_template_id: e.target.value || undefined })}
              className={input}
              name="email"
            >
              <option value="">Choose…</option>
              {options.emailTemplates.map((x) => (
                <option key={x.id} value={x.id}>
                  {x.name} ({x.purpose})
                </option>
              ))}
            </select>
          </label>
          {!options.emailTemplates.length ? (
            <p className="text-xs text-fg-muted">
              You have no email templates yet. Create one under Templates → Email.
            </p>
          ) : null}
          <CommerceStepOptions
            config={c}
            set={set}
            options={options}
            disabled={disabled}
            session={false}
          />
        </>
      );
      break;
    case 'send_sms':
      body = (
        <>
          <label className="block text-sm font-medium">
            SMS
            <select
              value={String(c.sms_template_id ?? '')}
              disabled={disabled}
              onChange={(e) => set({ ...c, sms_template_id: e.target.value || undefined })}
              className={input}
              name="sms"
            >
              <option value="">Choose…</option>
              {options.smsTemplates.map((x) => (
                <option key={x.id} value={x.id}>
                  {x.name} ({x.purpose === 'marketing' ? 'promotion' : 'order update'})
                  {x.ready ? '' : ' · needs DLT id'}
                </option>
              ))}
            </select>
          </label>
          <p className="text-xs text-fg-muted">
            {options.smsTemplates.length
              ? 'Promotions wait for 10 am–9 pm. Customers on DND get order updates only.'
              : 'You have no SMS templates yet. Create one under Templates → SMS.'}
          </p>
        </>
      );
      break;
    case 'wait_delay':
      body = (
        <>
          <DurationInput
            id="delay"
            label="Wait for"
            value={c.duration}
            disabled={disabled}
            onChange={(duration) => set({ ...c, duration })}
          />
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={c.relative_to === 'enrollment_start'}
              disabled={disabled}
              onChange={(e) =>
                set(
                  e.target.checked
                    ? { ...c, relative_to: 'enrollment_start' }
                    : (({ relative_to: _r, ...r }) => r)(c),
                )
              }
              className="size-4"
            />
            Count from when the journey started
          </label>
        </>
      );
      break;
    case 'wait_until_event': {
      if (isEventWait(n)) {
        body = (
          <DurationInput
            id="timeout"
            label="Wait up to"
            value={c.timeout}
            disabled={disabled}
            onChange={(timeout) => set({ ...c, timeout })}
          />
        );
        break;
      }
      const choices = (c.choices as Choice[] | undefined) ?? [];
      const setChoices = (next: Choice[]) => set({ ...c, choices: next });
      body = (
        <>
          <DurationInput
            id="timeout"
            label="Wait up to"
            value={c.timeout}
            disabled={disabled}
            onChange={(timeout) => set({ ...c, timeout })}
          />
          <fieldset>
            <legend className="text-sm font-medium">Answers</legend>
            <p className="text-xs text-fg-muted">
              Each answer gets its own path. Customers answer with a button on the message before
              this step, or by typing one of the words.
            </p>
            <ul className="mt-2 space-y-2">
              {choices.map((ch, i) => (
                <li
                  key={ch.id}
                  className="space-y-1 rounded-md border border-border p-2"
                  data-testid="choice"
                >
                  <div className="flex items-center gap-2">
                    <label className="sr-only" htmlFor={`ch-l-${i}`}>
                      Answer name
                    </label>
                    <input
                      id={`ch-l-${i}`}
                      value={choiceLabel(ch)}
                      disabled={disabled}
                      maxLength={40}
                      onChange={(e) =>
                        setChoices(
                          choices.map((x, j) => (j === i ? { ...x, label: e.target.value } : x)),
                        )
                      }
                      className={`${small} min-w-0 flex-1`}
                    />
                    <button
                      type="button"
                      disabled={disabled}
                      onClick={() => setChoices(choices.filter((_, j) => j !== i))}
                      aria-label={`Remove answer ${choiceLabel(ch)}`}
                      className="grid size-8 place-items-center rounded hover:bg-black/5"
                    >
                      <X aria-hidden className="size-4" />
                    </button>
                  </div>
                  <label className="block text-xs text-fg-muted" htmlFor={`ch-w-${i}`}>
                    Typed words (comma separated)
                  </label>
                  <input
                    id={`ch-w-${i}`}
                    defaultValue={csv(ch.text_intents)}
                    disabled={disabled}
                    onBlur={(e) =>
                      setChoices(
                        choices.map((x, j) =>
                          j === i ? { ...x, text_intents: fromCsv(e.target.value) } : x,
                        ),
                      )
                    }
                    className={`${small} w-full`}
                  />
                </li>
              ))}
            </ul>
            {choices.length < 10 ? (
              <button
                type="button"
                disabled={disabled}
                onClick={() => {
                  const label = `Answer ${choices.length + 1}`;
                  setChoices([
                    ...choices,
                    {
                      id: choiceId(
                        label,
                        choices.map((x) => x.id),
                      ),
                      label,
                      text_intents: [],
                    },
                  ]);
                }}
                className="mt-2 inline-flex items-center gap-1 text-sm text-primary hover:underline"
              >
                <Plus aria-hidden className="size-4" /> Add an answer
              </button>
            ) : null}
          </fieldset>
        </>
      );
      break;
    }
    case 'condition': {
      const g: RuleGroup = (c.if as RuleGroup | undefined) ?? { op: 'and', rules: [] };
      const rules = g.rules.filter((r): r is Rule => !('rules' in r));
      const nested = g.rules.length - rules.length;
      const setGroup = (next: RuleGroup) => set({ ...c, if: next });
      body = (
        <>
          <label className="block text-sm font-medium">
            Yes when
            <select
              value={g.op}
              disabled={disabled}
              onChange={(e) => setGroup({ ...g, op: e.target.value === 'or' ? 'or' : 'and' })}
              className={input}
            >
              <option value="and">all of these are true</option>
              <option value="or">any of these is true</option>
            </select>
          </label>
          <ul className="space-y-2">
            {rules.map((r, i) => (
              <RuleRow
                key={i}
                index={i}
                rule={r}
                disabled={disabled}
                onChange={(next) =>
                  setGroup({ ...g, rules: g.rules.map((x) => (x === r ? next : x)) })
                }
                onRemove={() => setGroup({ ...g, rules: g.rules.filter((x) => x !== r) })}
              />
            ))}
          </ul>
          {nested ? (
            <p className="text-xs text-fg-muted">
              Plus {nested} group{nested === 1 ? '' : 's'} of rules from the playbook, kept as they
              are.
            </p>
          ) : null}
          {g.rules.length < 10 ? (
            <button
              type="button"
              disabled={disabled}
              onClick={() =>
                setGroup({
                  ...g,
                  rules: [...g.rules, { field: 'contact.orders_count', operator: 'gt', value: 0 }],
                })
              }
              className="inline-flex items-center gap-1 text-sm text-primary hover:underline"
            >
              <Plus aria-hidden className="size-4" /> Add a rule
            </button>
          ) : null}
          <p className="text-xs text-fg-muted">Reads: {describeRules(g)}</p>
        </>
      );
      break;
    }
    case 'update_contact': {
      const attrs = Object.entries((c.set_attributes ?? {}) as Record<string, string>);
      body = (
        <>
          <label className="block text-sm font-medium">
            Add tags (comma separated)
            <input
              defaultValue={csv(c.add_tags)}
              disabled={disabled}
              onBlur={(e) => set({ ...c, add_tags: fromCsv(e.target.value) })}
              className={input}
              name="tags"
              placeholder="vip, cod_buyer"
            />
            <span className="mt-1 block text-xs font-normal text-fg-muted">
              Letters, numbers, _ : and - only.
            </span>
          </label>
          <fieldset>
            <legend className="text-sm font-medium">Save details</legend>
            <ul className="mt-1 space-y-2">
              {attrs.map(([k, v], i) => (
                <li key={i} className="flex items-center gap-2">
                  <label className="sr-only" htmlFor={`attr-k-${i}`}>
                    Detail name
                  </label>
                  <input
                    id={`attr-k-${i}`}
                    defaultValue={k}
                    disabled={disabled}
                    onBlur={(e) =>
                      set({
                        ...c,
                        set_attributes: Object.fromEntries(
                          attrs.map(([a, b], j) =>
                            j === i
                              ? [e.target.value.toLowerCase().replace(/[^a-z0-9_]/g, '_'), b]
                              : [a, b],
                          ),
                        ),
                      })
                    }
                    className={`${small} w-28 font-mono`}
                  />
                  <label className="sr-only" htmlFor={`attr-v-${i}`}>
                    Value
                  </label>
                  <input
                    id={`attr-v-${i}`}
                    defaultValue={v}
                    disabled={disabled}
                    onBlur={(e) =>
                      set({
                        ...c,
                        set_attributes: Object.fromEntries(
                          attrs.map(([a, b], j) => (j === i ? [a, e.target.value] : [a, b])),
                        ),
                      })
                    }
                    className={`${small} min-w-0 flex-1`}
                  />
                  <button
                    type="button"
                    disabled={disabled}
                    aria-label={`Remove ${k}`}
                    onClick={() =>
                      set({
                        ...c,
                        set_attributes: Object.fromEntries(attrs.filter((_, j) => j !== i)),
                      })
                    }
                    className="grid size-8 place-items-center rounded hover:bg-black/5"
                  >
                    <X aria-hidden className="size-4" />
                  </button>
                </li>
              ))}
            </ul>
            {attrs.length < 10 ? (
              <button
                type="button"
                disabled={disabled}
                onClick={() =>
                  set({
                    ...c,
                    set_attributes: Object.fromEntries([
                      ...attrs,
                      [`detail_${attrs.length + 1}`, ''],
                    ]),
                  })
                }
                className="mt-1 inline-flex items-center gap-1 text-sm text-primary hover:underline"
              >
                <Plus aria-hidden className="size-4" /> Add a detail
              </button>
            ) : null}
          </fieldset>
        </>
      );
      break;
    }
    case 'commerce_action':
      body = (
        <label className="block text-sm font-medium">
          Order tag
          <input
            defaultValue={String(c.value ?? '')}
            disabled={disabled}
            maxLength={64}
            onBlur={(e) => set({ ...c, value: e.target.value.trim() })}
            className={input}
            name="order_tag"
          />
          <span className="mt-1 block text-xs font-normal text-fg-muted">
            Added to the Shopify order. Only for journeys started by an order.
          </span>
        </label>
      );
      break;
    case 'exit':
      body = <p className="text-sm text-fg-muted">The journey ends here for this person.</p>;
      break;
    default:
      body = (
        <p className="text-sm text-fg-muted">
          This step came with the playbook. Its settings are kept as they are; you can move it,
          rename it or reconnect it.
        </p>
      );
  }

  return (
    <div className="space-y-4" data-testid="inspector" data-node={n.id}>
      <div className="flex items-start justify-between gap-2">
        <h2 className="font-semibold">{typeLabel(n)}</h2>
        {!readOnly ? (
          <button
            type="button"
            onClick={() => onDelete(n.id)}
            className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-sm text-danger hover:bg-danger/10"
          >
            <Trash2 aria-hidden className="size-4" /> Delete step
          </button>
        ) : null}
      </div>
      <label className="block text-sm font-medium">
        Name on the canvas
        <input
          value={n.label ?? ''}
          disabled={readOnly}
          maxLength={80}
          onChange={(e) => onChange(updateNode(def, n.id, { label: e.target.value }))}
          className={input}
          name="label"
        />
      </label>
      {isFreeFormStep(n) ? (
        <p
          className="rounded-md bg-warning-bg px-3 py-2 text-xs text-warning"
          data-testid="window-warning"
        >
          {freeFormWarnings(def).find((w) => w.nodeId === n.id)?.message ??
            'Sent as a chat message: it goes out because the customer has just replied.'}
        </p>
      ) : null}
      {body}
    </div>
  );
}

/**
 * G2/G4 options on a WhatsApp or email step: a unique code from a pool, and products picked
 * for the person (template variables, an email Products block, or WhatsApp catalog products).
 */
function CommerceStepOptions({
  config: c,
  set,
  options,
  disabled,
  session,
}: {
  config: Record<string, unknown>;
  set: (config: Record<string, unknown>) => void;
  options: EditorOptions;
  disabled: boolean;
  session: boolean;
}) {
  const rec = (c.recommend ?? null) as { strategy?: string; count?: number; as?: string } | null;
  const setRec = (next: { strategy?: string; count?: number; as?: string } | null) => {
    const { recommend: _drop, ...rest } = c;
    set(next ? { ...rest, recommend: next } : rest);
  };
  return (
    <fieldset className="space-y-3 border-t border-border pt-3">
      <legend className="text-sm font-medium">Offers and products</legend>
      <label className="block text-sm font-medium">
        Unique discount code from
        <select
          value={String(c.discount_pool_id ?? '')}
          disabled={disabled}
          onChange={(e) => set({ ...c, discount_pool_id: e.target.value || undefined })}
          className={input}
          name="discount_pool"
        >
          <option value="">No code</option>
          {(options.discountPools ?? []).map((p) => (
            <option key={p.id} value={p.id}>
              {p.name} ({p.description})
            </option>
          ))}
        </select>
        <span className="mt-1 block text-xs font-normal text-fg-muted">
          Fills the &ldquo;Offer: their unique code&rdquo; variable, copy-code buttons and{' '}
          {'{{discount_code}}'}. The same person always gets the same code.
        </span>
      </label>
      <label className="flex min-h-9 items-center gap-2 text-sm">
        <input
          type="checkbox"
          checked={Boolean(rec)}
          disabled={disabled}
          onChange={(e) =>
            setRec(e.target.checked ? { strategy: 'auto', count: 3, as: 'links' } : null)
          }
          className="size-4"
        />
        Recommend products
      </label>
      {rec ? (
        <div className="grid gap-2 sm:grid-cols-2">
          <label className="block text-sm font-medium">
            Pick by
            <select
              value={rec.strategy ?? 'auto'}
              disabled={disabled}
              onChange={(e) => setRec({ ...rec, strategy: e.target.value })}
              className={input}
              name="rec_strategy"
            >
              {REC_STRATEGIES.map((s) => (
                <option key={s} value={s}>
                  {REC_STRATEGY_LABELS[s]}
                </option>
              ))}
            </select>
          </label>
          <label className="block text-sm font-medium">
            How many
            <select
              value={String(rec.count ?? 3)}
              disabled={disabled}
              onChange={(e) => setRec({ ...rec, count: Number(e.target.value) })}
              className={input}
              name="rec_count"
            >
              {[1, 2, 3, 4, 5, 6].map((n) => (
                <option key={n} value={n}>
                  {n}
                </option>
              ))}
            </select>
          </label>
          {session ? (
            <label className="block text-sm font-medium sm:col-span-2">
              Show as
              <select
                value={rec.as ?? 'links'}
                disabled={disabled}
                onChange={(e) => setRec({ ...rec, as: e.target.value })}
                className={input}
                name="rec_as"
              >
                <option value="links">Links below the text</option>
                <option value="catalog">Products from your WhatsApp catalog</option>
              </select>
            </label>
          ) : null}
          <p className="text-xs text-fg-muted sm:col-span-2">
            Out of stock products and what they already bought are left out. Templates use the
            &ldquo;Recommended product&rdquo; variables; emails use a Products block.
          </p>
        </div>
      ) : null}
    </fieldset>
  );
}
