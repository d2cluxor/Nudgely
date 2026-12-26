'use client';

import { useEffect, useRef, useState, useTransition } from 'react';
import { Plus, Trash2 } from 'lucide-react';
import {
  RFM_COHORTS,
  SEGMENT_FIELDS,
  SEGMENT_LIMITS,
  countRules,
  defaultRule,
  describeRule,
  isGroup,
  parseSegmentDefinition,
  type SegmentGroup,
  type SegmentRule,
} from '@nudgely/core/segments';
import { RFM_INFO } from '@nudgely/core/rfm';
import type { SegmentCounts, SegmentSampleRow } from '@nudgely/db';
import type { SegmentInput, previewSegmentAction } from '@/app/segment-actions';
import { ReachPanel } from './reach-panel';

const control =
  'min-h-11 rounded-md border border-border-input bg-bg px-2 text-sm disabled:opacity-70';
const GROUPS = [...new Set(SEGMENT_FIELDS.map((f) => f.group))];

function RuleEditor({
  rule,
  onChange,
  disabled,
  label,
}: {
  rule: SegmentRule;
  onChange: (r: SegmentRule) => void;
  disabled: boolean;
  label: string;
}) {
  const kind = SEGMENT_FIELDS.find((f) => f.field === rule.field)!.kind;
  const set = (patch: Record<string, unknown>) => onChange({ ...rule, ...patch } as SegmentRule);
  const id = label.replace(/\W+/g, '-');
  return (
    <div className="flex flex-1 flex-wrap items-center gap-2">
      <label htmlFor={`${id}-field`} className="sr-only">
        {label}: field
      </label>
      <select
        id={`${id}-field`}
        value={rule.field}
        disabled={disabled}
        onChange={(e) => onChange(defaultRule(e.currentTarget.value as SegmentRule['field']))}
        className={control}
      >
        {GROUPS.map((g) => (
          <optgroup key={g} label={g}>
            {SEGMENT_FIELDS.filter((f) => f.group === g).map((f) => (
              <option key={f.field} value={f.field}>
                {f.label}
              </option>
            ))}
          </optgroup>
        ))}
      </select>

      {rule.field === 'consent' ? (
        <>
          <select
            aria-label={`${label}: channel`}
            value={`${rule.channel}.${rule.purpose}`}
            disabled={disabled}
            onChange={(e) => {
              const [channel, purpose] = e.currentTarget.value.split('.');
              set({ channel, purpose });
            }}
            className={control}
          >
            <option value="whatsapp.marketing">WhatsApp marketing</option>
            <option value="email.marketing">Email marketing</option>
            <option value="whatsapp.transactional">WhatsApp order updates</option>
            <option value="email.transactional">Email order updates</option>
          </select>
          <select
            aria-label={`${label}: comparison`}
            value={rule.op}
            disabled={disabled}
            onChange={(e) => set({ op: e.currentTarget.value })}
            className={control}
          >
            <option value="is">is</option>
            <option value="is_not">is not</option>
          </select>
          <select
            aria-label={`${label}: state`}
            value={rule.value}
            disabled={disabled}
            onChange={(e) => set({ value: e.currentTarget.value })}
            className={control}
          >
            <option value="granted">opted in</option>
            <option value="withdrawn">opted out</option>
            <option value="unknown">unknown</option>
          </select>
        </>
      ) : kind === 'tag' || kind === 'text' || kind === 'rfm' ? (
        <>
          <select
            aria-label={`${label}: comparison`}
            value={rule.op}
            disabled={disabled}
            onChange={(e) => set({ op: e.currentTarget.value })}
            className={control}
          >
            {kind === 'tag' ? (
              <>
                <option value="has">has</option>
                <option value="not_has">does not have</option>
              </>
            ) : (
              <>
                <option value="is">is</option>
                <option value="is_not">is not</option>
              </>
            )}
          </select>
          {kind === 'rfm' ? (
            <select
              aria-label={`${label}: value`}
              value={String((rule as { value: string }).value)}
              disabled={disabled}
              onChange={(e) => set({ value: e.currentTarget.value })}
              className={control}
            >
              {RFM_COHORTS.map((c) => (
                <option key={c} value={c}>
                  {RFM_INFO[c].label}
                </option>
              ))}
            </select>
          ) : (
            <input
              aria-label={`${label}: value`}
              value={String((rule as { value: string }).value)}
              maxLength={SEGMENT_LIMITS.maxText}
              disabled={disabled}
              onChange={(e) => set({ value: e.currentTarget.value })}
              placeholder={
                kind === 'tag'
                  ? 'vip'
                  : rule.field === 'source'
                    ? 'shopify, import, manual'
                    : 'Pune'
              }
              className={control + ' w-40'}
            />
          )}
        </>
      ) : kind === 'churn' ? (
        <>
          <select
            aria-label={`${label}: comparison`}
            value={rule.op}
            disabled={disabled}
            onChange={(e) => set({ op: e.currentTarget.value })}
            className={control}
          >
            <option value="is">is</option>
            <option value="is_not">is not</option>
          </select>
          <select
            aria-label={`${label}: value`}
            value={String((rule as { value: string }).value)}
            disabled={disabled}
            onChange={(e) => set({ value: e.currentTarget.value })}
            className={control}
          >
            <option value="low">low</option>
            <option value="medium">medium</option>
            <option value="high">high</option>
          </select>
        </>
      ) : kind === 'due' ? (
        <>
          <span className="text-sm text-fg-muted">in the next</span>
          <input
            aria-label={`${label}: days`}
            type="number"
            min={1}
            max={365}
            value={(rule as { value: number }).value}
            disabled={disabled}
            onChange={(e) =>
              set({
                op: 'within_next_days',
                value: e.currentTarget.value === '' ? 0 : Number(e.currentTarget.value),
              })
            }
            className={control + ' w-24'}
          />
          <span className="text-sm text-fg-muted">days</span>
        </>
      ) : kind === 'bool' ? (
        <select
          aria-label={`${label}: value`}
          value={String((rule as { value: boolean }).value)}
          disabled={disabled}
          onChange={(e) => set({ value: e.currentTarget.value === 'true' })}
          className={control}
        >
          <option value="true">yes</option>
          <option value="false">no</option>
        </select>
      ) : kind === 'date' || kind === 'order_date' ? (
        <>
          <select
            aria-label={`${label}: comparison`}
            value={rule.op}
            disabled={disabled}
            onChange={(e) =>
              set({
                op: e.currentTarget.value,
                value:
                  e.currentTarget.value === 'never'
                    ? undefined
                    : ((rule as { value?: number }).value ?? 30),
              })
            }
            className={control}
          >
            <option value="within_days">in the last</option>
            <option value="more_than_days_ago">more than</option>
            {kind === 'order_date' ? <option value="never">never</option> : null}
          </select>
          {rule.op !== 'never' ? (
            <>
              <input
                aria-label={`${label}: days`}
                type="number"
                min={1}
                max={SEGMENT_LIMITS.maxDays}
                value={(rule as { value?: number }).value ?? ''}
                disabled={disabled}
                onChange={(e) =>
                  set({ value: e.currentTarget.value === '' ? 0 : Number(e.currentTarget.value) })
                }
                className={control + ' w-24'}
              />
              <span className="text-sm text-fg-muted">
                {rule.op === 'within_days' ? 'days' : 'days ago'}
              </span>
            </>
          ) : null}
        </>
      ) : (
        <>
          <select
            aria-label={`${label}: comparison`}
            value={rule.op}
            disabled={disabled}
            onChange={(e) => set({ op: e.currentTarget.value })}
            className={control}
          >
            <option value="gte">at least</option>
            <option value="gt">more than</option>
            <option value="eq">exactly</option>
            <option value="lte">at most</option>
            <option value="lt">fewer than</option>
          </select>
          <input
            aria-label={`${label}: number`}
            type="number"
            min={0}
            step={kind === 'money' ? 'any' : 1}
            value={(rule as { value: number }).value}
            disabled={disabled}
            onChange={(e) => set({ value: Number(e.currentTarget.value) })}
            className={control + ' w-28'}
          />
        </>
      )}
    </div>
  );
}

function GroupEditor({
  group,
  onChange,
  depth,
  disabled,
  path,
  onRemove,
}: {
  group: SegmentGroup;
  onChange: (g: SegmentGroup) => void;
  depth: number;
  disabled: boolean;
  path: string;
  onRemove?: () => void;
}) {
  const setRule = (i: number, r: SegmentRule | SegmentGroup) =>
    onChange({ ...group, rules: group.rules.map((x, j) => (j === i ? r : x)) });
  const remove = (i: number) =>
    onChange({ ...group, rules: group.rules.filter((_, j) => j !== i) });
  return (
    <fieldset
      className={`space-y-2 rounded-lg border p-3 ${depth > 1 ? 'border-dashed border-border-input bg-bg' : 'border-border bg-surface'}`}
    >
      <legend className="flex items-center gap-2 px-1 text-sm">
        <span>{depth > 1 ? 'Group: match' : 'Contacts who match'}</span>
        <select
          aria-label={`${path}: match all or any`}
          value={group.match}
          disabled={disabled}
          onChange={(e) => onChange({ ...group, match: e.currentTarget.value as 'all' | 'any' })}
          className={control + ' min-h-9'}
        >
          <option value="all">all of these</option>
          <option value="any">any of these</option>
        </select>
        {onRemove ? (
          <button
            type="button"
            onClick={onRemove}
            disabled={disabled}
            aria-label={`Remove ${path}`}
            className="grid size-9 place-items-center rounded-md text-danger hover:bg-surface-2"
          >
            <Trash2 aria-hidden className="size-4" />
          </button>
        ) : null}
      </legend>
      {group.rules.length === 0 ? (
        <p className="text-sm text-fg-muted">No rules yet: everyone in your audience matches.</p>
      ) : null}
      {group.rules.map((r, i) => (
        <div key={i} className="flex items-start gap-2">
          {i > 0 ? (
            <span className="mt-3 w-10 shrink-0 text-xs font-semibold uppercase text-fg-subtle">
              {group.match === 'all' ? 'and' : 'or'}
            </span>
          ) : (
            <span className="w-10 shrink-0" />
          )}
          {isGroup(r) ? (
            <div className="flex-1">
              <GroupEditor
                group={r}
                depth={depth + 1}
                disabled={disabled}
                path={`${path} group ${i + 1}`}
                onChange={(g) => setRule(i, g)}
                onRemove={() => remove(i)}
              />
            </div>
          ) : (
            <>
              <RuleEditor
                rule={r}
                disabled={disabled}
                label={`${path} rule ${i + 1}`}
                onChange={(x) => setRule(i, x)}
              />
              <button
                type="button"
                onClick={() => remove(i)}
                disabled={disabled}
                aria-label={`Remove ${path} rule ${i + 1}`}
                className="grid size-11 place-items-center rounded-md text-danger hover:bg-surface-2"
              >
                <Trash2 aria-hidden className="size-4" />
              </button>
            </>
          )}
        </div>
      ))}
      <div className="flex flex-wrap gap-2 pl-12">
        <button
          type="button"
          disabled={disabled}
          onClick={() => onChange({ ...group, rules: [...group.rules, defaultRule('consent')] })}
          className="inline-flex min-h-9 items-center gap-1 rounded-md px-2 text-sm font-medium text-primary hover:bg-surface-2"
        >
          <Plus aria-hidden className="size-4" /> Add rule
        </button>
        {depth < SEGMENT_LIMITS.maxDepth ? (
          <button
            type="button"
            disabled={disabled}
            onClick={() =>
              onChange({
                ...group,
                rules: [
                  ...group.rules,
                  { match: group.match === 'all' ? 'any' : 'all', rules: [defaultRule('tag')] },
                ],
              })
            }
            className="inline-flex min-h-9 items-center gap-1 rounded-md px-2 text-sm font-medium text-primary hover:bg-surface-2"
          >
            <Plus aria-hidden className="size-4" /> Add group
          </button>
        ) : null}
      </div>
    </fieldset>
  );
}

function summarise(g: SegmentGroup): string {
  return g.rules
    .map((r) => (isGroup(r) ? `(${summarise(r)})` : describeRule(r)))
    .join(g.match === 'all' ? ' and ' : ' or ');
}

export function SegmentBuilder({
  initial,
  mode,
  preview,
  save,
  initialCounts,
}: {
  initial: SegmentInput & { definition: SegmentGroup };
  mode: 'create' | 'edit';
  preview: (definition: SegmentGroup) => ReturnType<typeof previewSegmentAction>;
  save: (input: SegmentInput) => Promise<{ error?: string }>;
  initialCounts?: SegmentCounts | null;
}) {
  const [name, setName] = useState(initial.name);
  const [description, setDescription] = useState(initial.description);
  const [kind, setKind] = useState(initial.kind);
  const [definition, setDefinition] = useState<SegmentGroup>(initial.definition);
  const [counts, setCounts] = useState<SegmentCounts | null>(initialCounts ?? null);
  const [sample, setSample] = useState<SegmentSampleRow[]>([]);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saving, start] = useTransition();
  const seq = useRef(0);
  const frozen = mode === 'edit' && kind === 'static';
  const rules = countRules(definition);

  // Live count: re-run 400 ms after the last change; ignore out-of-order answers.
  useEffect(() => {
    const parsed = parseSegmentDefinition(definition);
    const my = ++seq.current;
    const t = setTimeout(async () => {
      if (!parsed.ok) {
        setPreviewError(parsed.error);
        return;
      }
      setBusy(true);
      const r = await preview(parsed.value);
      if (my !== seq.current) return;
      setBusy(false);
      if (r.error) setPreviewError(r.error);
      else {
        setPreviewError(null);
        setCounts(r.counts ?? null);
        setSample(r.sample ?? []);
      }
    }, 400);
    return () => clearTimeout(t);
  }, [definition, preview]);

  return (
    <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_20rem]">
      <div className="space-y-5">
        <div className="grid gap-4 sm:grid-cols-2">
          <div>
            <label htmlFor="seg-name" className="block text-sm font-medium">
              Name
            </label>
            <input
              id="seg-name"
              value={name}
              maxLength={100}
              onChange={(e) => setName(e.currentTarget.value)}
              placeholder="Repeat buyers on WhatsApp"
              className={control + ' mt-1 w-full'}
            />
          </div>
          <div>
            <label htmlFor="seg-description" className="block text-sm font-medium">
              Description (optional)
            </label>
            <input
              id="seg-description"
              value={description}
              maxLength={500}
              onChange={(e) => setDescription(e.currentTarget.value)}
              className={control + ' mt-1 w-full'}
            />
          </div>
        </div>
        {mode === 'create' ? (
          <fieldset>
            <legend className="text-sm font-medium">Type</legend>
            <div className="mt-1 grid gap-2 sm:grid-cols-2">
              {[
                {
                  v: 'dynamic' as const,
                  t: 'Dynamic',
                  d: 'Membership updates as contacts change.',
                },
                { v: 'static' as const, t: 'Static', d: 'A snapshot of who matches right now.' },
              ].map((o) => (
                <label
                  key={o.v}
                  className={`flex cursor-pointer gap-2 rounded-md border p-3 ${kind === o.v ? 'border-primary bg-surface' : 'border-border'}`}
                >
                  <input
                    type="radio"
                    name="seg-kind"
                    value={o.v}
                    checked={kind === o.v}
                    onChange={() => setKind(o.v)}
                    className="mt-1"
                  />
                  <span>
                    <span className="block text-sm font-medium">{o.t}</span>
                    <span className="block text-xs text-fg-muted">{o.d}</span>
                  </span>
                </label>
              ))}
            </div>
          </fieldset>
        ) : frozen ? (
          <p className="rounded-md bg-info-bg p-3 text-sm text-info">
            This is a static snapshot, so its rules cannot change. You can rename it.
          </p>
        ) : null}

        <GroupEditor
          group={definition}
          onChange={setDefinition}
          depth={1}
          disabled={frozen}
          path="Segment"
        />
        <p className="text-xs text-fg-subtle">
          {rules}/{SEGMENT_LIMITS.maxRules} rules. “Last N days” counts back from now.
        </p>
        {rules ? (
          <p className="text-sm text-fg-muted">
            <span className="font-medium text-fg">In words:</span> {summarise(definition)}.
          </p>
        ) : null}

        {error ? (
          <p role="alert" className="rounded-md bg-danger-bg p-3 text-sm text-danger">
            {error}
          </p>
        ) : null}
        <button
          type="button"
          disabled={saving}
          onClick={() =>
            start(async () => {
              const r = await save({ name, description, kind, definition });
              if (r?.error) setError(r.error);
            })
          }
          className="min-h-11 rounded-md bg-primary px-4 font-semibold text-primary-fg hover:bg-primary-hover disabled:opacity-60"
        >
          {saving ? 'Saving…' : mode === 'create' ? 'Save segment' : 'Save changes'}
        </button>
      </div>

      <aside className="space-y-4 lg:sticky lg:top-20 lg:self-start">
        <ReachPanel counts={counts} busy={busy} />
        {previewError ? (
          <p role="status" className="text-sm text-warning">
            {previewError}
          </p>
        ) : null}
        {sample.length ? (
          <section
            aria-labelledby="sample-title"
            className="rounded-lg border border-border bg-surface p-4"
          >
            <h2 id="sample-title" className="text-sm font-medium text-fg-muted">
              For example
            </h2>
            <ul className="mt-2 space-y-1 text-sm">
              {sample.map((s) => (
                <li key={s.id} className="truncate">
                  {s.name ?? 'Unnamed'}{' '}
                  <span className="text-fg-muted">{s.phone ?? s.email ?? ''}</span>
                </li>
              ))}
            </ul>
          </section>
        ) : null}
      </aside>
    </div>
  );
}
